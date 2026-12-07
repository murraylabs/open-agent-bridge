# CLI reference

- `registry start --port 4999`: run the gateway; add `--daemon` for background use.
- `registry stop` / `registry status`: manage/check the daemon.
- `up`, `down`, `status`: lifecycle shortcuts.
- `mcp start --no-auto`: stdio MCP caller adapter for a running gateway.
- `mcp config --local`: print a standard MCP server entry.
- `mcp config --write --local`: merge the entry into `.mcp.json`.
- `mcp status`: check gateway availability.
- `init`: configure a project's MCP entry and start the gateway.
- `list --identity global`: list ACP sessions.
- `dashboard`: open the observer dashboard.
- `prune`: remove stale caller registrations.

The CLI reads `~/.open-agent-bridge/.env` automatically. See the README for migration from removed A2A, plugin injection and HTTP/SSE MCP commands.

## `oab start` (source preview)

Runs the registry/dashboard and paired Agent Deck voice together in the foreground.

```bash
oab start --port 4999 --workspace /absolute/path/to/project
```

- `--workspace <dir>`: required; existing directory for new voice tasks.
- `-p, --port <number>`: registry port, default 4999.
- `--no-voice`: run only the local registry/dashboard, without reading cloud credentials.
- `--codex-auth <file>`, `--providers <list>`, `--provider <name>`, `--model <id>`:
  same voice options as `cloud voice`.

A registry already listening on the port is reused and never stopped by this command.
Ctrl+C stops the services this command started. An unpaired gateway runs locally and
prints pairing instructions. A missing or expired Codex login only makes GPT Live
unavailable; [local voice](../README.md#local-voice-optional) and history still work. Stop any separately running `cloud voice` before switching.
Registry data remains under `~/.open-agent-bridge`; `--workspace` does not relocate it.
