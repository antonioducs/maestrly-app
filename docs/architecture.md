# Architecture

Maestrly App is a local-first Electron application. The desktop is divided by
process capability: React renders data, the preload exposes a narrow typed API,
and the main process owns durable state and privileged operations.

## Process model

```mermaid
flowchart LR
  UI[React renderer] -->|typed window.api calls| Preload[Preload bridge]
  Preload -->|validated IPC| Main[Electron main process]
  Main --> DB[(SQLite profile)]
  Main --> FS[Projects, notes, and assets]
  Main --> Git[Git and worktrees]
  Main --> PTY[Native terminals]
  Main --> Providers[Optional AI providers]
  Main --> MCP[Configured MCP servers]
  Main --> ML[Local ML utility process]
  Main --> Browser[Embedded browser surfaces]
  Main --> Artifacts[Artifact host utility process]
```

The primary renderer runs with context isolation enabled and Node integration
disabled. It is not a security authority: every sensitive identifier and payload
is checked again in the main process. Some trusted application renderers are not
Electron-sandboxed because they depend on the preload and native integration;
OAuth surfaces use stricter isolated sessions. See the
[security model](security-model.md) for the resulting assumptions. For the
separate Linux gateway and desktop containers used by remote bots, see the
[remote bots guide](bot-fleet.md).

## Component ownership

| Area | Owner | Responsibility |
| --- | --- | --- |
| `src/renderer/` | React renderer | Presentation, local drafts, navigation, and user intent |
| `src/preload/` | Preload bridge | Named typed operations and event subscriptions |
| `apps/desktop/src/main/` | Main process | IPC validation, lifecycle, SQLite, filesystem, processes, providers, permissions, and browser sessions |
| `src/shared/` | Pure shared code | Types, schemas, i18n catalogs, domain rules, and serialization contracts |
| `apps/desktop/runtime-assets/` | Package/runtime tooling | Optional Local ML runtime manifests, archives, and model preparation |
| `resources/` | Packaged assets | Icons, sounds, notices, and target-specific staged resources |
| `packages/artifact-host/` | Artifact host package | Artifact storage, versions, HTTP server, and viewer shell; desktop utility process or embedded gateway host |
| `packages/whiteboard/` | Whiteboard package | Headless board model (agent ops, merge of people's changes, outline, layout checks) used by the artifact host, and the Excalidraw canvas in `viewer/`, built outside the npm workspaces with its own lockfile |

Shared modules must not import Electron, React, or Node-only APIs. Renderer code
does not receive raw database handles, arbitrary IPC channels, process handles,
or integration credentials.

## Local ownership and persistence

The main process applies the channel-specific application identity before it
opens SQLite, resolves user-data paths, or acquires the single-instance lock.
Production, beta, and development profiles are separate. Development adds an
instance suffix, and no profile automatically imports data from the original
Maestrly desktop.

SQLite stores workspaces, groups, conversations, settings, usage, and
other app-owned records. Notes and project memory retain their filesystem and
index workflows. Repositories and worktrees remain external filesystem assets;
reset and export must not treat them as disposable profile data.

Schema changes and backfills run transactionally. Recovery code closes database
and file handles before replacing or repairing files, including on Windows.
Import, migration, reset, and destructive conversation operations use explicit
preview/confirmation or recoverable staging rather than implicit profile reuse.

## Project and developer tools

Git operations use structured argument arrays, isolated test configuration, and
credential helpers or SSH agents owned by the user's environment. Remote URLs
with embedded credentials are rejected. Worktree registration and filesystem
movement are coordinated so an interrupted operation can be inspected or rolled
back without deleting unrelated work.

Terminals are native PTYs owned by the main process. The embedded editor runs a
loopback VS Code server protected by a local token. Browser tabs live in a
separate persistent partition with explicit permission handlers. These tools are
powerful and remain inside the conversation/project permission model rather than
being exposed directly to React.

## Chat, Maestro, and providers

The chat service owns conversations, streams, tool state, permissions, usage,
and persistence. Provider adapters translate one stable internal contract into
API-key, Codex, Claude, GitHub Copilot, Grok, Google Antigravity ACP, or
compatible provider protocols. Provider failures are isolated from other local
features.

Maestro orchestrates a swarm of worker conversations from an orchestrator
conversation with Agent capabilities, conversation dispatch/linking tools, and
`swarm_update`. Each task starts a persistent worker conversation in its own
worktree branched from the orchestrator's HEAD, with its model candidates, mode
(`agent`, `design`, or `ask`), and instructions resolved from the Agent Pool;
swarm state is persisted in SQLite (`maestro_swarm_tasks`) and injected into
each orchestrator turn as a hidden `maestro-swarm.md` part.

An orchestrator conversation has two spaces over one context. The host marks a
turn woken by a worker's return as backstage at admission (`space: 'backstage'`
in the message metadata); every other turn is the conversation. The space only
decides where a message shows: the model reads both. `chat:history:page` pages
each space apart and returns totals for the backstage stretches between
conversation messages. A backstage turn reaches the person through
`tell_person`, whose message stays out of the model's context, and through
`person_decision`, which records a decision in `maestro_decisions` without
holding the turn. The host posts a failed backstage turn itself, and the
orchestrator's last words when nothing is left that could wake it again. An
answer to a decision is stored before it is delivered, and its delivery is
stored with the message that carries it. The host remains
authoritative for resource resolution, tool catalogs, permission prompts,
project scope, lifecycle, and usage accounting. Provider-native tools are
disabled or bridged through host-owned controls where the integration contract
permits it.

Credentials managed by the app are read in the main process through Electron
`safeStorage`. Subscription CLIs can use their own isolated homes or credential
stores. Only presence, status, and sanitized diagnostics cross into renderer
state.

## MCP, skills, and memory

MCP catalogs are discovered lazily. A configured stdio server is an external
local process; an HTTP server is an external network service. Tool schemas are
validated, calls remain permission-gated, and transports are disposed on
conversation/provider lifecycle changes.

A server can declare hundreds of tools, and a 500-tool catalog sent in full is
about 300k tokens on every request, which compaction cannot free. So no runtime
sends the schemas of external MCP tools with each request; the model learns that
a tool exists, then reads its schema when it needs it (`chat/mcp-discovery.ts`,
`chat/tool-policy.ts`):

- **Runtimes with tool search** (Claude, Codex, GitHub Copilot, and the OpenAI
  Responses harness on models that support it). Cached external tools become
  typed wrappers, and these and most Maestrly tools carry `deferLoading`
  metadata. The Claude Agent SDK runtime enables Claude Code's built-in
  `ToolSearch`, its only built-in, and registers them without `alwaysLoad`:
  Claude Code announces their names, and the model loads a schema when it needs
  one. Claude Code defers nothing while `ToolSearch` is off.
  Codex root threads group eager tools in `maestrly_host` and on-demand
  schemas in `maestrly_deferred`, keeping host names out of the native
  alphabetical list. The active turn supplies a compact index. Delegation
  and media tools use a loopback MCP server for parallel calls and media
  output. Both paths consult the current turn's executable tool map.
- **Every other runtime** (Cursor, Google Antigravity, API keys without tool
  search, Grok, and subagents on any of them). No wrapper is
  built. `mcp_search` carries an index of tool names within a fixed budget (a
  small server lists every tool, a large one lists what fits and counts the
  rest), ranks a keyword query, reads exact names or lists names a page at a
  time, and never returns a whole catalog. `mcp_call` runs a tool, and hands the
  schema back when its arguments are invalid. `mcp_read` runs only tools
  declared read-only, for subagents limited to read-only tools. A subagent
  inherits the typed wrappers of its parent only on a runtime that defers them.
  The Antigravity catalog always lists deferred tools by name and summary and
  serves their schemas through `get_tool_schemas`.

Most Maestrly tools (terminal, browser, notes, Debugger, Artifacts) also load
on demand. Runtimes with native search defer their schemas as above. For API
keys without search and AI SDK subagents, `get_tool_schemas` lists names and
short summaries. It accepts up to 25 exact names per call. AI SDK 7 snapshots
`activeTools` in `prepareStep` for both declarations and execution. Requested
tools join the end of the list on the next step, so a parallel call cannot
run a tool it just requested. Cursor fixes its SDK callbacks for a whole run.
Like Antigravity it uses `get_tool_schemas` and `call_tool`. Cursor requires
a lookup in the current run before forwarding arguments to the original callback.

BYOK and Cursor start each turn with the same compact prefix for a given
configuration. This favors prompt caching and avoids accumulating unused
schemas across turns. The host rebuilds the index from the tools allowed by
the current mode, group settings and worker restrictions. Loading a schema
never grants permission to execute a tool.

The tools the prompt asks
the model to use unprompted (`memory_search`, `memory_read`, `memory_upsert`,
`history_search`, `history_read`, `plan_read`, `preview_interface`), `mcp_search`,
`mcp_call` and the built-in tools stay loaded everywhere: a lookup step would
discourage them, and discovery cannot depend on a lookup. A cached catalog serves searches and calls
for six hours, so calling a tool does not list the whole server first; Plan and
Ask always check a live listing, because a tool may have stopped being read-only.

Remote servers that require OAuth use the SDK's `authProvider` on their
transports (`chat/mcp-oauth.ts`). The host that runs a server keeps its sign-in
and refreshes it; the interactive sign-in (`chat/mcp-oauth-connect.ts`) runs on the
person's computer and hands the result to that host through
`chat:mcp-oauth:store`. Background turns never start a sign-in: a server without
one fails with a "connect it in Settings" error and shows **Needs sign-in**. See
[MCP OAuth sign-in](security-model.md#mcp-oauth-sign-in).

A server can keep several signed-in accounts. `buildMcpTools` resolves the
accounts that serve the conversation (scope and per-conversation toggles); with
several, each cached wrapper gets a required `mcp_account` parameter and
`mcp_call` an `account`, and the call runs on a per-account connection
(`McpServer.oauthAccountId`, pooled by `mcpConnectionKey`).

Skills are local packages installed from an explicit source. Project memory and
notes are local data, with indexes treated as reproducible caches. Promotion to
shared repository knowledge is an explicit filesystem write rather than an
automatic upload.

### Plugins

A plugin bundles skills and MCP servers, and sometimes runtime-specific parts
such as hooks, commands, agents or app connectors. The main process
(`main/plugins/`) reads three formats: Agent Plugins 1.0 (`plugin.json`),
Codex (`.codex-plugin/plugin.json`) and Claude Code
(`.claude-plugin/plugin.json`, or a marketplace entry acting as the manifest).
All three are normalized into one model of skills, agents, MCP servers, inputs
and a component inventory. Each component carries a support status
(`supported`, `adapted`, `not-run`, `unavailable` or `invalid`), and the plugin
is either portable (it works the same with every model) or not compatible, with
explicit reasons; only portable plugins are offered.

Sources are Git repositories. The system `git` downloads them as depth-one,
blob-less partial clones with sparse checkouts, so only the files Maestrly
reads are materialized. Installed versions are immutable copies under
`<userData>/plugins/packages`. A plugin is installed once per host and enabled
globally or for selected projects.

No provider-native plugin feature is used. Plugin skills (`<plugin>:<skill>`)
join the skill catalog and `use_skill`, plugin commands become
user-invocable skills, and plugin agents join the subagent catalog
(`listPluginAgents`, merged in `listEffectiveAgents`) as `<plugin>-<agent>`
with Claude tool names mapped to Maestrly's and no model of their own. Plugin MCP servers join the proxied MCP surface through
`listRuntimeMcpServers`, so every provider (API keys, Claude, Codex, GitHub
Copilot, Cursor and Google AI) receives them through the mechanism it already
uses for skills and MCP. Contexts that switch MCP off by id cover plugin servers
too. On a remote workspaces host, the `chat:plugins:*` channels run on the host,
so a remote conversation uses the host's plugins.

Plugin hooks run in the main process, never in a provider runtime, with
Claude Code's stdin/stdout contract (`chat/plugin-hooks.ts`,
`plugins/hook-command.ts`). `listPluginHooks` returns only the hooks whose
digest the person approved. Tool hooks wrap each runtime's Maestrly `ToolSet`
(`wrapToolSetWithHooks`) before it is adapted to the model, for the API-key,
Claude, Codex, Cursor, GitHub Copilot and Google AI runtimes and for
subagents; tool names and inputs are translated to Claude Code's
(`chat/plugin-hook-tools.ts`). A Codex thread with tool hooks starts without
environments, shell or native web search and receives Maestrly's shell, file
and `web_search` tools instead, under its own thread key. Code and plan
reviewers run as Ask subagents, so no hook runs for them. `startSend` runs
`SessionStart` and
`UserPromptSubmit` before the prompt is stored, as hidden parts of the
message (outside the cached project context), records the session's
compaction boundary in the conversation's preferences (`hookSession`, which a
conversation move leaves behind), and turns a `Stop`
hook's reason into an internal continuation turn, like the Plan guard. Hook notices are a stream event (`hook-notice`) that is
never persisted. The mobile API of a host (`remote-host/server/mobile-api.ts`)
lists plugin servers by the conversation's scope, offers each account of a
server with several as an entry `<serverId>#<accountId>`, and reports a blocked
prompt as `blocked-by-hook`.

A bot environment serves the same engine through environment-settings
operations behind the `environment-plugins-v1` feature (gateway, announced in
`moreFeatures` of `/v1/meta`, past the 20 features older desktops read) and
capability (instance). The protocol lists the plugin operations explicitly
(`FLEET_PLUGIN_SETTINGS_OPERATIONS`) with strict schemas; the gateway checks the
capability and forwards them. `bringPlugin`, `setMcpOAuth` and
`mcpOAuthDescriptor` carry plugin values, OAuth tokens and the own OAuth client's
secret, so they have no renderer channel: this computer's main process calls them
(`fleet:plugins:bring`, `fleet:mcp-oauth:connect`).

## Browser and loopback services

Embedded browsing is expected network activity initiated through browser or web
features. Site permissions are denied by default for shared browser sessions and
navigation-sensitive surfaces restrict popups and cross-origin transitions.

The embedded editor binds to loopback and uses random local capability tokens.
Tokens are not a substitute for operating-system isolation; they limit
accidental or unrelated local access while the owning process is alive.

[Artifacts](artifacts.md) are hosted only on the bot server. Pages render in a
sandboxed, opaque-origin frame; see the [security model](security-model.md#artifacts).
The desktop keeps the artifact host package only for what earlier versions
published on this computer: it starts the host in a utility process, on a random
loopback port, to list, move, export, or delete those artifacts, and stops it
when idle. The main process talks to it over a typed message channel and never
opens its database. Those artifacts never open in a viewer or accept new
versions.

The bot gateway embeds the same artifact host with `/data/artifacts` storage
and a separate viewer listener on container port 4010, published on host
loopback. Fleet network clients cannot connect to that viewer; the Docker
bridge gateway remains allowed for forwarded host connections. Paired devices
call typed admin/upload RPCs through the device API; bots use their internal API
with method and ownership restrictions. Neither API exposes database snapshots.
The viewer accepts remapped loopback ports and exact configured public origins.

The desktop publishes only to the paired server and never falls back to this
computer on failure. The Artifacts center lists the server's artifacts,
identifying device and bot ownership; conversation tools retain their narrower
owner and conversation/project scope. The desktop renders missing server
thumbnails when it lists those versions. Moving an earlier local artifact uses
device-only export, blob upload, and import RPCs that keep its ID: the gateway
records the moving device as owner, and the desktop deletes the local copy only
after reading the server's copy back and finding it identical.
Installer-managed VPS connections use independent gateway and artifact SSH
tunnels; local Docker uses a separate loopback artifact port. Public addresses
and external visitor access are configured manually. See
[artifact hosting](artifacts.md#hosting).

## Local ML and package boundaries

Local embedding, transcription, and inference execute in an Electron utility
process using a target-specific archive staged outside the application ASAR.
Runtime manifests bind versions and critical files. Package tooling includes
only one platform/architecture payload, rejects foreign native packages, checks
resource placement, and enforces measured or fallback size budgets.

The base electron-builder configuration uses an explicit file allowlist. Build
directories, source, private environment files, and unstaged runtime families
must never enter a package by default. A source build or ad-hoc package remains a
validation artifact, not a signed supported release.

## Failure isolation

- Provider, model-catalog, MCP, runtime-download, and browser failures do not
  prevent local projects from opening.
- Writes expose errors and preserve drafts instead of reporting optimistic
  success after a failed durable operation.
- Long-running processes have cancellation, timeout, and ownership rules.
- Partial export reports omissions; reset refuses unsafe migration states.
- Package and runtime verification fails before publication, which is disabled
  in checked-in configuration.

## Verification

Unit tests cover domain rules, IPC contracts, persistence, providers, process
lifecycle, permissions, recovery, and package inspection. Repository-policy
tests enforce local-only boundaries, commit format, dependency exceptions,
workflow pinning, governance, and documentation links.

Electron tests launch the built application with isolated profiles and synthetic
repositories. On pull requests, CI runs the complete check and Electron suite on
Linux and the unit tests on macOS and Windows; on `main` it runs every suite on
all three. A separate scheduled workflow builds native packages and executes the
packaged desktop and Local ML smokes. See [Development](development.md) and
[Contribution guidelines](../CONTRIBUTING.md).
