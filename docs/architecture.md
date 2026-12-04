# Architecture

MCP callers use the gateway’s ACP tools. The registry HTTP process owns AcpManager, persistent SQLite history, permission requests and dashboard activity events. ACP providers run as stdio children. Provider credentials remain in their own stores or the gateway environment.

`src/acp` contains provider lifecycle, model negotiation, storage, restricted peer tools and team grants. `src/mcp/adapter.ts` exposes master tools and registers live MCP callers. `src/connections` supplies setup guidance and caller checks. `dashboard` observes sessions and does not orchestrate Plans.

The retained registry channel store preserves older history. Peer authorization is separate: ephemeral session tokens, master-created expiring teams, bounded persistent mailboxes and explicit reads. Local identity namespaces are not authentication between OS users.
