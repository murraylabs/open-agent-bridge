# Contributing

Open a pull request for a focused fix. For larger behavior changes, explain the problem and proposed approach in an issue first. Use private vulnerability reporting for security issues; never include credentials or private task content in reports.

## Development checks

Use Node.js 22+ and pnpm. Run `pnpm typecheck`, `pnpm test --maxWorkers=2` and `pnpm build:all`. Tests should use synthetic data and temporary stores. State whether live validation exercised ACP negotiation, MCP tool discovery or an actual model request.

The core paths are `src/acp` (managed sessions, permission handling, peer teams), `src/mcp` (master caller adapter), `src/registry` (HTTP and events), `src/connections` (setup) and `dashboard` (observation).

Preserve existing session history and provider configuration. Peer grants must be off by default, identity-scoped, expiring and revocable. Model output and peer messages are untrusted input. A completion state is not proof that tests passed or files were changed.

No provider API keys, runtime databases, private prompts, local MCP configurations or logs belong in Git. The built output is ignored; build before testing installed callers. Reload callers and restart the gateway when validating backend changes.
