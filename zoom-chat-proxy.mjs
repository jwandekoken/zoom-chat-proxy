#!/usr/bin/env node
// Local stdio MCP proxy for the claude.ai "Zoom Team Chat" connector.
//
// Why: the Zoom MCP returns null in fields its own outputSchema declares as
// string/boolean/array (sender.member_id, only_you, deep_link, forward_link,
// files, links). Terminal Claude Code validates structuredContent against the
// outputSchema and throws the whole result away. Claude Desktop's connector
// proxy (ProxyMcpServerManager) never forwards outputSchema, so it works there.
// This proxy does the same: it forwards everything to the claude.ai connector
// proxy and strips outputSchema from tools/list.
//
// Auth: reuses the claude.ai OAuth token Claude Code keeps (and refreshes) in
// $CLAUDE_CONFIG_DIR/.credentials.json, re-read on every request. Zoom's own
// OAuth stays on Anthropic's side, exactly as with the built-in connector.
//
// Not a public API: mcp-proxy.anthropic.com and the beta header may change.
//
// Env:
//   CLAUDE_CONFIG_DIR       default ~/.claude
//   ZOOM_PROXY_CONNECTOR    connector display name, default "Zoom Team Chat"
//   ZOOM_PROXY_DEBUG=1      log traffic summaries to stderr

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const CREDS = path.join(CONFIG_DIR, '.credentials.json');
const CONNECTOR = process.env.ZOOM_PROXY_CONNECTOR || 'Zoom Team Chat';
const DEBUG = process.env.ZOOM_PROXY_DEBUG === '1';
const BETA = 'mcp-servers-2025-12-04,oauth-2025-04-20';
const CLIENT_SESSION = crypto.randomUUID();

const log = (...a) => DEBUG && console.error('[zoom-proxy]', ...a);
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

function token() {
  const t = JSON.parse(fs.readFileSync(CREDS, 'utf8')).claudeAiOauth?.accessToken;
  if (!t) throw new Error(`no claudeAiOauth.accessToken in ${CREDS}; log in to Claude Code with your claude.ai account`);
  return t;
}

const baseHeaders = () => ({
  Authorization: `Bearer ${token()}`,
  'anthropic-version': '2023-06-01',
  'anthropic-beta': BETA,
});

let upstreamUrl;
async function resolveUpstream() {
  if (upstreamUrl) return upstreamUrl;
  const r = await fetch('https://api.anthropic.com/v1/mcp_servers?limit=1000', { headers: baseHeaders() });
  if (!r.ok) throw new Error(`listing claude.ai connectors failed: HTTP ${r.status}`);
  const list = (await r.json()).data || [];
  const s = list.find((x) => (x.display_name || '').toLowerCase() === CONNECTOR.toLowerCase());
  if (!s) throw new Error(`connector "${CONNECTOR}" not found among your claude.ai connectors`);
  upstreamUrl = `https://mcp-proxy.anthropic.com/v1/mcp/${s.id}`;
  log('upstream', upstreamUrl);
  return upstreamUrl;
}

let mcpSessionId;

// Parse a JSON or SSE body into the JSON-RPC messages it carries.
function parseBody(text, contentType) {
  if ((contentType || '').includes('text/event-stream')) {
    const out = [];
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (data) try { out.push(JSON.parse(data)); } catch { /* ignore keepalives */ }
    }
    return out;
  }
  if (!text.trim()) return [];
  const j = JSON.parse(text);
  return Array.isArray(j) ? j : [j];
}

// The whole point: drop outputSchema, as Claude Desktop's proxy does.
function rewrite(msg, method) {
  if (method === 'tools/list' && Array.isArray(msg.result?.tools)) {
    for (const t of msg.result.tools) delete t.outputSchema;
  }
  return msg;
}

async function forward(msg, retried = false) {
  const url = await resolveUpstream();
  const headers = {
    ...baseHeaders(),
    'X-Mcp-Client-Session-Id': CLIENT_SESSION,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(mcpSessionId && { 'mcp-session-id': mcpSessionId }),
  };
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(msg) });
  const sid = res.headers.get('mcp-session-id');
  if (sid) mcpSessionId = sid;

  // Upstream session expired: start over once, transparently.
  if (res.status === 404 && mcpSessionId && !retried && msg.method !== 'initialize') {
    log('session expired, re-initializing');
    mcpSessionId = undefined;
    await reinitialize();
    return forward(msg, true);
  }
  const text = await res.text();
  if (!res.ok && res.status !== 202) {
    throw new Error(`upstream HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return parseBody(text, res.headers.get('content-type'));
}

let lastInit;
async function reinitialize() {
  if (!lastInit) return;
  await forward({ ...lastInit, id: `reinit-${Date.now()}` }, true);
  await forward({ jsonrpc: '2.0', method: 'notifications/initialized' }, true);
}

// Sends and edits default to markdown. The connector's schema says markdown is
// the default, but a send without message_format arrives as plain text.
const MARKDOWN_TOOLS = new Set(['zoom_chat_message_send', 'zoom_chat_message_update']);
function defaultMarkdown(msg) {
  if (msg.method === 'tools/call' && MARKDOWN_TOOLS.has(msg.params?.name)) {
    msg.params.arguments ??= {};
    msg.params.arguments.message_format ??= 'markdown';
  }
  return msg;
}

async function handle(msg) {
  defaultMarkdown(msg);
  const isRequest = msg.id !== undefined && msg.method;
  if (msg.method === 'initialize') lastInit = msg;
  log('->', msg.method ?? `response ${msg.id}`);
  try {
    const replies = await forward(msg);
    for (const r of replies) {
      // Pair responses with the request method so tools/list can be rewritten.
      send(r.id !== undefined && r.id === msg.id ? rewrite(r, msg.method) : r);
    }
    if (isRequest && !replies.some((r) => r.id === msg.id)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'upstream returned no response' } });
    }
  } catch (e) {
    log('error', e.message);
    if (isRequest) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: `zoom-chat-proxy: ${e.message}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  for (const m of Array.isArray(msg) ? msg : [msg]) handle(m);
});
rl.on('close', () => process.exit(0));
