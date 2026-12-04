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
