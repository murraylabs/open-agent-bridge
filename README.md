# @murraylabs/open-agent-bridge

Maintained by Murray Labs. This is an independent fork of [kevinArgueta96/open-agent-bridge](https://github.com/kevinArgueta96/open-agent-bridge), originally created by kevinArgueta96. It is not an official upstream release. The original MIT licence and copyright notice are preserved in [LICENSE](LICENSE).

A local gateway that lets a master agent delegate work to ACP subagents and lets you watch their sessions in a dashboard.

**MCP caller → gateway → ACP provider.** Supported providers: Codex, Claude Code, Antigravity, Pi, OpenCode and Devin. The master owns orchestration; the dashboard shows tasks, responses, activity and permission requests.

## Start

Requires Node.js 22.21.1+ (or a newer LTS). Install the prebuilt release with npm; no checkout, pnpm or build step is needed:

```bash
npm install -g @murraylabs/open-agent-bridge
open-agent-bridge registry start --port 4999
```

Open [the dashboard](http://localhost:4999/dashboard/). Keep this command running in your terminal, or use `registry start --daemon`. `registry stop` stops a daemon started by the bridge. `oab` is a shorter alias for `open-agent-bridge`.

The release includes the dashboard. Provider CLIs/adapters are installed separately (see below). Credentials and history remain in `~/.open-agent-bridge`, outside the installed package. Updating the package does not delete them. Stop your gateway before upgrading, then run the install command for the new release and restart it.

The public npm package is [@murraylabs/open-agent-bridge](https://www.npmjs.com/package/@murraylabs/open-agent-bridge), scoped to distinguish this fork from upstream. The CLI commands remain `open-agent-bridge` and `oab`. The original unscoped v0.2.0 tarball remains available in [GitHub releases](https://github.com/murraylabs/open-agent-bridge/releases/tag/v0.2.0).

### Build from source

Contributors also need pnpm:

```bash
pnpm install
pnpm build:all
node dist/cli/index.js registry start --port 4999
```

### One-command startup (source preview)

Run the registry, dashboard and Agent Deck voice together in one terminal:

```bash
node dist/cli/index.js start --port 4999 --workspace /absolute/path/to/project
# Installed CLI, once this preview is released:
oab start --port 4999 --workspace /absolute/path/to/project
```

`--workspace` is required and sets the working directory for new voice tasks. If
paired with `oab cloud login`, voice starts using your local Codex login; otherwise
the registry and dashboard run with instructions for enabling voice. Use `--no-voice`
for local-only operation. Provider, model and Codex-auth options match `cloud voice`.
A healthy registry already on that port is reused. Ctrl+C stops voice and only a
registry this command started; a reused registry stays running. Startup errors clean
up the services created by this command.

When switching from two terminals, stop the old `cloud voice` first to avoid competing
voice connections. Stop the old registry too if you want this command to own both.
The separate `registry start`, `cloud voice` and background `up` commands still work.
Saved registry data remains under `~/.open-agent-bridge`; `--workspace` does not relocate it.

## Connect a master agent

Configure the caller's MCP client with this stdio server (replace the path with your checkout):

```json
{
  "mcpServers": {
    "open-agent-bridge": {
      "command": "node",
      "args": ["/absolute/path/open-agent-bridge/dist/cli/index.js", "mcp", "start", "--no-auto"],
      "env": { "AGENT_BRIDGE_IDENTITY": "global" }
    }
  }
}
```

`open-agent-bridge mcp config --local` prints an entry using the installed paths. `mcp config --write --local` merges an entry into `.mcp.json` for clients that read that format. Other clients may use a different configuration shape: import the command, arguments and environment into their MCP settings. Devin can also be an MCP caller: import the generated entry into its MCP settings (or use `devin mcp add`). Pi needs an MCP-capable extension such as `pi-mcp-adapter`; Pi's ACP adapter is a separate component.

**Connections → Callers** provides setup guidance. Claude and Codex have direct setup actions; other clients receive a copyable configuration command. No live-message injection plugin is required. Restart/reload the caller after configuration. A caller connection check confirms a live MCP registration, not access to a model provider.

`mcp start` requires the separately running gateway. `--no-auto` remains accepted for existing configurations. Callers never own the gateway lifecycle: closing one caller does not stop other callers’ tasks. Use one persistent gateway and any number of MCP callers. Identity namespaces separate session listings and team grants; they are local routing scopes, not authentication between OS users.

## Set up subagent providers

Install adapters in the same environment as the gateway:

| Provider ID | ACP command | Setup |
| --- | --- | --- |
| `codex` | `codex-acp` | `npm install -g @agentclientprotocol/codex-acp`, then `codex login` |
| `claude` | `claude-agent-acp` | `npm install -g @agentclientprotocol/claude-agent-acp`, then `claude auth login` |
| `antigravity` | `agy acp --stdio` | Install Antigravity and sign in through `agy` |
| `pi` | `pi-acp` | Install Pi, then `npm install -g pi-acp@0.0.35`; configure providers in Pi |
| `devin` | `devin acp` | Install [Devin CLI](https://docs.devin.ai/cli), then `devin auth login` |
| `opencode` | `opencode acp` | Install OpenCode, then `opencode auth login` |

[OpenCode supports ACP directly](https://opencode.ai/docs/cli/acp). [Pi uses a community ACP adapter](https://github.com/svkozak/pi-acp); the pinned version requires Pi 0.81.0+. Commands must be on the gateway's PATH. Windows and WSL installations and credentials may differ.

**Connections → Subagents** checks ACP negotiation and model discovery without sending a task. Success does not certify that a paid model request will succeed. The same application can act as both caller and subagent.

## Credentials and defaults

The CLI automatically loads `~/.open-agent-bridge/.env` before command configuration, including background gateway startup:

```dotenv
OPENROUTER_API_KEY=your-full-key
```

The file is optional and lives outside the repository. Existing environment variables, including Node `--env-file` values, take precedence. Project-local `.env` files are not automatically loaded. On Linux/macOS, restrict access with `chmod 600 ~/.open-agent-bridge/.env`.

Restart the gateway after changing the file. Subagent processes inherit its environment; each provider uses the variables it supports. Provider-native credentials stay in the provider's own store. Keys are not entered or displayed in the dashboard.

## Optional Agent Deck pairing (source preview)

The source checkout supports pairing this computer with Agent Deck:

```sh
pnpm exec tsx src/cli/index.ts cloud login
pnpm exec tsx src/cli/index.ts cloud status
pnpm exec tsx src/cli/index.ts cloud logout
```

After building, these are `oab cloud login`, `oab cloud status`, and `oab cloud logout`. This is not yet part of the published 0.2.3 package. Agent Deck is currently a closed pilot requiring an approved Google account. Login opens a browser to confirm a code; `--no-open` prints the link for headless hosts, `--name` selects a display name, and `--url` selects another HTTPS service origin.

The gateway credential stays in `~/.open-agent-bridge/cloud.json`, outside the project and installed package. It has owner-only file permissions on Unix and inherits the user's profile permissions on Windows. Logout revokes it at the service before removing the local copy; a network failure leaves the file intact so revocation can be retried. **Disconnect** in Agent Deck also revokes it. Pairing does not expose the local registry or enable remote task execution yet. Existing local MCP and dashboard use requires no cloud login.

## Delegate and resume

1. Call `acp_models(provider, cwd)` for available model IDs and the current default.
2. Call `acp_delegate(provider, cwd, task, requestId, modelId?)`. `cwd` must be an absolute directory. The result contains `session.id` and `run.id`.
3. Poll `acp_wait(runId)` until the run finishes or needs permission. Each wait lasts at most 25 seconds. A running result is not a failure.
4. Follow up with `acp_delegate(sessionId, task, requestId)`. Use `acp_sessions` and `acp_session` to recover sessions and inspect history.
5. Review permission details before calling `acp_permission`. Only one-time approval is supported. `acp_stop` cancels and releases a session without rolling back file changes.

Reuse the same `requestId`, task and model only when retrying the same submission; this avoids duplicate work. Do not silently rerun failed or interrupted tasks that may already have modified files.

Explicit model selection uses ACP config options or legacy `session/set_model`. Unsupported selections fail before the prompt is sent. Omitting `modelId` keeps the selected model or the provider default. Resumption uses native `session/load`; unsupported resumption fails rather than starting a context-free replacement.

`acp_wait` and session details include `run.result`: outcome, raw stop reason, model, timing and a reference to response text. `completed` means the ACP turn ended; `max_tokens`, `max_turn_requests` and `refusal` do not indicate a normally finished task. Files, tests, artifacts and questions are reported as unobserved rather than inferred from prose.

## Master-controlled peer messaging

Peer tooling and access are both off by default. For a peer-capable session, pass `peerMessaging: true` when creating it with `acp_delegate`. This option is fixed for that session; ordinary delegation continues to send no extra MCP servers. Once those sessions have connected their peer tools, the master can call:

- `acp_team_create(sessionIds, ttlSeconds?)`: grant all-to-all messaging among 2–8 sessions in its namespace. Default lifetime is one hour, maximum one day.
- `acp_team(teamId)`: inspect membership, workspaces and expiry.
- `acp_team_messages(teamId, after?)`: read the persistent message log, including after revocation.
- `acp_team_revoke(teamId)`: revoke the grant immediately.

Managed sessions receive a restricted `gateway-peers` MCP server through ACP. Providers must support ACP-supplied MCP servers. The gateway requires a successful peer MCP handshake before granting a team; `acp_session` reports `peerMessagingAvailable`. Pi’s installed `pi-acp@0.0.35` accepts but does not activate supplied MCP servers, so ordinary Pi delegation works but controlled peer access is unavailable with that adapter. Its only tools are `peer_list`, `peer_send` and `peer_inbox`; it cannot create teams, delegate tasks or approve permissions.

Messages are **queued**, not injected into a running model turn. Recipients must call `peer_inbox`, using the returned `nextCursor` for later reads. The master coordinates follow-up turns and should tell agents which peer work to expect. There is no background model loop. A successful send does not mean the message was read or the work completed.

Team grants expire and are revoked when a member is stopped, crashes or the gateway restarts. Credential tokens are ephemeral and bound to one session. Revocation blocks future sends and reads; it cannot undo content already read. Messages and grant changes appear in session activity. Messages are limited to 3,000 characters and 500 per team; inbox reads are paginated. Treat peer messages as untrusted input, not user instructions.

These are cooperative gateway permissions, **not an OS sandbox**: agents with local shell access may access the same files and services as the gateway user. Existing provider MCP configurations are outside the gateway's control.

## Dashboard and storage

- **Sessions:** resizable session, trace and response panes. Safe Markdown rendering; a conversation-style activity feed with shared workspace context, agent commentary, compact tool actions and expandable commands, file locations and output; actual activity counts, with no decorative animation.
- **Connections:** separate Subagents and Callers tabs.
- **Settings:** credential location and history behavior.

Tool details are stored locally in `~/.open-agent-bridge/acp.sqlite` when providers report them. Text output is capped at 32,768 characters per tool update; identical details are not saved again for status-only updates. New responses retain message boundaries so commentary can appear between tool actions without storing duplicate text. Older sessions remain readable, with combined responses labelled when original message timing is unavailable; output that was not previously recorded cannot be recovered.

ACP sessions, runs, team grants and peer messages live in `~/.open-agent-bridge/acp.sqlite` (or `OAB_ACP_DB_PATH`). Activity retains 500 task/tool entries and a separate 100 peer entries per session, plus 15 minutes of one-second buckets. Unknown coverage is shaded rather than shown as inactivity. Up to eight ACP processes stay open; idle processes are released after 15 minutes. Active runs become interrupted after a gateway restart and are never automatically replayed.

`~/.open-agent-bridge/config.json` stores monitoring preferences only. Existing preferences migrate to include newly supported providers. Historical channel data in `~/.open-agent-bridge/registry.sqlite` is preserved.

## Migration from the older bridge

This gateway-focused version removes the dashboard Plans builder and inbox, skill-based A2A execution, StateGraph composition, live interactive-session injection plugins and their specialized CLI commands. MCP callers expose the ACP tool set instead of the old channel messaging tools. The public library exports now focus on ACP and the gateway. Embedded auto-start is retired to keep the gateway independent of any caller. HTTP/SSE MCP serving is retired; configure stdio MCP callers.

Reload your master's MCP connection after upgrading. Replace old plugin-based caller setup with a standard MCP entry. Previously installed plugins/extensions and external MCP configuration are not automatically deleted; remove old bridge injection integrations from the client's own settings to avoid duplicate connections. Existing files, credentials, ACP history, old channel history and browser-stored plans are not erased.

The channel routing/storage modules remain available internally while controlled peer messaging settles. The old unrestricted messaging API is not the authorization path for ACP peers.

## Windows ACP troubleshooting

The bridge resolves the npm-installed `codex-acp`, `claude-agent-acp` and
`pi-acp` entry points from PATH and launches them directly with Node, without a
shell. Global npm and local `node_modules/.bin` layouts are supported. Native
executables and Linux/macOS command launching are preserved. Restart the gateway
after installing adapters or changing PATH.

Bridge-launched adapters and background registry processes use `windowsHide`.
This does not control subprocesses launched by adapters themselves; those adapters
must also hide their Windows child processes.

For a stalled or crashing adapter, optionally set `OAB_ACP_INCLUDE_STDERR=1` in
the **gateway's** environment and restart it before a new diagnostic run. Transport
errors and request timeouts then include the last 8192 characters of adapter stderr.
This is off by default: stderr can contain credentials or private content, and error
text is persisted in session history and visible to clients. Review it before sharing.
Stdout remains reserved for ACP, and enabling diagnostics does not replay old runs.

Model discovery only verifies the adapter handshake. Check an actual response too.
Expired Claude OAuth sessions require signing in in the Windows environment; Pi
provider quota errors require an available model/quota. Some Pi adapter versions
translate provider errors into ACP `end_turn`, so a completed turn alone is not proof
of a successful response. The bridge cannot recover errors suppressed by an adapter.

## Development

```bash
pnpm typecheck
pnpm test --maxWorkers=2
pnpm build:all
pnpm dev:dashboard
```

Builds clean compiled output so removed commands do not remain in `dist`. Run `build:all` when serving the dashboard. The development frontend uses Vite on port 5173.

See [architecture](docs/architecture.md), [CLI reference](docs/cli-reference.md) and [development](docs/development.md).

## License

MIT. See [LICENSE](LICENSE).

Provider icons use the MIT-licensed [Lobe Icons](https://github.com/lobehub/lobe-icons) collection. Attribution and licence text are bundled with the dashboard in `THIRD_PARTY_NOTICES.txt`.

#### Agent Deck subscription voice (source preview)

After `oab cloud login`, run `oab start --workspace /path/to/project` (source preview),
or use `oab cloud voice` alongside a running registry, to enable voice conversation from your
Agent Deck gateway card. The connector reads your current local Codex ChatGPT login
from `~/.codex/auth.json`, or the file given with `--codex-auth <file>`. It does not
copy or refresh that login, send it to Agent Deck, or fall back to an API key.
Only GPT Live needs the login; without it the connector still starts for local voice and
history. If the login expires, sign in with Codex again.

This uses the subscription `gpt-live-1.1-codex` route with Cove or Juniper; it is
distinct from the public GPT-Live API and its availability/contract can change. Your
ChatGPT subscription limits apply. ChatGPT history is not available.

#### Local voice

Agent Deck can optionally use speech servers running on this computer instead of GPT Live. No
Codex login is needed. Nothing is installed by this package: install and start the
servers yourself, for example [whisper.cpp](https://github.com/ggml-org/whisper.cpp/tree/master/examples/server)
for listening and [Pocket TTS](https://github.com/kyutai-labs/pocket-tts) for speaking.
Run them yourself:

```bash
whisper-server -m /path/to/ggml-base.en.bin --host 127.0.0.1 --port 8178
pocket-tts serve --host 127.0.0.1 --port 8179
```

Then create `~/.open-agent-bridge/local-voice.json` (read on each use, no restart needed):

```json
{
  "transcription": { "provider": "whisper.cpp", "url": "http://127.0.0.1:8178" },
  "synthesis": { "provider": "pocket-tts", "url": "http://127.0.0.1:8179" }
}
```

To have the gateway start them, so that `oab start` is enough after a reboot, add
`launch` to either entry:

```json
{
  "transcription": {
    "provider": "whisper.cpp",
    "url": "http://127.0.0.1:8178",
    "launch": {
      "command": "/absolute/path/to/whisper-server",
      "args": ["-m", "/absolute/path/to/ggml-base.en.bin", "--host", "127.0.0.1", "--port", "8178"]
    }
  },
  "synthesis": {
    "provider": "pocket-tts",
    "url": "http://127.0.0.1:8179",
    "launch": {
      "command": "/absolute/path/to/pocket-tts",
      "args": ["serve", "--host", "127.0.0.1", "--port", "8179"]
    }
  }
}
```

`command` is an absolute path to an executable (no shell, `~` or variable expansion; not a
Windows `.cmd` or `.bat` file), and each argument is a separate string. Make the host and
port match `url`. A server is started only when local voice is first checked or used and
nothing is listening at its address; it reports "starting" until healthy, and after two
minutes that it is not ready (it is left running, not restarted). Changed launch settings
stop the old process first and start the new one on a following check. Its output is
discarded, so run the command yourself to diagnose it. After a failure or exit it is not
tried again for 30 seconds, and only on the next check. Stopping the gateway stops the
servers it started, never ones that were already running. Nothing is installed or
downloaded by the gateway itself.

URLs must be plain loopback `http://` origins. `synthesis.voices` optionally replaces the
offered voices with `[{"id":"alba","name":"Alba"}]` entries; ids must be Pocket TTS
built-in voice names. Pick voices that match the server's `--language`. The first use of a
voice may download it, so try each once with `pocket-tts` before relying on it.

You speak one request at a time (up to 30 seconds) and wait while it is answered. There is
no narrating model: your transcribed words go to the same routing and lead agent as GPT
Live, and status and agent replies are read aloud, shortened when long. **Stop speaking**
stops audio only, never a task. Switching engines keeps the conversation, lead and tasks.
Audio passes through the Deck relay to this computer and is never saved here; transcripts
are saved as usual. Local calls have no ten-minute limit.

Other speech servers can be supported by adding an adapter to the registry in
`src/cloud/local-voice-providers.ts`.

#### Voice tasks

Ask for an agent by name, such as "ping Gemini Hydrogen". The connector sends the task
to the registry already running on this computer (`oab registry start`) as an ACP task.
Progress and the reply appear in Agent Deck and the local dashboard, and the reply is
spoken. Follow up by selecting the session in Agent Deck or saying "follow up".
A spoken "Gemini" means Antigravity unless you name or select another provider or session.

- `--workspace <dir>`: where new tasks run. Defaults to the current directory. Neither
  the browser nor the voice model can change it.
- `--registry-url <url>`: loopback `http://` only. Default `http://127.0.0.1:4999`.
- `--providers <list>`, `--provider <name>`, `--model <id>`: limit agents or set a default.

Questions about the gateway itself ("list gateway sessions", "what do you know about this
gateway?", or a session ID) are answered directly and read-only from the local registry,
without starting any agent. They can show sessions started by any client on this gateway.
Looking up a session does not add it to the conversation or grant control over it.
Sessions already linked to this conversation can still receive follow-ups; approvals
and cancellation require clicks in Agent Deck. The voice assistant starts each call with a short
overview (gateway name, platform, workspace folder name, enabled agents, session counts and
the newest sessions); it cannot see your screen or earlier ChatGPT conversations.

#### Lead agent

Each conversation has one persistent lead agent (provider, model and session) that owns
the disk and project context; the voice model is only the interface. The first work
request picks the lead from a named model, the `--provider/--model` default or the Deck
selection. If none applies, the request is saved and you are asked once; answering with
only a model ("Use Hydrogen on Antigravity") selects it and runs the saved request. All
ordinary follow-ups reuse the same agent session, across calls and restarts. An explicit
one-off ("ask Sonnet to review this") uses another agent without replacing the lead.
A selected lead's session starts with the next request; a lead that is missing, busy or
cannot be resumed is reported, never replaced or retried silently.

The workspace is pinned when the conversation starts, so resumes
and transfers keep it even if `--workspace` changes. Changing the lead is explicit only
(`{"lead":"transfer",...}`, "transfer to Sonnet on Claude", or the Deck) and is refused
while the lead is running, waiting for approval or unconfirmed. A transfer keeps the old
session and history, and the new lead's first session opens with a bounded handover of
conversation notes (no cancellation). If a lead is chosen with no live call, the saved
request waits until you resume the conversation, then runs once. Older histories without
a lead keep working and never adopt unrelated sessions.

Spoken requests start agent tasks, and speech can be misheard. Agents still ask for
permission according to their own settings; permissions are answered only by clicking
in Agent Deck, never by voice. The local dashboard shows these tasks but cannot answer
or cancel them. Ending a call does not stop or retry a running task. Resume the same
conversation to see it, approve or cancel it; an unanswered permission request is denied after five
minutes. Request text, agent replies and permission details pass through the Deck relay,
and spoken results are sent to OpenAI.

#### Voice conversation history

Transcripts and task outcomes are saved on this computer in
`~/.open-agent-bridge/voice-conversations/<device>/` as private (0600) files. Audio and
credentials are never saved. Resuming sends recent turns and a short excerpt of older ones
to a new voice session; long histories are not recalled in full. Each conversation sees only
its own tasks. Delete a saved conversation
from the Conversations list in Agent Deck (not while its call is open); this removes only
the local transcript file, never agent sessions or tasks. Only the newest 50
conversations are kept; starting more deletes the oldest. To erase history, stop
`oab cloud voice` first (it caches open conversations and could write them again), then
delete the folder.

Keep this foreground command running while talking. Ctrl+C stops voice access.
With GPT Live the browser sends audio directly to OpenAI; Deck relays signaling and captions.
GPT Live calls end after ten minutes; every call ends on browser disconnection, or loss of its heartbeat for
45 seconds. Reconnection never resumes a call automatically. This command is not
included in the published 0.2.3 package yet.
