# Development

Requires Node.js 22+ and pnpm. Run `pnpm install`, `pnpm typecheck`, `pnpm test --maxWorkers=2`, then `pnpm build:all`. Use `pnpm dev:dashboard` for frontend development.

Tests use synthetic credentials and temporary/in-memory stores. Never commit provider credentials, session databases, runtime logs or private task content. Build output is ignored. Keep model/API smoke tests separate from unit tests and state whether a check exercised protocol discovery or an actual model request.
