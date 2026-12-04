# Dashboard architecture

Vue 3, Pinia and Vue Router provide three views: Sessions, Connections and Settings. The Sessions view observes gateway-owned ACP sessions; it does not author or execute orchestration Plans.

The WebSocket runtime is a read-only observer. It receives registry snapshots and activity events without registering a messaging client. ACP history and activity snapshots come from the `/acp` HTTP endpoints. Shared types live in `src/acp/types.ts`.

Session, trace and response panes are resizable. Safe Markdown rendering disables raw HTML and images. Activity graphs show counted events and unknown observation gaps, without decorative motion. Peer exchanges and grant/revocation events appear in session activity.

Connections separates MCP callers from ACP providers. Model discovery is an explicit action that sends no model prompt. Provider credentials are never accepted or displayed by the UI.
