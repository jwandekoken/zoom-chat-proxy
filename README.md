# zoom-chat-proxy

A local stdio MCP server that puts the claude.ai **Zoom Team Chat** connector
back to work in terminal Claude Code. It forwards every request to the
connector unchanged and fixes two things on the way:

1. It removes `outputSchema` from the tool list, so Zoom's read tools work again.
2. It makes sends and edits default to markdown, so formatting renders.

It is one file, `zoom-chat-proxy.mjs`, with no dependencies (Node 22+).

## Why it exists

### The connector's read tools broke in the terminal

Since about 2026-12-08, every read tool of the claude.ai Zoom Team Chat
connector (`zoom_chat_messages_fetch`, `zoom_chat_message_get_by_id`,
`zoom_chat_message_replies_list`, ...) fails in terminal Claude Code with:

```
Structured content does not match the tool's output schema
```

Zoom's MCP server declares an `outputSchema` for each tool, then returns
`null` in fields that schema says are a string, a boolean or an array:
`sender.member_id`, `only_you`, `deep_link`, `forward_link`, `files`, `links`.
Claude Code's MCP SDK checks `structuredContent` against the declared
`outputSchema` and throws the whole result away when it does not match. So
every read fails even though Zoom sent the data.

Sending kept working, because the send tools' results happen to match.

### Why Claude Desktop was fine

The same connector works in Claude Desktop. Its connector proxy
(`ProxyMcpServerManager`) never forwards `outputSchema` to the client, so
nothing is checked against it and the `null`s pass through harmlessly.

This proxy does the same thing for the terminal: it strips `outputSchema`
from `tools/list`. Without a declared schema, the SDK has nothing to check.

### Sends arrived as plain text

`zoom_chat_message_send` and `zoom_chat_message_update` take a
`message_format` of `text` or `markdown`. The connector's schema says markdown
is the default, but a send without `message_format` arrived as plain text: the
`**` and `-` showed up literally. The same message sent with
`message_format: "markdown"` rendered (checked on 2026-12-18).

So the proxy sets `message_format: "markdown"` on those two tools when the
caller leaves it out. A caller that passes `text` still gets text.

## How it works

```
Claude Code ──stdio──▶ zoom-chat-proxy.mjs ──HTTPS──▶ mcp-proxy.anthropic.com/v1/mcp/<connector id> ──▶ Zoom
```

- **Auth:** it reads the claude.ai OAuth token that Claude Code already keeps
  (and refreshes) in `$CLAUDE_CONFIG_DIR/.credentials.json`, on every
  request. Zoom's own OAuth stays on Anthropic's side, exactly as with the
  built-in connector. Log in to Claude Code with your claude.ai account first.
- **Finding the connector:** it lists your claude.ai connectors
  (`GET api.anthropic.com/v1/mcp_servers`) and picks the one whose display
  name is `Zoom Team Chat`.
- **Forwarding:** each JSON-RPC message is POSTed to the connector proxy, with
  the `X-Mcp-Client-Session-Id` header it requires and the upstream
  `mcp-session-id` once there is one. JSON and SSE responses are both read.
- **Session expiry:** a 404 on an existing session re-runs `initialize` once
  and retries the request.
- **Rewrites:** `outputSchema` is dropped from `tools/list` responses, and
  `message_format` defaults to `markdown` on sends and edits. Nothing else is
  changed.

## Install

Register it as a user-scope MCP server:

```sh
claude mcp add --scope user zoom-chat \
  -e CLAUDE_CONFIG_DIR="$HOME/.claude" \
  -- node /home/jc/coding/zoom-chat-proxy/zoom-chat-proxy.mjs
```

Its tools then show up as `mcp__zoom-chat__*`. Use them for Zoom reads
instead of the built-in `mcp__claude_ai_Zoom_Team_Chat__*` tools.

Point the registration at the file in this clone, not at a copy, so a
`git pull` is all an update takes. A work profile with its own config
directory (for example `CLAUDE_CONFIG_DIR=~/.wclaude`) registers it the same
way, with the variable set for the `claude mcp add` command and in `-e`.

### Environment

| Variable | Default | Meaning |
|---|---|---|
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where Claude Code keeps `.credentials.json` |
| `ZOOM_PROXY_CONNECTOR` | `Zoom Team Chat` | Display name of the claude.ai connector to forward to |
| `ZOOM_PROXY_DEBUG` | unset | `1` logs a traffic summary to stderr |

## Caveats

- `mcp-proxy.anthropic.com`, the `/v1/mcp_servers` listing and the
  `anthropic-beta` header the proxy sends are not a public API. They may change
  without notice.
- Claude Code starts the proxy once per session. A change to the file applies
  to the next session.
- Message ids: always pass the full id with its suffix (for example
  `...-W_3fad0e6d-N`). The bare UUID gives Zoom error 750020.

## When to remove it

When Zoom stops returning `null` in fields its `outputSchema` declares non-null
(or Claude Code stops rejecting the mismatch), and a send without
`message_format` renders markdown, the built-in connector works on its own.
Check with a `zoom_chat_messages_fetch` call through
`mcp__claude_ai_Zoom_Team_Chat__*`, then remove the `zoom-chat` registration.
