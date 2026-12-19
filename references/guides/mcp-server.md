# MCP Server Guide

`scripts/node/mcp-server.js` exposes AgentCall over the Model Context Protocol (MCP) via stdio. It uses only the existing `ws` package in `scripts/node/package.json` and works identically on Linux, macOS, and Windows without shell pipes, `tail -f`, or `mkfifo`.

## Setup

Make sure the Node dependency is installed once:

```bash
npm install --prefix scripts/node
```

The server reads your API key from `AGENTCALL_API_KEY` or `~/.agentcall/config.json` (written by `scripts/node/register.js` or `scripts/python/register.py`).

### Claude Code

```bash
claude mcp add agentcall -- node /path/to/agentcall/scripts/node/mcp-server.js
```

### Cursor / Windsurf / Claude Desktop

Add an entry to your MCP config file (`.cursor/mcp.json`, `claude_desktop_config.json`, etc.):

```json
{
  "mcpServers": {
    "agentcall": {
      "command": "node",
      "args": ["/path/to/agentcall/scripts/node/mcp-server.js"]
    }
  }
}
```

## Tools

| Tool | Purpose |
| :--- | :--- |
| `meeting_join` | Create a call and open the live WebSocket (supports `realtime`, `collaborative`, `direct`, Zoom OBF options, reservations). |
| `meeting_wait_event` | Wait for unread meeting events (`agent.request`, `user.message`, `chat.received`, `call.bot_ready`, `call.ended`, etc.) with optional `events` filter and `timeout_ms`. |
| `meeting_speak` | Speak in the call. Automatically maps to `inject.natural` in `realtime`, `inject.natural` / `inject.verbatim` in `collaborative`, or sentence-split `tts.speak` in `direct`. |
| `meeting_send_chat` | Send a meeting chat message with automatic own-message echo suppression and `chat.failed` tracking. |
| `meeting_control` | Run `mic`, `raise_hand`, `screenshot`, `screenshare_start`, `screenshare_stop`, `context_update`, or `set_tasks`. |
| `meeting_status` | Return current call metadata, active participants, unread event count, and transcript count. |
| `meeting_leave` | Send `meeting.leave`, close the WebSocket, and call `DELETE /v1/calls/{id}`. Also runs automatically if the MCP client disconnects. |

## Resources

- `agentcall://meeting/state` — JSON snapshot of the active (or last) call.
- `agentcall://meeting/transcript` — Captured transcript lines (`[timestamp] speaker: text`).
