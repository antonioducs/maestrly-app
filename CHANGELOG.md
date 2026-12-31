# Changelog

User-visible changes by version. Downloads are on
[GitHub Releases](https://github.com/antonioducs/maestrly-app/releases).

## [Unreleased]

## [0.57.0] - 2026-12-31

### Added

- **Silence Maestro worker alerts by default**: adds a host-scoped **Maestro
  worker alerts** toggle (`chat.maestroWorkerAlerts`, off by default) in
  **Settings → Appearance & sound → Alert sounds**, with a host selector when
  multiple hosts are online. While off, Maestro-orchestrated worker turns stay
  silent on `working`, `ready`, `error`, and `idle` across desktop sounds,
  system and remote notifications, app/sidebar/Inbox badges, and mobile
  push/badges/Inbox (direct pairing and bot-server gateway paths). Permission
  requests (`waiting`) still alert everywhere and clear once resolved or
  aborted, manual turns sent directly in a worker conversation still alert
  normally, and Maestro-managed worker plans are excluded from
  `hasPendingPlan` in mobile attention sync.

### Fixed

- **OpenAI dictation model migration**: switches API dictation (desktop and
  `bot-gateway` for phone dictation via `@maestrly/bot-fleet-protocol`) from
  the deprecated `gpt-4o-transcribe` model to `gpt-transcribe` and sends
  `languages[]` for OpenAI while keeping `language` for Groq. Updates the
  desktop pricing estimate to about `$0.0045/min`.
- **Inline consumed mid-turn steering messages**: records consumption anchors
  (`status: 'consumed'` with `assistantMessageId` and `afterPartId`) in SQLite
  for Codex, Claude Agent SDK, and Antigravity turns, keeping existing
  `queued`/`failed` records compatible. Interleaves consumed instructions
  chronologically between pre-steer and post-steer assistant slices across the
  desktop chat UI (clearing the queued badge and keeping active scroll/thinking
  below the steer), fleet/mobile transcript projections, and portable
  transcripts.
- **Unnecessary Codex compaction and oversized summaries**: uses the matching
  thread's measured occupancy during preflight, defers transcript reads until
  needed, checks actual replacement history when resume fails or configuration
  changes, rejects pending requests that cannot fit even after compaction,
  caps recent tool output protected from clipping in automatic Codex summaries
  (preserving originals and the verbatim tail), avoids overlapping foreground
  preparation, keeps ready summaries available, and distinguishes oversized
  history estimates from measured usage in the context meter.

### Changed

- **Dependency maintenance**: refreshes transitive `js-yaml` to `4.3.3` and
  affected `ws` `7.x` copies to `7.5.16`, and updates the `glob` override to
  `15.0.20` for `@electron/asar` to clear `audit:dependencies` advisories with
  no exceptions.

## [0.56.0] - 2026-12-30

### Added

- **Move voice calls to local and remote conversations**: matches conversations
  by name and workspace in either order, tolerates misheard names, and offers
  choices instead of guessing on ambiguous or approximate matches. Extends
  Realtime calls to conversations on paired computers while keeping audio and
  the Realtime session on the calling computer and sending instructions as text
  (queued when a remote conversation is busy). Switches destinations only after
  Realtime accepts the new session and the main process confirms the target,
  keeps the previous route when a move fails, and forwards ordinary instructions
  that only sound like a call request to the active conversation once.
- **Answer pending requests by voice in the global assistant**: reads and
  answers questions (including compound and dictated ones), single-use
  permissions, plans, bot help requests, and assistant confirmations across
  this computer, paired computers, and bots. Binds each answer to fresh speech,
  one item, origin, and revision through the same brokers as the card without
  automatic retries, reports how many requested conversations actually started,
  blocks bare numbers and filler words from granting permissions or deciding
  plans and confirmations, and keeps secret and click-only fields on the card.
  Unrelated requests still go through while something waits, and blocked
  speech remains recoverable as a draft.

### Changed

- **Voice recovery, compatibility, and privacy**: stores remote call recovery
  text in `remote_voice_drafts` (leaving existing tables unchanged), adds the
  `chat:voice`, `chat:pending-snapshot`, and `chat:pending-decide` host
  channels, and restricts `assistant:` channels to the local computer. Stops
  pending prompts while a call is focused on a conversation, resumes them when
  returning to the global assistant, and re-reads a live prompt if a move fails.
  Both computers require `0.56.0` for remote calls and remote voice answers;
  older hosts keep showing waiting status without falling back to relayed
  messages. Direct conversation calls still handle pending items on the card,
  bots cannot take calls, and remote conversation creation remains unavailable.
  See [Privacy](PRIVACY.md), [Chat context](docs/chat-context.md),
  [Local data](docs/local-data.md#desktop-voice-recovery), and
  [Security model](docs/security-model.md).

## [0.55.0] - 2026-12-30

### Added

- **Call conversations and deliver live voice instructions**: starts a Realtime
  voice call directly from a local chat (including Maestro), keeping the active
  destination visible, supporting explicit transfers and return to the
  assistant, and releasing the microphone on hangup even during connection
  setup. Routes actionable speech to the selected conversation with the
  original transcript and permitted context/memory while keeping delivery
  receipts separate from results. Supported Codex, Claude Agent SDK, and Gemini
  (Antigravity) turns accept direct text and voice instructions while running,
  preserving queued message order and Maestro dispatch permissions. Unconfirmed
  voice messages stay available for review in `voice_drafts` (and remote relay
  receipts in `assistant_remote_relays`) without storing audio or retrying
  automatically when delivery is uncertain. See [Privacy](PRIVACY.md),
  [Chat context](docs/chat-context.md#call-a-conversation), and
  [Local data](docs/local-data.md#desktop-voice-recovery).

### Changed

- **Interface responsiveness during concurrent agent work**: moves PNG resizing
  and encoding for browser screenshots into two reusable workers with bounded
  memory, cancellation, and idle cleanup (keeping active background browser
  tabs unthrottled). Limits chat UI updates to affected rows, coalesces command
  progress while keeping first and last output, avoids repeated Bash output
  copies, reuses sanitized tool text across repeated chat checkpoints, scales
  memory thresholds with physical RAM, bounds automatic hard-pressure sweeps,
  and exposes local latency measurements in **Settings → Privacy**.
- **Security and dependency maintenance**: updates transitive mobile
  `ua-parser-js` (`0.7.42` and `1.0.42`, `GHSA-xmcr-vgrj-vxj8`), overrides
  `minimatch` to `11.0.31` (`GHSA-p9q2-3w37-w9wr`) and `tar` to `8.2.3`
  (`GHSA-h4px-73qx-fmc4`, `GHSA-q375-c72j-q2hj`), and adds MIT attribution for
  `pngjs` `7.0.0` in [Third-party notices](THIRD_PARTY_NOTICES.md).

## [0.54.0] - 2026-12-29

### Added

- **Codex Video Understanding for MP4 and WebM clips**: with a ChatGPT
  subscription and GPT-6.3 Astra, `read_media` can now inspect MP4 and WebM
  chat attachments and local files up to 20 MiB with synchronized frames and
  audio (up to 30 seconds and 12 frames per call), reusing upload references
  across time-range calls within the turn. Uploads run through an isolated
  ephemeral thread using a private temporary copy removed after upload (keeping
  native apps, plugins, and tool suggestions disabled on conversation and
  subagent threads), enforce normal local read permissions and active-context
  attachment scoping, and fall back to the configured media interpreter or an
  omission notice if the connector is unavailable. See
  [Security model](docs/security-model.md).
- **Shared chat message queues and bot queue management**: moves chat queue
  ownership into the desktop main process (`ChatMessageQueue`) so desktop
  windows and paired phones stay in sync in real time (`queueAdd`, `queueEdit`,
  `queueMove`, `queueRemove` over the mobile bridge, with automatic fallback for
  older hosts/phones). Adds up/down reordering for queued desktop chat messages
  while keeping attachments and structured `@mentions` attached (and showing
  attachment names when there is no text). Adds `QueueStrip` above the mobile
  composer for chats, bots, routine runs, and peer threads, plus `queue-manage`
  support (`PATCH` routes, `editQueued`, and lane-isolated `moveQueued`) to
  edit, reorder, and remove queued bot messages on desktop and mobile. See
  [Chat context](docs/chat-context.md) and [Mobile app](docs/mobile.md).

### Changed

- **Dependency maintenance and mobile CI**: bumps `node-forge` from `1.4.5` to
  `1.5.0` and adds an opt-in `upload-local` option to `.github/workflows/mobile-ios.yml`
  for building and signing TestFlight uploads on a GitHub-hosted Mac when EAS
  cloud build capacity is unavailable.

### Fixed

- **iOS computer-pairing crash fix (`mobile-v0.2.1`)**: fixes a Swift bounds
  trap in `ChunkedDecoder` during direct computer pairing and live updates,
  rejecting overflowing chunk sizes before CRLF accounting.
- **Mobile queue stopping and double-flush fixes**: clears waiting local outbox
  entries when stopping a turn on mobile chats and prevents premature
  second-message flushes before `runtime.streaming: true` arrives.
- **Linux runner orphan cleanup with a PID 2 subreaper**: checks `PF_KTHREAD` in
  `/proc/<pid>/stat` instead of skipping all children of PID 2 so runner jobs
  still clean up orphaned processes in containers where a subreaper such as
  `tini` runs as PID 2.

## [0.53.1] - 2026-12-27

### Fixed

- **Tool image disk caching (24h) and Codex tool-ownership flush**: caches tool
  output images (browser/desktop screenshots, `read_media`, and MCP tool images)
  on disk under `chat-tool-images` instead of holding bytes in RAM, with
  atomic symlink-safe storage (`0o700`/`0o600`), 24-hour TTL without access, a
  256 MiB / 512-file cap, persistence across app restarts, and cleanup on
  startup, hourly, on owning message/conversation deletion, and on local data
  reset. In the Codex subscription runner, flushes terminal `tool-state` updates
  before emitting so fast tool calls persist their SQLite ownership row before
  the preview requests the image. See [Local data](docs/local-data.md).

## [0.53.0] - 2026-12-26

### Added

- **Direct computer-to-phone pairing and push notifications**: lets the
  [Maestrly mobile app](docs/mobile.md) pair directly with a desktop computer
  from **Settings → Computers → Pair a phone…** (no bot server required) using
  one-use 8-character codes or QR links (`maestrly://pair-computer?...`, 10 min
  TTL). Uses TLS certificate-fingerprint pinning via the local
  `maestrly-pinned-transport` Expo native module (`Network.framework` on iOS,
  `OkHttp` on Android) with automatic failover across Tailscale, LAN, and
  optional trusted `https://` addresses. Isolates phone tokens to the versioned
  mobile API, push, and attention routes (`GET /v1/attention`,
  `POST /v1/attention/seen`, `GET /v1/events?attention=2`), stores Expo push
  tokens strictly in the OS keyring, and sends fixed localized push phrases (EN
  / pt-BR) without message content while keeping existing bot servers and
  computer-to-computer peers compatible. See
  [Connect computers](docs/connect-computers.md#pair-a-phone) and
  [Mobile app](docs/mobile.md).

## [0.52.0] - 2026-12-24

### Added

- **Sidebar multi-select and bulk conversation deletion**: adds selection mode
  to both `Workspaces` and `Chats` (local and connected remote hosts) from the
  sidebar header button, view menu, conversation menu (**Select**), or
  `Cmd/Ctrl + click`. Supports single toggle, visual-order `Shift + click`
  ranges, tri-state checkboxes on workspace and Maestro/worktree group headers,
  a compact bottom action bar with filter-aware counts, **All / Shown / Clear**,
  **Delete**, and keyboard shortcuts (`Escape`, `Cmd/Ctrl + A`,
  `Delete`/`Backspace`). `BulkDeleteConversationsDialog` lists selected
  conversations and running-agent warnings, stops and removes dispatched workers
  before their Maestro root sequentially, and keeps only failed items selected
  on partial failure.
- **Bot avatars and environments in `@` mentions**: displays custom bot avatars
  and environment badges inside the `@` mention menu, allows filtering by
  environment name, caches resolved avatar URLs synchronously to prevent
  initial flashes, and disambiguates duplicate bot names across environments
  in inserted mention chips, tooltips, and the enable-conversation confirmation
  dialog.

### Changed

- **Dependency and security maintenance**: resolves all open Dependabot
  security advisories and clears all 50 exceptions in
  `config/npm-audit-allowlist.json` (`tar` via `node-gyp@^13.2.0` and
  `app-builder-lib` `tar@^8.2.0`, `css-select@^7.0.0` under
  `react-native-svg`, and Local ML runtime `2.17.2-4` with `protobufjs@7.6.6`
  and `semver@7.8.6`). Includes routine dependency updates across the
  workspaces and GitHub Actions (`actions/setup-node` `7.2.0`).

### Fixed

- **Removed tool loop guard blocking repeated tool calls**: removes
  `ToolLoopGuard` and its extra post-call DOM progress evaluation from desktop
  and bot turns so repeated valid tool calls and transient UI errors no longer
  trigger turn-wide refusals or block wrap-up tools like `routine_report`.
  Keeps BYOK safeguards (`MAX_INVALID_TOOL_STEPS`, `repetition-watch`, history
  repair, and `MAX_STEPS`) and read compatibility for historical
  `tool-loop-stopped` messages. See [Harness profiles](docs/harness-profiles.md)
  and [Chat context](docs/chat-context.md).
- **Codex app-server auth refresh, thread lifecycle, and idle recycling**:
  decouples cache bypass from proactive OAuth token refreshes
  (`refreshToken: false` on turn admission, `account/updated`, IPC, and model
  listing), stops caching transient error statuses, disables native
  `apps`/`plugins`/`tool_suggest` integrations process-wide and on summarizer
  threads, runs one-shot helper threads with `ephemeral: false` so
  `thread/delete` unloads them immediately (draining legacy and
  transaction-retired tombstones), and recycles idle clients after RPC timeouts
  or long uptime/thread counts (6 hours / 64 threads).
- **Promoted Maestro and plan-handoff conversation dispatch**: allows Maestro
  orchestrators to dispatch workers even when they carry prior dispatch
  history, permits user-initiated `kind = 'plan'` handoffs to dispatch when
  confirmation is off, and renders sidebar swarm phase badges for promoted
  Maestro conversations.

## [0.51.2] - 2026-12-22

### Fixed

- **Claude Agent SDK `0.3.354`, Claude Code `2.1.354`, and Opus 5.6
  hardening**: updates `@anthropic-ai/claude-agent-sdk` to `0.3.354` and the
  pinned Claude Code CLI to `2.1.354` (with updated `THIRD_PARTY_NOTICES.md` and
  Linux `arm64`/`x64` hashes), moves bundled Claude defaults and harness
  profiles to `claude-opus-5-6` and `claude-sonnet-5-6`, strips inherited
  `supportsFastMode` when a model is newer than an older CLI's native default
  (preventing HTTP 400 `speed: "fast"` errors), and catches synthetic
  `Prompt is too long` envelopes before emitting assistant text so portable
  in-turn compaction can run and `model: "<synthetic>"` is ignored in model
  tracking. Also updates the dependency audit allowlist by dropping the stale
  `glob` (`GHSA-c6wh-w8c3-cv3g`) entry and recording the build-time-only `plist`
  `3.1.0` (`GHSA-rwwr-mcmf-whxp`) exception.

## [0.51.1] - 2026-12-21

### Fixed

- **Isolated Maestro Agent Pools per built-in strategy**: **Balanced**, **Best
  quality**, **Fast**, and **Economy** now load and save independent Agent Pools
  in Settings, conversation controls, and delegation (`otherPools` inside
  `chat.maestro.v1`). Existing installations start with independent copies of
  their previous pool while keeping the global orchestrator shared, custom
  profiles unchanged, and conversation overrides as snapshots. Switching
  strategies with unsaved edits prompts for confirmation, and the configurator
  keeps untouched destination resources. See
  [Chat context](docs/chat-context.md) and [Local data](docs/local-data.md).

## [0.51.0] - 2026-12-20

### Added

- **Bot Fleet environment skill protection and promotion**: shared environment
  skill folders (`~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`) are
  now guarded in `write`/`edit`, kept read-only while the environment runs, and
  filtered through an owner-authorized allowlist so bots cannot leak new skills
  globally to sibling bots. In **Bot → Settings → Skills**, **Promote to
  environment** (`bot-own-skill-promote`) copies an active bot-owned skill
  (including `scripts/`, `templates/`, `references/`, and `assets/`) into the
  environment's shared skills with script warnings and overwrite confirmation,
  then archives the bot's copy with its history. See
  [Bot fleet](docs/bot-fleet.md) and [Security model](docs/security-model.md).

### Fixed

- **Mobile composer buttons above keyboard on long drafts**: caps multiline
  composer height based on live keyboard overlap, drops the redundant bottom
  safe-area inset while the keyboard is open, and pins the action bar so Send
  stays visible on short viewports and lanes. Adds a hide-keyboard button while
  focused, dismisses the keyboard when tapping empty conversations, and enables
  interactive keyboard dismissal on new chats.

## [0.50.0] - 2026-12-18

### Added

- **Orchestra for chats that delegate work**: a chat that starts conversations
  in other workspaces now shows them as one group. An `Orchestra` drawer tab
  and header button list every conversation it started, directly or through
  another one, across workspaces, by state (waiting for you, in progress, done)
  with workspace, model and Agent Pool resource; each one opens in place with
  its task, latest answer and code changes. `Close group…` archives or deletes
  the whole group with a choice per conversation, refuses to delete worktrees
  with uncommitted changes unless you explicitly discard them, and keeps
  branches with unpublished commits. The Chats sidebar lists chats with live
  agents under `In progress` with an agent count and a combined status, and a
  new chat opens on starter prompts.
- **Agent Pool routing in Standard chats**: a chat can pick an Agent Pool
  resource (model, effort, mode and role instructions) for each conversation it
  starts in any workspace, without Maestro's branches and merges. On by default
  in standalone chats and off in project conversations. The `Delegation` chip
  lets you choose a built-in or saved Maestro profile for each chat. Its pool
  and strategy guide delegation while the chat keeps its own model.

## [0.49.0] - 2026-12-17

### Added

- **Maestro return queue and batch result delivery**: adds `Queue` and
  `History` views in the Maestro activity popover to pause or resume root
  delivery queues, inspect pending and historical deliveries, cancel or retry
  individual or selected items, dismiss pending deliveries for already-merged
  tasks, and batch queued worker results into a single orchestrator wake-up
  turn.
- **Orchestrator review for Maestro worker plans**: lets Maestro tasks start
  workers in Plan mode and route `review_plan` submissions to the orchestrator
  (`maestro_plan_read`, `maestro_plan_decide`, `maestro_plan_revise`) before
  moving approved workers to their target implementation mode (`Agent` or
  `Design`), with plan-review badges and status views in the UI.
- **Cross-mode session persistence, harness alignment, and manual Google AI
  sign-in**: preserves native provider sessions and conversation history across
  mode switches (`Ask`, `Plan`, `Agent`, `Design`, `Maestro`) and permission
  changes while re-enforcing turn-scoped tool policies; adds new behavioral
  harness profiles (`gpt-6.3-astra`, `claude-opus-5-5`, `claude-sonnet-5-5`,
  `claude-fable-5-2`, `gemini-4-carbon`) and lazy optional app-tool schema
  discovery (`get_tool_schemas` / `call_tool`); and adds manual Google OAuth
  authorization code and callback URL sign-in for Antigravity CLI (`1.5.32+`
  and local onboarding fallbacks). See
  [Google AI subscription (Antigravity)](docs/antigravity.md),
  [Cursor subscription](docs/cursor.md), and
  [Harness profiles](docs/harness-profiles.md).

### Changed

- **Chat file and folder references** now send only the path and any line
  range across all providers. This prevents binary files from filling the
  prompt with unreadable text. Use the attachment button to include file
  contents. See [File and folder references](docs/chat-context.md#file-and-folder-references).

### Fixed

- **Antigravity media handoff and missing-reply handling**: extends the
  mid-turn media handoff wait window and reports an explicit error when an
  Antigravity turn completes without a reply.
- **Interactive UI and nested-scroll loop guard thresholds**: tracks
  `browser_press_key` progress (tab URL, document scroll coordinates and
  dimensions, and scrolled nested containers) alongside `browser_evaluate`, and
  raises the stop threshold for successful interactive browser and desktop UI
  actions to 30 identical no-progress repeats while keeping standard failure
  limits.
- **Dependency security maintenance**: overrides `semver` to `7.8.6` in the
  workspace dependency tree and adds a time-bounded audit allowlist entry
  (`GHSA-rfgr-cjwv-66j6`) for the unreachable `semver` dependency inside the
  pinned Local ML runtime.

## [0.48.2] - 2026-12-12

### Fixed

- **Browser evaluation loop guard progress detection**: tracks tab URL and
  document scroll coordinates after `browser_evaluate` calls so scrolling or
  navigating between identical return values resets the repeat counter instead
  of triggering a false loop refusal. See
  [Harness profiles](docs/harness-profiles.md).

## [0.48.1] - 2026-12-12

### Fixed

- **Chat composer focus and caret stability**: preserves editor focus, caret
  position, active IME composition, and mention autocomplete state when agent or
  peer catalogs refresh or when the composer is temporarily locked.
- **Saved Codex context limit display**: includes saved manual context limits
  in effective model metadata so the chat context meter reflects configured
  Codex context windows.
- **Maestro settings editing and picker layout**: keeps agent detail fields
  mounted while editing resource IDs, validates required agent fields with
  inline error messages, clarifies shared global pool behavior for built-in
  strategies, and constrains model and reasoning picker height to the available
  viewport space.

## [0.48.0] - 2026-12-12

### Added

- **Native audio and video vision in chat and bots**: adds end-to-end audio
  (`wav`, `mp3`, `m4a`/`mp4`, `ogg`, `webm`, `flac`) and video (`mp4`, `mov`,
  `webm`, `mkv`, `avi`) attachment support in desktop chat, `@file` mentions,
  and Bot Fleet (`media-attachments`), along with the read-only `read_media`
  tool for agents, subagents, and bots. Antigravity ACP (`1.5.27+`, with the
  reference CLI updated to `1.5.29`) delivers audio, video, and PDF natively;
  Codex delivers native audio on audio-capable models; and unsupported runtimes
  or formats fall back automatically to the multimodal interpreter. Enforces
  per-file and per-message media budgets with sidecar-only persistence so
  existing conversations remain backward-compatible. See
  [Google AI subscription (Antigravity)](docs/antigravity.md).

### Fixed

- **Managed Codex runtime updates during staggered npm releases**: falls back
  to the platform dist-tag when `@openai/codex@latest` is published ahead of
  platform-specific packages, keeps an already verified update candidate when a
  refresh check fails, and matches native sub-agent tool names by identifier
  boundaries so Codex `0.177.x` (`send_message_to_user_async`) passes
  compatibility validation.
- **Plugin Git repository error classification**: requires HTTP status context
  when detecting `401` and `403` errors in Git output so missing repositories,
  refs, or local paths containing `401` or `403` are classified as not found
  rather than authentication required.

## [0.47.1] - 2026-12-11

### Fixed

- **Direct tool image delivery in Antigravity vision turns**: delivers images
  returned by tools (`browser_screenshot`, `computer_screenshot`,
  `preview_interface`, `whiteboard_snapshot`, and external MCP tools) directly
  to vision-capable Google AI / Antigravity turns and subagents instead of
  routing every tool image through the Image Interpreter or omitting it. Images
  up to 10 KiB travel inline in the MCP tool result, while larger images are
  queued in order into the active turn via a concurrent ACP `session/prompt`
  before the tool call returns, falling back to the Image Interpreter only when
  mid-turn delivery fails or images are disabled. See
  [Google AI subscription (Antigravity)](docs/antigravity.md).

## [0.47.0] - 2026-12-10

### Added

- **Artifact nested folders and colored tags**: adds server-backed nested
  folders (up to 10 levels deep) and an 8-color tag catalog to organize pages
  and whiteboards across paired desktops, remote workspaces environments, and
  enabled bots. The Artifacts Center adds Drive-style breadcrumb navigation,
  subfolder cards, drag-and-drop and batch moves, tag filtering, and tag
  management; agents gain `artifact_organize`, `artifact_folder_manage`, and
  `artifact_tag_manage` plus folder/tag support on `artifact_create`,
  `artifact_list`, `artifact_get`, and `whiteboard_create`. Deleting a folder
  moves all contained artifacts safely up to its parent folder or root rather
  than deleting them. The artifact-host store moves to schema 6 (rolling back
  to an older bot server requires restoring a database backup). See
  [Artifacts](docs/artifacts.md).

## [0.46.0] - 2026-12-10

### Added

- **Expanded routine schedule granularity**: local and remote bot routines now
  support six schedule modes across the desktop editor, chat proposals, agent
  tools, and mobile status views: multi-time `weekly` schedules (up to 24 times
  per day), weekday- and time-window-constrained `interval` schedules
  (including overnight windows), one-time `once` reminders (automatically marked
  completed and disabled after firing or expiry), `every_days` cadences (`1–365`
  days), `monthly` schedules (month days, last day `-1`, or nth weekday with
  optional month filters for quarterly/annual cadences), and 5-field `cron`
  expressions (with a 15-minute minimum spacing guard). Existing v1 schedules
  and older bot servers without `routine-schedules-v2` remain fully compatible.
  See [Routines](docs/routines.md).

## [0.45.0] - 2026-12-10

### Added

- **Artifact multi-select deletion**: adds multi-selection and batch deletion
  to the Artifacts Center via card checkboxes, a toolbar **Select** toggle,
  `Cmd/Ctrl+click` toggle, `Shift+click` range selection, keyboard shortcuts
  (`Cmd/Ctrl+A`, `Delete`/`Backspace`, `Escape`), and a floating bottom action
  bar showing selected count, storage size, **Select all / Select shown**, and
  **Delete** (with shared-artifact warnings and retry selection for partial
  failures).

### Fixed

- **Artifacts Center scroll position on deletion**: preserves the grid scroll
  position when deleting artifacts while scrolled down and moves focus cleanly
  to the closest surviving neighbor card without scrolling back to the top.

## [0.44.3] - 2026-12-08

### Fixed

- **Antigravity CLI 1.5.26+ MCP tool compatibility**: marks Maestrly's
  loopback host MCP server with `_meta.antigravity.forceAllToolsEager` so
  Antigravity CLI `1.5.26+` keeps declaring Maestrly tools eagerly across new
  and resumed sessions and subagents instead of defaulting to lazy
  `call_mcp_tool` routing. Permission checks and tool-name resolution also
  handle `call_mcp_tool` calls targeting `maestrly` and optional `default_api:`
  prefixes while rejecting mismatched MCP servers and spoofed titles. See
  [Antigravity](docs/antigravity.md).
- **Security dependency updates**: updates `dompurify` (`3.4.17` → `3.5.1`)
  and adds reviewed temporary allowlist exceptions for build-time-only `glob`
  and `tar` dependencies that do not ship in the packaged application.

## [0.44.2] - 2026-12-02

### Fixed

- **Antigravity managed runtime self-update prevention**: passes
  `AGY_CLI_DISABLE_AUTO_UPDATE=true` (instead of `1`, which Antigravity CLI
  `1.5.20` and `1.5.21` ignored during `/usage` probes) to every Antigravity
  process and compatibility check so the CLI no longer overwrites its managed
  installation outside Maestrly. **Repair** on desktop and **Install** under a
  bot environment's runtimes now close idle Antigravity processes first (or
  report the runtime as in use while a request or sign-in is active), and
  damaged installations with `antigravity.<timestamp>.old` leftovers report that
  the CLI updated itself outside Maestrly. Already-affected installations still
  need one **Repair** on desktop (or **Install** in a bot environment) after
  updating. See [Antigravity](docs/antigravity.md).
- **Security dependency updates**: updates `ws` (`8.22.2` → `8.23.1`),
  `node-forge` (`1.4.3` → `1.4.4`), `cross-spawn` (`7.0.6` → `7.1.2`), and
  `terser` (`5.51.2` → `5.51.4`), raises the `glob` (`14.0.7`) and `minimatch`
  (`11.0.10`) overrides, and pins build-time `tar` to `7.5.21` to clear
  published security advisories.

## [0.44.1] - 2026-11-30

### Fixed

- **Antigravity CLI 1.5.20 full tool availability**: limits declared MCP
  tool schemas to a 45 KB budget (keeping core, skill, delegation, memory,
  history, and plan tools declared) and routes remaining tools through
  `get_tool_schemas` and `call_tool` so Antigravity's 20,000-token toolbox
  limit no longer drops large tools such as `start_conversations`,
  `memory_upsert`, `create_workspace`, and `todo_write`. Declared schemas also
  drop regex patterns rejected by Go's RE2 engine (such as lookaheads in
  `create_workspace`) while preserving full host-side validation. Existing
  Google AI sessions start fresh once because of the updated tool signature.
  See [Antigravity](docs/antigravity.md).

## [0.44.0] - 2026-11-30

### Changed

- **Google AI subscription migrated to Antigravity CLI `1.5.20` (breaking)**:
  replaces the legacy Python Antigravity ACP server with Google's official
  native Go Antigravity CLI (`antigravity acp --process-per-session`). Downloads
  verify SHA-512 digests from Google's official auto-updater manifests, account
  quotas are read directly via `/usage`, turns report real token usage, context
  occupancy, and `xhigh` reasoning effort, and finished sessions tear down
  workers with `session/close`. Legacy `.gemini/antigravity-acp/acp_token.json`
  tokens are not migrated, so existing Google AI users must sign in again after
  updating. See [Antigravity](docs/antigravity.md).

### Fixed

- **Maestro swarm activity pill alignment**: aligns the Maestro swarm activity
  badge and popover with the right edge of the centered `max-w-3xl` prompt
  composer rather than pinning them to the right edge of the full chat
  viewport.

## [0.43.2] - 2026-11-29

### Fixed

- **Antigravity session continuity across memory updates**: Antigravity
  conversations no longer open a new session and reseed or compact history
  when the durable memory section changes (on personal-chat turns or after
  compaction in project chats). Resumed sessions receive updated memory
  in-place, session selection logs `antigravity-session-resolution` with any
  mismatch reason, and existing bindings continue resuming without reseeding.
- **Answered questions in standalone chats mounted mid-turn**: standalone chats
  mounted while an assistant response is already in flight now seed the live
  event buffer from visible history so `ask_question` completion and streaming
  updates apply immediately instead of leaving the prompt open until reload.

## [0.43.1] - 2026-11-24

### Fixed

- **Artifact Screens canvas thumbnails**: the **Screens** (`S`) canvas in the
  artifact viewer now renders every screen into an in-memory thumbnail instead
  of leaving screens beyond the 6-frame live pool spinning, keeps live iframes
  only for focused or zoomed-in screens, opens showing all screens rather than
  zooming to the last opened one, selects on single click and opens on double
  click or `Enter`, and distinguishes waiting, loading, and undrawable
  screens. External CDN fonts and stylesheets are omitted from thumbnails due
  to CSP restrictions, and thumbnails are redrawn when reopening an artifact.

## [0.43.0] - 2026-11-24

### Added

- **Mobile notifications center and app badge**: adds the notifications center
  across all paired servers with a header bell count, app-icon badge,
  swipe-to-dismiss with undo, and synced read/cleared state between desktop
  and mobile. The bot-gateway store moves to schema 26 (rolling back to an
  older gateway requires restoring a database backup).
- **Dispatched conversation folders on mobile**: groups conversations started
  by another conversation under their root origin folder with a plum dispatch
  mark and an **Open origin** action, matching desktop.
- **Working mode selection for `start_conversations`**: `start_conversations`
  now accepts an optional `mode` (`agent`, `design`, `plan`, or `ask`) in
  `defaults` and per task so agents can dispatch Design, Plan, or Ask
  conversations directly.
- **Opt-out of confirmation when starting conversations**: adds **Settings →
  Execution → Require your approval to start new conversations** (on by
  default). Turning it off lets `start_conversations` run without confirmation
  prompts and allows conversation-creation tools during host-driven turns
  (approved plan implementation, host continuations, and returning conversation
  results), while still blocking agent-created cascades and bot, runner, or
  routine turns.

### Changed

- **Maestro conversation swarm**: Maestro now orchestrates a swarm of real
  worker conversations, each in its own worktree branched from the
  orchestrator's feature branch, instead of running isolated subagent workers.
  Adds `swarm_update`, local `git merge --no-ff` merging with conflict
  feedback, **Implement with Maestro** worktree creation preserving uncommitted
  changes, `maestro_swarm_tasks` persistence with a unified activity pill and
  sidebar phase badges, Agent Pool v2 (`mode` replaces `capability` and drops
  imported `agentName` bindings, migrating v1 configs automatically on read),
  and plugin hook execution in Maestro conversations. Also removes the
  agent-to-agent hop limit across conversations and retires the legacy
  `delegate` engine (the legacy `chat_maestro_runs` tables remain unused in
  the schema so existing profiles open cleanly, while older versions will not
  read new swarm state). See [Local data](docs/local-data.md#maestro-swarm-state)
  and [Plugins](docs/plugins.md).

## [0.42.0] - 2026-11-22

### Added

- **Dispatched conversation folders in sidebar**: conversations started from
  another conversation via `start_conversations` or a plan handoff are now
  grouped with their root origin conversation in a single-level collapsible
  folder in the desktop sidebar, marked with a dispatch badge and an **Open
  origin** menu action.

### Changed

- **Antigravity history retention on provider switch**: when moving a long
  conversation to an Antigravity model exceeds its 192 KB prompt limit,
  Maestrly now shrinks older tool outputs to one-line stubs first (keeping full
  outputs stored for other models) and, if needed, asks the previous provider's
  model to summarize earlier turns while telling Antigravity the full history
  remains accessible via `history_search` and `history_read`. See
  [Antigravity](docs/antigravity.md).

### Fixed

- **Claude Agent SDK `0.3.330` and OAuth sign-in URL parsing**: updated the
  bundled Claude Agent SDK so `claude-haiku-5-5` is recognized natively with
  effort levels (`low` through `max`), and updated interactive `claude auth
  login --claudeai` URL detection for multi-line output in desktop and bot
  sign-ins.
- **Bot Files drawer clipping**: allowed bot conversations to shrink alongside
  the **Files** drawer so wide conversation content no longer pushes the
  drawer past the right edge.
- **Mobile runner job results**: hid internal continuation messages for runner
  job completions from mobile bot conversation transcripts, matching desktop.
- **Mobile side menu swipe gesture**: restricted opening the drawer to drags
  starting from the left edge so scrolling tables, code blocks, or interface
  cards horizontally no longer opens the side menu.

## [0.41.1] - 2026-11-22

### Fixed

- **Runner job results on busy bot conversations**: runner job completions
  that finish while a bot conversation is active or has queued messages now wait
  until the conversation is free and arrive grouped together (up to four jobs
  per message); jobs already observed via `runner_status` or `runner_logs`, or
  cancelled by the conversation, no longer send duplicate completion messages.
  See [Bot fleet](docs/bot-fleet.md).
- **Bot browser tab cap and idle cleanup**: a bot conversation's Chromium
  browser now keeps at most 8 tabs (closing the least recently used when
  opening another) and closes tabs left unused for 30 minutes while preserving
  the active tab.
- **Bot transcript sync on stream reconnect**: bot transcripts and routine run
  views now refresh when the event stream reconnects and preserve live items
  that arrive while a transcript page is loading.

## [0.41.0] - 2026-11-21

### Added

- **Design mode v2 with workspace design systems**: Design mode now reads or
  extracts a shared `design/` system (`DESIGN.md`, `tokens.css`,
  `components.html`, `design.json`), builds self-contained prototypes with
  `maestrly-design.json`, URL-addressable screens, `data-ds` component markers,
  and `HANDOFF.md`, verifies within a fixed screenshot budget, and syncs viewer
  token edits before updating published artifacts. See
  [Design mode](docs/design-mode.md).
- **Artifact design review tools**: page artifacts declaring
  `maestrly-design.json` unlock **Screens** (`S`), **Inspect** (`I` — also
  available on plain HTML artifacts for computed styles), and **Tokens** (`T`)
  with live theme switching in the viewer. Owners can save token edits as a new
  artifact version, and reviewers can submit structured token suggestions to
  preview live and apply in one click. The artifact host database moves to
  schema 5 for token suggestions (moving an artifact with suggestions to an
  older gateway fails pre-delete verification). See
  [Artifacts](docs/artifacts.md#design-tools).
- **Per-mode usage tracking**: the local usage ledger now records the active
  chat mode (`agent`, `design`, `plan`, `ask`, or `maestro`) for new turns,
  compactions, and helper runs; pre-existing entries remain unattributed. See
  [Local data](docs/local-data.md#usage-ledger).

### Fixed

- **Auto-compaction reliability on Antigravity and Claude**: classified
  Antigravity gRPC and ACP transient vs. terminal errors, disabled implicit
  thinking in the Claude isolated summarizer when effort is off or unset,
  calibrated summary character budgets, and added a 5-minute cooldown
  auto-recovery after transient or oversized failures.
- **CPU spin-loop in `wait_conversation`**: avoided microtask busy-waiting
  during the queued-message settle window so the desktop event loop and
  WebSockets stay responsive.

## [0.40.0] - 2026-11-20

### Added

- **Scheduled chat routines on workspaces servers**: routines can now run on
  a bot server's workspaces environment so schedules continue running when this
  computer is off, and the gateway keeps environments with active routines from
  idle-stopping. Desktop aggregates routines across capable hosts with a
  **Runs on** selector in proposal cards and the routine editor, host badges,
  push alerts for the routine's own run turns according to its notification
  setting, and weekly schedules proposed on a server defaulting to the
  connecting computer's time zone.

### Fixed

- **Routines refresh and alert accuracy**: resolved a refresh loop in the
  routines view, duplicate approval alerts, and false new-routine indicators
  when connecting to a host.

## [0.39.0] - 2026-11-18

### Added

- **Local scheduled routines on desktop**: ask an agent in a local chat to
  schedule a task (review and confirm via a proposal card), choose **Schedule as
  routine…** from the composer `+` menu, or create one in **Routines** (up to
  50 routines per profile). Supports fixed-time and interval schedules (15 min
  to 24 h), missed-run handling (**Run when back** up to 2 hours late or
  **Skip**), isolated run conversations with a shared routine folder and
  cross-run reports, configurable retention with **Always keep**, per-routine
  tool approvals, model snapshots, notifications, and **This computer**
  background/startup/wake settings. See [Routines](docs/routines.md).
- **Artifacts activity indicator and filter**: the Artifacts center highlights
  artifacts with new unseen activity and adds a **With activity** filter.
- **Option to hide earlier versions on shared artifacts**: shared artifact links
  now show only the current version to viewers by default; owners can turn on
  **Show earlier versions** in the Share dialog to let viewers browse earlier
  versions and their comments. The artifact host database moves to schema 4 for
  this setting.

### Changed

- **Server-wide artifact collaboration for agents**: agents in desktop
  conversations, workspaces environments, and bots with **Publish artifacts**
  enabled can now list, read, update, reply to, and resolve comments on any
  artifact or whiteboard on the server, while deleting and sharing remain
  owner-only. See [Artifacts](docs/artifacts.md) and [Bot fleet](docs/bot-fleet.md).

### Fixed

- **Antigravity Google API rejection errors**: when Google's API rejects a model
  call (for example `400 INVALID_ARGUMENT`) and Antigravity sends only that
  message as the final text, Maestrly now ends the turn with an error naming the
  status instead of displaying it as an answer, and starts a fresh session on
  the next message. See [Antigravity](docs/antigravity.md).
- **Background compaction oversized summaries**: when background context
  compaction produces a summary larger than the budget, it shortens that
  summary instead of repeating the compaction stage.

## [0.38.0] - 2026-11-17

### Added

- **Bot pictures**: give any bot a picture in **Bot settings → Identity**. The
  app crops the middle square and scales it to 256 px (PNG, JPEG, or WebP up to
  256 KB), replacing the bot's initial across the desktop and mobile apps (the
  `@` mention chip in the message editor still shows the initial). Requires a
  bot server on this version; older servers keep showing initials and ask you
  to update the server.
- **Reorder bots and environments**: drag bots within their environment and
  environments among each other in the sidebar (or press `Alt+Up` / `Alt+Down`),
  when the sidebar is not filtered. Dragging a bot onto another environment
  still opens the move dialog. Order is saved on the bot server and synced
  across devices; older servers keep listing by name. The bot gateway database
  moves to schema 25 for pictures and order. Older gateways cannot open it, so
  back up the gateway volume before updating the server. See
  [Bot fleet](docs/bot-fleet.md).

### Fixed

- **Antigravity memory exhaustion in long-running sessions**: Antigravity's
  server cannot close sessions individually and holds a `localharness` helper
  process per opened session until the server exits. Once a server has opened
  24 sessions (conversations, subagents, summary stages, web searches, and
  images all count), new requests now start a fresh server and the old one
  exits once its remaining active requests finish, resuming conversations on the
  new server. When a server drops a harness (`WS close code 1011`), Maestrly
  now treats it as an error instead of the turn's answer, retries summary stages
  and idle subagents once in a fresh session, and ends conversation turns with
  a readable error so the next message starts a fresh session. See
  [Antigravity](docs/antigravity.md).

## [0.37.1] - 2026-11-15

### Changed

- Update Electron to 45.3.2 and refresh app dependencies.

### Fixed

- **Bot environment Downloads folder**: bot and server environments now point
  Downloads to `~/Downloads` at startup and create it when missing, instead of
  falling back to the home folder (`~`). Previously, files downloaded by headless
  instances or bot browsers landed loose in the home folder, and **Resources →
  Disk** counted the whole home folder as **Downloads**. Environments pick this
  up after restarting on an image with this version; files already saved in the
  home folder stay where they are. See [Bot fleet](docs/bot-fleet.md).
- **Remote browser stream after resize**: remote host and bot browser streams
  now drop stale JPEG frames from before a viewport resize whose aspect ratio
  does not match the new surface dimensions and request a fresh repaint (falling
  back to showing the frame after three consecutive mismatches), preventing
  briefly stretched frames and offset clicks.
- **New conversation branch selection**: picking an existing branch in the new
  conversation dialog no longer resets back to the current branch when
  repositories or branches refresh.
- **Backup setup progress**: the backup setup dialog now shows a spinner and a
  "Creating the backup…" status while creating the backup at the destination and
  keeps the button disabled so the screen does not appear frozen or run twice.

## [0.37.0] - 2026-11-14

### Added

- **Web search with a Google AI subscription**: Settings → Tools → Web search
  can search Google through a signed-in Google AI account (Antigravity), with
  no API key. Each search runs in a throwaway session that may only call
  Google's own search tool, once. It returns Google's grounded answer with its
  sources linked to the pages themselves rather than Google's redirect links.
  Searches count against the subscription's usage limits. Automatic mode tries
  it after the ChatGPT subscription and before DuckDuckGo.
- **Voice screen for the assistant**: when you talk to the assistant, its window
  shows the voice instead of the chat. Five lines move with the sound (amber for
  you, light for the assistant), the caption shows what you said or the sentence
  being read, word by word, and up to three short lines say what the assistant
  is doing for you. Confirmations appear as a card you answer with a tap or by
  voice. **Conversation** (or `C`) opens the same chat while the voice goes on
  in a bar; `Space` uses the microphone and `Esc` stops the answer, then the
  voice. A Realtime call warns 15 seconds before it closes for silence, and when
  it ends the screen shows its length, what was done and why it stopped, with
  **Call again**. See [Voice](docs/chat-context.md#voice).

### Changed

- **Leaner Maestro orchestrator prompt**: the orchestrator no longer receives
  the skill catalog (its workers still load skills), the browser and screen
  inspection tools (left to workers), or guidance about editing files and
  running checks itself, and the Antigravity and Cursor runtimes no longer send
  the Maestro contract twice. This removes roughly 6–7k tokens from every new
  orchestrator session.
- **Open by voice** now recognizes the wake phrase reliably: it uses the
  whisper.cpp small model (~190 MB, replacing the ~57 MB base model, which
  heard "Oi Maestro" as other words most of the time), tells it the phrase to
  expect, ignores sentences that only sound close to it ("Oi mestre", "o maestro
  regeu…"), and accepts a short pause inside the phrase. On synthesized pt-BR
  voices it went from 7 to 66 detections out of 81, with no false trigger out of
  108 other sentences. It keeps about 600 MB of memory in use while on. If you
  downloaded the base model in 0.36.0, the setting offers the new download.

### Fixed

- **Google Antigravity context meter**: the meter no longer shows about twice
  the real occupancy. The number the Antigravity server reports can fold two
  model calls together, so Maestrly now shows its own estimate (marked `~`) and
  no longer uses that number to decide automatic compaction.
- **Cursor instructions sent once**: new Cursor agents no longer receive the
  memory guidance twice, nor the project instructions, skills, and subagents
  twice with GPT models. Standalone Cursor chats now get the general-assistant
  prompt and personal memory instead of the project-coding prompt.
- **Claude worker resumption**: a Claude worker whose native session no longer
  exists starts over instead of failing the delegation, and a resumption that
  still fails shows as **failed** instead of looking finished.

## [0.36.0] - 2026-11-13

### Added

- **Open by voice** for the Maestrly assistant (opt-in, off by default in
  **Settings → Assistant → Voice**): say **Oi Maestro** (Portuguese), **Hey
  Maestro** (English), or a phrase you choose (2–40 characters, with at least
  one letter or number) to open the assistant already listening. Wake-phrase
  detection runs entirely on your computer using Silero VAD and a local
  whisper.cpp base model (`wake-model`, ~57 MB, downloaded only on confirmation
  along with the local ML runtime when missing); audio leaves the computer only
  after the phrase opens the assistant. While enabled, the operating system's
  microphone indicator remains on, and listening pauses automatically during
  voice sessions and Realtime calls, while the computer sleeps, and while the
  screen is locked on macOS and Windows. See
  [Open by voice](docs/chat-context.md#open-by-voice).

### Changed

- **Full-duplex Realtime voice calls** in the Maestrly assistant: the microphone
  now stays open during the call (with echo cancellation, noise suppression,
  and auto gain) so mid-sentence pauses are not cut off and you can interrupt
  the assistant by talking over it (`semantic_vad`). Tapping the microphone
  button mutes or unmutes it (or interrupts the voice while speaking), and the
  hang-up button or `Esc` ends the call. The two-minute idle timeout is
  unchanged, and silence is not billed.

## [0.35.0] - 2026-11-13

### Added

- Live whiteboards, collaborative Excalidraw canvases that you, the people you
  share an artifact with, and an agent can edit at the same time
  (`whiteboard_create`, `whiteboard_read`, `whiteboard_edit`, and
  `whiteboard_snapshot`). Only you can edit a whiteboard at first; **Share →
  People with access can edit** lets shared viewers draw on it too, and turning
  it off returns their canvases to read-only on their next change. If an agent
  edits something a person changed after it last read the board, the person's
  change stays and the agent is told about the conflict. Comments apply to the
  whole board, images are not synced, Mermaid diagrams cannot be converted into
  a whiteboard, and each board holds up to 10,000 elements and 16 MiB (counted
  toward server storage). Whiteboards require a bot server on this version (the
  gateway image bundles the offline Excalidraw viewer, about 18 MB, and the
  artifact database moves to schema 3; back up the gateway volume before
  updating if you might downgrade, and a server without whiteboards refuses a
  whiteboard move). See [Whiteboards](docs/artifacts.md#whiteboards).
- The Maestro **Configuration assistant** can now check your recent usage and
  subscription quotas (`read_usage_summary`), and research models online
  (`web_search` when Web search is enabled in Settings, plus `webfetch`) when
  recommending Pool models or strategies. The usage summary reports per-provider
  and per-model tokens, turns, and estimated cost over a recent window (default
  30 days, matching **Settings → Usage**, with subscription costs shown as
  API-price equivalents) along with remaining five-hour and weekly quotas for
  connected Claude, Codex, and Google AI subscriptions and which account each
  "Active account" entry uses. Web pages remain untrusted data, and the live
  catalog stays the only source of runnable providers, models, effort levels,
  and Fast mode.

### Fixed

- Models without configurable reasoning levels can now be selected and saved in
  Maestro subagent execution profiles (defaulting to `off`, matching background
  task, fallback, and Maestro selectors) and `.md` agent frontmatter (`effort:
  off`).
- Stopping a turn in an Antigravity conversation now keeps the session bound
  when the runtime acknowledges the cancellation within 5 seconds, so the next
  turn resumes it instead of replaying the conversation history and triggering
  premature compaction. Without an acknowledgement in that grace period, the
  next turn starts a new session as before.
- Updated `@cursor/sdk` (`1.0.34` → `1.3.1`), Expo SDK 58 packages (`expo`
  `58.0.14` → `58.0.25` and related modules), `node-forge` (`1.4.2` → `1.4.3`),
  `@hono/node-server` (`2.1.5` → `2.1.8`), and `hono` (`4.13.13` → `4.13.18`) to
  clear dependency advisories.

## [0.34.0] - 2026-11-08

### Added

- A Maestrly assistant, a floating window you open from anywhere on the computer
  with a global shortcut (⌘⇧Space on macOS, Ctrl+Shift+Space elsewhere), the
  tray menu or **Settings → Assistant**. It keeps a conversation of its own and
  acts for you across your local conversations, your remote computers and your
  bots: it tells what needs you, what is running and what your bots do, reads
  and messages conversations and bots, and answers questions and permission
  requests that wait for you. Reading never asks. It may reach up to three
  different targets in one turn; from the fourth, one card asks about the rest.
  Allowing a permission always shows you what it approves on a card, and voice
  never answers it. You can talk to it: tap the microphone or press the
  shortcut, and it transcribes with your dictation engine and reads the answer
  aloud with the system voice (free) or an OpenAI voice, or you can use
  **Realtime**, a voice call with an OpenAI model, billed per minute to your
  OpenAI key. The OpenAI voice and Realtime send the answer or your speech to
  OpenAI with your key; the system voice needs `speech-dispatcher` on Linux. On
  Wayland, bind a system shortcut to `maestrly --toggle-assistant`. See
  [Maestrly assistant](docs/chat-context.md#maestrly-assistant).
- Back up your bot server's environments, on a schedule, encrypted, and restore
  them on the same server or a new one. Choose your Google Drive, Amazon S3 or
  an S3-compatible service (Cloudflare R2, Backblaze B2, MinIO), or Google Cloud
  Storage in **Settings → Bot servers → Backups**, the environments to back up,
  when, and how many to keep (7 daily, 4 weekly and 6 monthly by default). A
  backup holds a whole environment: its bots' conversations, memory and
  settings, model accounts and sign-ins, browser profiles, home folder and, for
  a workspaces environment, its projects folder on the server. Each backup is
  encrypted with a recovery key that you see once when you set it up and that
  Maestrly cannot recover for you: keep it away from the server. A backup holds
  logins and saved passwords, so keep its storage private. A running environment
  keeps working while it is backed up, a failed scheduled backup shows a system
  notification, and **Restore from a backup** brings an environment back as a
  new one, never replacing an existing one. Restoring a single bot and a mobile
  screen for backups are not available yet. It needs a bot server and an
  environment image on this version: until the server is updated, the section
  asks you to update it, and a running environment on an older image cannot be
  backed up. The bot image now carries restic and rclone. The bot gateway
  database moves to schema 24 for this. Older gateways cannot open it, so back
  up the gateway volume before updating the server. See
  [Back up environments](docs/bot-fleet.md#back-up-environments) and
  [compatibility](docs/bot-fleet.md#compatibility).
- Type **@** in a bot's conversation to mention another bot. The list shows the
  other bots, filtered by name or role as you type, each tagged "Conversation
  enabled" or "Conversation disabled", and a pick goes out as `@Name`. Picking a
  bot this one may not talk to yet asks whether to enable it, which changes the
  same setting as the bot's settings does. Two bots with the same name make
  `@Name` ambiguous. Chats on the desktop still list files with **@**. See
  [Bot conversation controls](docs/bot-fleet.md#bot-conversation-controls).  ###
  Changed
- Closing the main window no longer quits Maestrly. With the assistant on, which
  is the default, closing it hides the window and the app keeps running in the
  tray, so the shortcut and your running agents keep working; click the tray
  icon to bring the window back, and use **Quit** in the tray menu (or ⌘Q on
  macOS) to quit. To go back to quitting when the window closes, turn off
  **Keep running in the background** or the assistant itself in
  **Settings → Assistant**.  ### Removed
- **Breaking:** the ChatGPT Web companion, which paired a conversation with
  chatgpt.com, is gone, with its drawer tab, settings and "+" menu entry. The
  first time Maestrly starts after the update it deletes what the companion
  left: its settings, the Platform API key it kept, the chatgpt.com sign-in
  stored by the app, the `tunnel-client` component and the saved tab and
  shortcut. Going back to an older version does not bring them back. Messages
  from past sessions stay readable as ordinary messages.

## [0.33.0] - 2026-11-07

### Added

- A **Notifications** tab, first in the sidebar's rail, gathers what needs you
  in one list: questions, approvals, plans to review and bot help requests under
  **Waiting for you**, turns and routine runs that finished or failed under
  **New**, and what you read in the last 24 hours under **Read**. It covers this
  computer's conversations, those of the servers and computers it reaches, and
  the bots of every paired server, including routine runs and conversations
  between bots. It shows each conversation or bot once, at its latest state, and
  keeps no history. Click an item to open it while the sidebar stays on the
  center, or use **Show in** to open it in its own tab. **Allow once** and
  **Deny** answer approvals from the list, **Mark as read** (or `e`) also clears
  the item's red dot in its own tab, and **Dismiss** hides an item until
  something newer happens, with undo. Filter by environment, by source
  (workspaces, chats, bots) or with the sidebar's filter, and move with `j` and
  `k`. The tab's badge is amber while something waits for you. What you read and
  dismissed stays on this computer and is not synced. See
  [Notifications center](docs/chat-context.md#notifications-center).

### Changed

- A conversation waiting for your approval of a tool now has the waiting status,
  with its own icon, system notification, alert sound and app badge, as a
  pending question already had. After a restart, a bot with a mark shows as
  "Something new".
- Tool schemas load when the agent needs them, on every model. A server can
  declare hundreds of tools, and a 500-tool server cost about 300,000 tokens on
  every request, which compaction cannot free. The agent now learns that a tool
  exists and reads its schema only when it needs it, for external MCP tools and,
  on the Claude, Codex and GitHub Copilot subscriptions and on OpenAI models
  that support tool search, for most of Maestrly's own tools too (terminal,
  browser, notes, Debugger, Artifacts). On the Claude runtime, the fixed context
  of Maestrly's tools measured 14.9k tokens before and 2.6k after. On every
  other model, `mcp_search` lists tool names, finds tools by keyword and
  returns their schemas, and `mcp_call` runs them, handing the schema back when
  its arguments are invalid; the new `mcp_read` runs only read-only tools, for
  subagents limited to those. Subagents and Maestro workers follow the same
  rules. Cursor, API keys without tool search and OpenAI without tool search
  still send Maestrly's own tools in full, about 14k tokens with every group on;
  turn a group off in **Settings → Chat → Tools** to remove its tools. Plugin
  agents that name `mcp__*` tools now map to `mcp_search`, `mcp_call` and
  `mcp_read`. See
  [MCP, skills, and memory](docs/architecture.md#mcp-skills-and-memory) and
  [Maestrly tool groups](docs/chat-context.md#maestrly-tool-groups).

### Fixed

- On the Claude subscription, an external MCP server with many tools no longer
  fills the context before the conversation starts. Maestrly turned off Claude
  Code's tool search, so every tool's schema went with every request: a fresh
  session with 1.5 KB of conversation already measured 350,766 input tokens,
  compaction freed almost nothing (451k to 385k on a 500k limit) and ran again
  a few steps later. Tools are now announced by name and the model loads a
  schema when it needs one, in conversations and subagents. In a fresh session
  the model needs one extra tool-search step before using an external tool.

## [0.32.3] - 2026-11-04

### Fixed

- Automatic context compaction frees context again. It sometimes freed almost
  nothing (for example 450.9k to 378.4k tokens on a 500k window), so a long task
  compacted again a few steps later. A summary prepared in the background is now
  used only when the next request lands at half the model's window; otherwise
  compaction starts from it, summarizes only what came after and keeps the
  recent messages word for word. Background preparation also stopped for good
  when a long plan made its summary too large; it now starts the round over and
  asks for a shorter summary.
- Plans no longer bulk up summaries. Plans proposed with `review_plan` are kept
  apart from the messages, with your decision on each (proposed, approved,
  revised, discarded or superseded). Every summary ends with a list of the
  conversation's plans and the approved plan being implemented, in full up to
  about 4,000 tokens and as an outline beyond that; the agent reads the whole
  plan with the new read-only `plan_read` tool, which needs no approval.
  Maestrly adds a small table to its local data for them when it starts. Older
  and moved conversations rebuild their plans from their history the first time
  they are needed, and deleting or clearing messages removes the plans they
  held. See [Context meter](docs/chat-context.md#context-meter) and
  [Background preparation](docs/chat-context.md#background-preparation).

## [0.32.2] - 2026-11-03

### Fixed

- A Claude account that reaches its 5-hour usage limit returns to the account
  rotation when that window resets, not at the start of the next month. On an
  account without extra usage (for example a Team seat), Claude reports the
  monthly extra-usage reset next to the 5-hour one, and Maestrly used the later
  of the two, so the account showed as "exhausted" for weeks and the rotation
  skipped it. It now uses the earlier one. The exhausted state is not saved, so
  restarting Maestrly after the update clears accounts the old behavior had
  blocked. See [Model fallback](docs/model-failover.md).

## [0.32.1] - 2026-11-02

### Fixed

- Conversations on Google AI no longer fail at the first message when MCP
  servers add many tools. The runtime keeps only the first 192,000 bytes of a
  prompt, and a bot with two media MCP servers (113 tools) needed about 284 KB
  before any history. When the tool list is too large, Maestrly lists MCP tools
  with a one-line summary, then app tools if that is still not enough; the model
  fetches a summarized tool's full schema when it needs it, and a call with
  invalid arguments returns that schema. Core, skill and delegation tools keep
  theirs. When the prompt cannot fit even without the history, Maestrly stops at
  once and says whether the instructions and tool list or your message is too
  large, instead of compacting a history that cannot help. A turn whose runner
  reports an error now shows that message in the Fleet, not only `turn-failed`.
  Existing Google AI sessions are recreated once after the update, so the first
  turn of each conversation can compact. Bots pick this up when their
  environment runs this version. See
  [Google AI subscription](docs/antigravity.md).

## [0.32.0] - 2026-11-01

### Added

- When a model reaches its usage limit, loses its login, is unavailable or runs
  out of context, the turn can continue on the next model of an ordered list,
  including API-key providers: **Settings → Models and agents → Fallback
  models**. A Claude or Codex active-account selection goes through its account
  rotation first. The failed response keeps its partial output, a notice names
  the model that continues, and the next turn starts on the conversation's own
  model again. Subagents, memory
  extraction, image descriptions and compaction summaries follow the same list;
  review loops and bot commands keep their model. Pin a conversation to its
  model from the model chip. The list is off until you add a model. See
  [Model fallback](docs/model-failover.md).
- Local and custom OpenAI-compatible servers (Ollama, LM Studio, llama.cpp,
  vLLM) report the context window they actually run with, so conversations
  compact before they overflow it.
- Undo a turn's file changes. When a turn changes files, its answer shows how
  many, with their diffs, and **Undo changes of this turn** puts them back the
  way they were when it started, whether the agent changed them with its file
  tools or with commands. You review each file first; one changed again after
  the turn is left alone unless you select it, and you can undo a single file
  or redo what you undid. It works in folders with or without Git, never writes
  in the project's Git data, and keeps snapshots for 7 days in the profile. See
  [Undoing a turn's file changes](docs/chat-context.md#undoing-a-turns-file-changes).
- Bots can keep skills of their own. A bot saves a procedure it learned as a
  skill, finds it again in its own conversations and improves it with a reason
  for every change; its skills move, back up and are deleted with the bot. In
  the bot's **Settings → Skills** you see them, with their history, compare and
  restore a version, edit the files, archive or lock one, and turn on **review
  changes before they take effect**, which holds the bot's changes as proposals
  with a diff for you to approve or discard. From its memory, a bot can also
  suggest a skill, always as a proposal. It needs a bot server and a bot
  environment image on this version. See [Bot skills](docs/bot-fleet.md#bot-skills).
- See how much disk each environment and each bot takes. The **Server** page has
  a **Disk** column, and an environment's page splits its disk into each bot,
  **Downloads**, the server folder of a workspaces environment and **Shared and
  system**, with how much of each bot's disk is its browser profile. Until the
  first measurement, and on an older server or environment image, it shows `—`.
  The mobile app does not show it yet.
- Review a Maestro setup proposal in the Pool. Each agent is one row with its
  models and fallbacks, and you accept or leave out the proposal's strategy and
  each agent's changes before they reach the draft; leaving everything out
  records the proposal as dismissed, and the assistant is told what you left
  out. The setup assistant can be resized and has its own model, reasoning and
  Fast choices.

### Changed

- `history_search` finds messages by what they are about. It ranks them by
  relevance, with accents and word stems ignored, `"quoted phrases"` kept
  together, parts of words and Chinese, Japanese and Korean text found, and
  tool calls searchable, instead of listing only messages that contain every
  word, newest first. Without a query it outlines the conversation, and the
  agent can search the other project conversations of the same workspace in the
  desktop app. `mode: "exact"` keeps the old behavior. Maestrly builds its index
  in a local file in the background; until it is ready a search still works,
  only slower. The index stays on this computer. See
  [Conversation history tools](docs/chat-context.md#conversation-history-tools).
- Context compaction summarizes into fixed sections (objective, constraints,
  decisions, work state, pending requests, next steps, files, exact identifiers
  and errors), updates the previous summary instead of rewriting it, and keeps
  the last part of the conversation word for word. When the summary fails,
  Maestrly continues with a plainer digest and a warning on the divider instead
  of blocking your turn. Old tool outputs are trimmed before a send when that
  alone is enough, and a summary made in the middle of a turn in an API-key
  conversation reuses the provider's cache. Interactive Anthropic API-key
  conversations keep the start of the conversation cached for an hour.
- Models' malformed tool calls are repaired before they fail, on every model and
  runtime: numbers or lists written as text, arguments encoded twice, other
  agents' key names, cut-off JSON and invented tool names. A call that cannot be
  repaired returns a list of what is wrong, the history of tool calls is cleaned
  before each request to Anthropic and OpenAI-compatible API-key providers, and a
  model that repeats the same call or the same text is stopped with an
  explanation. See
  [Tool-call robustness](docs/harness-profiles.md#tool-call-robustness).
- Claude and Codex accounts have one **account rotation** per provider, in
  **Settings → Accounts**, instead of a failover list on each account: an ordered
  queue, a policy, accounts that join on their own and the recent switches. It
  applies to every model set to the provider's **Active account**, and to the
  bots that choose it. An account you choose directly is fixed: when it runs out,
  the turn stops and says so instead of switching. On first start, the failover
  routes you had turned on become the provider's rotation (when several accounts
  had one, the one with the most choices wins) and the choices on that account
  move to **Active account**; a bot keeps the account it chose, and the code
  reviewer's and Maestro's settings stay on their account. For bots it needs a
  bot server and an environment image on this version. See
  [Model fallback](docs/model-failover.md).

### Fixed

- Bots with runner tools now send heavy work to a runner. Video and audio, AI
  models and GPUs, full test suites, large builds and batch processing are meant
  for a runner unless you ask the bot to run them locally or it has none; before,
  bots mostly ran them in their shared environment. Bots pick this up when their
  environment runs this version.
- Memory no longer loses the procedures it saved. Consolidation merges only
  entries Maestrly saved on its own and never procedures, keeps their line
  breaks and rejects a merge that shortens the longest original; what the agent
  saves starts with a higher importance, procedures higher still, and the memory
  extractor sees more of each tool call. This applies in every memory space.

## [0.31.0] - 2026-10-31

### Added

- Pick **Claude — Active account** or **Codex — Active account** in any model
  selector to run on whichever of your accounts is active, and change it in one
  place: **Settings → Accounts → Active account**. With **Use each account until
  it runs out**, Maestrly stays on an account until its quota ends, moves to the
  next one and keeps using it, so each account's reset window starts after the
  previous one instead of overlapping. **Return to the active account** goes back
  to it as soon as it resets. Chats, subagents, compaction and image
  interpretation all follow the active account; picking a specific account keeps
  working as before.

### Changed

- Update node-forge to 1.4.2, which fixes an advisory about verifying
  signatures. The app uses it only to create the certificate of its peer
  identity and does not verify signatures with it.

### Fixed

- Claude conversations and usage limits keep working when Anthropic renames a
  plan, including the transition from Max to Ultra. Plan labels and organization
  display names no longer invalidate the same account's sessions. After this
  update, existing Claude sessions are rebuilt once from the conversation history
  when next used; the conversation history is preserved.
- Switching a long conversation to Google AI no longer loses the end of the
  prompt, your latest request included, which the runtime used to cut off
  without saying so. Maestrly now summarizes an oversized history before sending
  it and sends your message in full; the first response after the switch can
  take longer. When a prompt still cannot fit, Maestrly stops with an error
  before sending it: shorten the message or compact the conversation, and try
  again. See [Google AI subscription](docs/antigravity.md).
- When Maestrly closes or restarts in the middle of a response, for example when
  a bot's container dies, the tools that response was still running no longer
  spin forever, subagent cards included. The response ends with "This response
  was interrupted because Maestrly closed or restarted." A response left stuck
  this way is fixed the next time Maestrly starts.

## [0.30.0] - 2026-10-30

### Added

- A bot that asks another bot something can wait for the answer within the same
  turn and finish what it was doing, instead of ending its turn and reading the
  answer only on its next one. The new `bot_peers_wait` tool returns once the
  conversation it opened with the other bot brings back its answer, or once the
  other bot answered and that conversation settled, for up to 15 minutes at a
  time. **Stop** ends the wait.
- Run a bot's heavy jobs on your other computers. A **runner** is one of your
  computers that runs the commands a bot sends, such as video renders, model
  inference, large builds or test suites, so they stop taking the CPU and memory
  that the bots of an environment share with their browsers. The bot sends a job
  (a command, the folder it runs in and the outputs it wants back); the computer
  runs it, the outputs land back in the bot's folder, and the conversation that
  sent the job continues with the result. On the computer, turn on **Run jobs
  for bots** in **Settings → Runner**, then **Let this bot run jobs on this
  computer** in the bot's **Settings → Runners**. Jobs run natively on macOS
  and Linux or in a Docker container on macOS, Linux and Windows. You see each
  job's CPU, memory and live log, and can cancel it from any paired computer. A
  bot linked to a runner can run any command on that computer, as the signed-in
  user with Native, so link only bots you trust. It needs a bot server and a bot
  environment image on this version, and the computer must run this version; the
  mobile app does not show runners yet. The bot gateway database moves to schema
  23 for this. Older gateways cannot open it, so back up the gateway volume
  before updating the server. See
  [Run heavy jobs on your computers](docs/bot-fleet.md#run-heavy-jobs-on-your-computers)
  and [compatibility](docs/bot-fleet.md#compatibility).

### Fixed

- A bot's Chromium no longer reopens a page twice after it restarts. Newer
  Chromium builds keep their record of open tabs in a second, encrypted folder
  that Maestrly did not clear, so the browser reopened those tabs on its own
  next to the ones the bot restores.
- After you approve a plan and the conversation's context is compacted, the agent
  keeps the plan instead of losing it and carrying on without it. The summary
  now ends with the plan as you approved it, and the agent can find the original
  with its history search.
- Claude no longer answers that it cannot see an image you just attached. When
  a Claude conversation's session is rebuilt, for example after switching
  accounts in the middle of an answer or compacting the context during a turn,
  the newest images are sent again instead of being replaced by a note that the
  model does not accept images. The transcripts the other models read no longer
  say that either, though they do not get the pixels again.

## [0.29.1] - 2026-10-27

### Fixed

- A bot's Chromium no longer signs the bot out of Google after it goes unused
  for a while. It no longer closes after 15 idle minutes: like the built-in
  browser, it stays open until the bot pauses or its environment restarts.
  Signing in to the browser itself is turned off, so Chromium no longer
  reconciles the web's Google accounts with its own at each start. A bot's
  open Chromium takes roughly 300 to 500 MiB. Sign in to Google once more after
  updating.

## [0.29.0] - 2026-10-26

### Added

- Artifact pages can collect one response from each person who opens them, such
  as the answers to a form you send to someone. The page saves it through the
  viewer with `maestrly.submit()` and reads it back with
  `maestrly.getResponse()`, without reaching the network or the host. A guest
  types their name once before their first response, and everyone sees a notice
  after each one. The artifact's details list the responses, delete them, and
  export them as CSV or JSON; **Share → Responses** turns them off. Agents read
  them with the new `artifact_responses` tool and know the page API, so asking
  one for a form works. An artifact keeps up to 500 responses of up to 32 KiB
  each. It needs a bot server on this version, and moving an artifact with
  responses to an older one fails without losing them. See
  [Responses](docs/artifacts.md#responses).

## [0.28.1] - 2026-10-25

### Fixed

- A bot's Chromium no longer loses the logins that sites keep in session
  cookies (those without an expiry date) when it reopens after 15 idle minutes,
  a pause or a restart. Chromium deleted them at each start; it now keeps them,
  as Chrome's **Continue where you left off** does, while the bot still reopens
  its own tabs. A login made before this version may need to be made once more.

## [0.28.0] - 2026-10-25

### Added

- Group the workspaces of a remote host or a paired computer, as you do on this
  computer. A host's workspaces are listed in the host's own groups, with drag
  and drop, **Move to group…** and the group menu, and **New group** in the
  **⋯** menu creates the group on the machine that is shown. The groups stay on
  the host, so everyone who uses it sees the same ones, and a change made on
  another computer shows at once. A workspace moves only among its own
  machine's groups, and while a host is not connected its last lists stay dimmed
  and its groups cannot change. See
  [Remote workspaces and chats](docs/remote-workspaces.md#use-it).

### Changed

- Your computers and phones share which routine runs and conversations between
  bots you have seen. A run you open, or a conversation you read or write in,
  no longer counts as new on your other devices. Its notification goes there
  too, and so does its bot's red dot once nothing else of the bot is new. It
  needs a bot server on this version; with an older one, each device keeps its
  own count. The bot gateway database moves to schema 22 for this, counting the
  runs and conversations from before as seen. Older gateways cannot open it, so
  back up the gateway volume before updating the server. See
  [compatibility](docs/bot-fleet.md#compatibility).

### Fixed

- A bot no longer has to sign in to Google again after its environment restarts,
  updates or stops. Maestrly now closes the bots' Chromium first when it quits,
  and the environment waits for it before stopping the bots' screens: a browser
  whose screen stopped while it was still closing lost the cookies it had just
  changed, among them the session tokens Google rotates.
- Signing in to Google in the drawer browser no longer ends on "This browser or
  app may not be secure". Bots that still use the environment's built-in browser
  get the same fix.
- After **⋯ › New group** the name field no longer closes at once, and **Rename
  group** opens it focused with the name selected, so typing names the group.

## [0.27.0] - 2026-10-24

### Added

- System notifications. A conversation on this computer or on a server notifies
  you when it finishes its turn, fails, asks you a question, or brings a plan,
  unless you are looking at it. A bot notifies you when it finishes or fails
  what you asked, ends a routine run its settings tell you about, needs you, or
  pauses a conversation with another bot. Clicking a notification opens the
  conversation, or the bot at that run or conversation. Notifications are
  silent; turn them off with **System notifications** in **Settings →
  Appearance & sound**. See
  [Notifications and badges](docs/chat-context.md#notifications-and-badges).
- A bot with something new since you last opened it, including an answer to
  another bot, carries a red dot in the **Bots** tab until you open it. The tab
  and the server switcher count these bots with the requests in **Awaiting
  you**. The app icon counts what needs you: the conversations with a red dot
  and the **Bots** tab's count. See
  [Alerts, notifications, and marks](docs/bot-fleet.md#alerts-notifications-and-marks).
- A bot that shares its environment can restart on its own, without restarting
  the environment or interrupting the other bots, for example when its browser
  stopped responding. Choose **Restart** on the bot's row of the **Server**
  page or **Restart bot** in its **Environment** settings; its conversation,
  queue, files, memory, settings and pause are kept. It needs a bot server on
  this version and an environment on its image. See
  [Restart one bot](docs/bot-fleet.md#restart-one-bot).
- The mobile app helps a bot through its screen. When a bot asks for something
  only you can do, such as a password, a code sent by text message or a CAPTCHA,
  its help card opens the bot's screen, which also opens from **Screen** in the
  bot's details. **Take control** to tap, scroll and type with the phone's
  keyboard, then give the screen back with an optional note so the bot carries
  on; **Mark as resolved without it** stays available. It needs a bot server
  and a bot environment image on this version. See
  [Mobile app](docs/mobile.md#what-it-does).

### Changed

- Routine runs that their bot's **Tell me about finished runs** setting tells
  you about now play the bot alert sounds, and conversations on a server play
  the alert sounds on this computer.
- The **Code** tab no longer stops to download each new VS Code version: while
  you have opened it in the last 14 days, the app downloads new versions in the
  background. When the tab still has to download one, it shows how far it is, in
  percent and megabytes, then installing and starting, and keeps waiting as long
  as the download moves. A download after the first setup says VS Code is being
  updated.
- Update Electron to 44.9.3, which fixes a security advisory in 44.7.2.

### Fixed

- A bot's Chromium no longer signs the bot out of sites such as Google and
  YouTube when it closes after 15 idle minutes, when the bot is paused or when
  it restarts. It now closes on its own and saves the cookies sites changed in
  its last half minute, instead of being ended by a signal that lost them and
  left stale session tokens behind.
- In a bot conversation open in its own window, opening the bot's screen,
  settings, environment, or another bot, or giving back control, brings the
  main window forward again.
- Bots can sign in to Google again. Their Chromium no longer reports itself as
  automated, which Google's sign-in refused; its menu now shows "Managed by your
  organization" because of the policy that hides the warning that flag brings.
  Environments pick this up when their image is updated.
- Giving a bot's computer back after you took control resumes its conversations
  with other bots. Before, the release failed and control stayed with you.
- A `bash` command a bot runs ends when its shell does, even when a program it
  left running keeps the output open. Before, the call could ignore its timeout
  and the stop button and keep the turn working for hours, and then block
  archiving the bot and every start, restore or move in its environment. Taking
  a bot out of an environment now stops waiting for its conversations after 20
  seconds.
- You can set the projects folder of another computer, or of a server's
  workspaces environment, from **Settings** and from the chat card that asks for
  it. **Choose…** now shows on every host and browses the folders of a remote
  one, instead of leaving it "Not set".

## [0.26.0] - 2026-10-22

### Changed

- Each bot now drives a real Chromium of its own on its desktop, with its own
  profile, instead of the environment's built-in browser. Sites see an ordinary
  Chromium, its cookies and site logins belong to that bot only, and you can use
  it directly from the bot's screen. Each of a bot's conversations sees only its
  own tabs. The browser starts when needed, closes after 15 idle minutes or when
  the bot is paused, and reopens its tabs on the next start. On its first start
  it copies the site logins the bots of its environment shared until then;
  later sign-ins stay with the bot that made them. A server can keep the previous
  behavior with `MAESTRLY_GATEWAY_BOT_BROWSER=electron`. See
  [A bot's browser](docs/bot-fleet.md#a-bots-browser).
- Browser tools find an element of `browser_snapshot` again when they act on it,
  scrolling it into view when it moved off screen, and say when it is gone
  instead of clicking where it used to be. Snapshots now include elements inside
  open shadow roots and same-origin frames, and pages cannot alter what they read.

### Fixed

- Browser tools no longer wait forever on a page that stops responding: each
  call ends with an error after its deadline or when the turn is stopped, and the
  next navigation or reload restarts the stuck page. `browser_evaluate` stops a
  script that never returns.
- Sign-in pages and bot checks that refused the built-in browser as an embedded
  one now see an ordinary Chromium.
- After a conversation's context is compacted, the agent keeps working from the
  to-do list it had open instead of leaving the last card frozen in the chat.

## [0.25.0] - 2026-10-22

### Added

- Use your other computers from this one, and this one from them, with no server
  in between. On the computer to use, open **Settings → Computers** and turn on
  **Let my other computers use this computer**; on the other one, choose
  **Connect a computer…** and type the 6-digit code the first shows. A paired
  computer appears in the machine switcher, and its chats and workspaces run
  there, with its folders, terminals, accounts and keys. The connection goes
  over your local network or Tailscale, encrypted and pinned to each computer's
  certificate. Both computers need this version. A paired computer can do
  everything you can do on the one it connects to, so pair only your own, type
  only a code you asked for, and remove one you lose. **Advanced → Port**
  chooses the port other computers reach this one at. The Browser on a Linux
  computer and the Computer tab are not available on a paired computer yet. See
  [Connect your computers](docs/connect-computers.md).
- Pair this computer with more than one bot server. **Settings → Bot servers**
  shows one server at a time, chosen at the top, with **Add server**, and
  disconnecting one keeps the others. The Bots tab gets a server switcher when
  two or more are paired, with each server's connection and pending inbox
  items, and the machine switcher lists each server's workspaces environments
  under its name. Each server hosts its own artifacts: the center lists them
  all with their server, and **Settings → Artifacts → Publish to** picks where
  this computer's conversations publish. Maestrly refuses to pair the same
  installation twice under two addresses, before the pairing code is spent, and
  a bot's access to this computer's projects stays with the server it was given
  on. This app still installs one server. See
  [several servers](docs/bot-fleet.md#several-servers) and
  [artifacts](docs/artifacts.md#several-servers).
- Draw the images of `generate_image` with a Google AI subscription, with
  Google's Gemini image model, in conversations on any model. **Settings ›
  Maestrly Chat › Tools › Generator** chooses **Automatic**, **ChatGPT** or
  **Google AI**. Automatic uses ChatGPT first, then Google AI; conversations on
  Google AI now draw with their own account first, where they always used
  ChatGPT before. An explicit choice never falls back to the other
  subscription, and neither does Automatic when Google's image quota runs out.
  Bots always use Automatic. It needs Google AI's runtime 1.4.0, and these images
  report no token usage. See
  [image generation](docs/antigravity.md#image-generation).

### Changed

- The settings section **Bot server** is now **Bot servers**.

### Fixed

- A conversation between two bots no longer stays shown as working, with
  "… is answering", for hours after its turn ended and its answer reached your
  conversation. The bot server now sends the conversation again when a turn
  starts or ends. It needs a bot server on this version.
- Moving a very large bot no longer fails in ways that left it unable to start.
  The server waits for the environment to freeze the bot as long as the move
  allows; it used to give up after 5 of its 10 minutes. A bot over the 32 GB
  package limit is refused before it is frozen, so it keeps running, and the
  message names the limit and what to do. When the environment does not answer
  the rollback, the bot waits as starting and is installed once the environment
  answers, instead of being marked failed. It needs a bot server and bot
  environment image on this version. See
  [Move a bot to another environment](docs/bot-fleet.md#move-a-bot-to-another-environment).
- **Start** on an environment that already runs now starts its bots that are not
  running, so a failed bot can be started again, from older apps and the mobile
  app too. Before, it did nothing, with no error. It needs a bot server on this
  version.

## [0.24.0] - 2026-10-21

### Added

- **Files** in a bot's conversation header opens a drawer showing the files the
  bot shared (`bot_share_file`), either in **This conversation** or across the
  **Whole bot**, with used space, search, type filter, sorting, pagination, bulk
  download and deletion, and **Space and cleanup** settings to set the bot's
  file space (1, 2, 5, 10 or 20 GB; 1 GB by default) and whether deleting a
  routine run or a conversation with another bot also deletes the files shared
  there (on by default). Deleted files show as deleted on their conversation
  cards while keeping any copies already downloaded on this computer, and
  `bot_share_file` reports which limit (file size, file count, or remaining
  space) stopped a publication. See
  [send and download files](docs/bot-fleet.md#send-and-download-files).
- The mobile app shows a bot's **Files**: the space they take, with search,
  types and sort, from a **Free space** notice when the space is full or from
  the bot's details. Delete one file or several, raise the space and choose
  whether deleting a run's conversation deletes its files; deleted files are
  marked in the conversation. It needs a bot server and a bot environment image
  on this version. See [Mobile app](docs/mobile.md#what-it-does).
- The mobile app shows a bot's routine runs and its conversations with other
  bots apart from your conversation with it, as the desktop does: **Runs** and
  **Bots** tabs under the bot's name count what is new or waits for you, each
  run or conversation opens with everything it did, and you can write there,
  let a paused conversation between bots go on, keep or delete one, and cite a
  run in your next message. Your conversation shows where a run ended and the
  conversations the bot opened with other bots. It needs a bot server and
  environment image that keep them apart. See
  [Mobile app](docs/mobile.md#what-it-does).
- The mobile app shows the conversations a bot started in a workspace, with the
  controls the desktop has. They carry the bot's mark in the menu and in the
  chat title, and the messages the bot sent say so. While the bot runs a chat,
  **Release chat** takes the message field's place and asks first; once
  released, **Block my messages** gives the chat back to the bot. **Pause bot**
  and **Resume bot** are in the chat's setup. These chats notify like any other.
  Update Maestrly on the computer, or the server's workspaces environment, that
  hosts them: an older host lists none of these conversations. See
  [Mobile app](docs/mobile.md#what-it-does).

### Changed

- **Initialize Git in this folder**, when you open a folder that has no Git
  history, now makes the Initial commit with the folder's files instead of an
  empty one. Conversations in a worktree of that project start with your files
  rather than an empty folder, so the agent can work on them. Files that
  `.gitignore` or your global Git excludes list stay out, and so do dependency
  and cache folders (`node_modules`, `.venv`, `venv`, `__pycache__`), `.DS_Store`
  and `Thumbs.db`, likely secrets (`.env` and `.env.*` except `.env.example`,
  `.env.sample` and `.env.template`, and `*.pem`, `*.key`, `*.p12`, `*.pfx`,
  `id_rsa*` and `id_ed25519*`), files of 50 MB or more, files Git cannot read,
  and folders that hold a Git repository of their own. They stay in your folder,
  untouched. A new project still starts with only its `README.md`.
- This computer keeps each paired bot server as a record of its own, ready for
  pairing more than one. With one server nothing changes: the first start
  converts your pairing, keeping its host ids, your sidebar selection, drafts
  and layouts. Going back to an older version, it finds no pairing and asks you
  to pair again.

### Fixed

- **Stop** in a bot's conversation now stops it. A turn stopped while it was
  still preparing, for example while it compacted a long conversation, no
  longer starts again on its own a few seconds later. The messages waiting in
  that conversation show **Stopped**, with any that arrive meanwhile, and wait
  until you write there: your message goes first, then theirs. Remove a stopped
  message to discard it. Stopped messages no longer keep the bot shown as
  working. It needs a bot server and a bot environment image on this version.
  See [conversations at once](docs/bot-fleet.md#conversations-at-once).
- A bot's conversation with another bot, and a routine run, say when the bot is
  compacting their context. Before, they only showed that the bot was working,
  with no tool running, sometimes for many minutes.
- Two bots in a conversation no longer keep answering each other. Each
  message from the other bot used to tell the bot to reply, so it answered
  thanks and confirmations too. Now a bot replies only when that moves the work
  forward (an answer, a decision or what was asked), and ends the exchange by
  not replying once nothing is left to settle. **Let them go on** lets the bot
  continue only if its message was held back or something is still open. It
  needs a bot server and a bot environment image on this version. See
  [conversations with other bots](docs/bot-fleet.md#conversations-with-other-bots).
- Compacting a conversation between two bots keeps the questions each bot asked
  and the answers it got, what they agreed, and what each still owes the other.
  Before, the summary could keep only the topic, and the bot asked the other bot
  again what it had already answered.
- When a conversation of a bot cannot start its turn, it says why in that
  conversation, even when another conversation of the bot failed the same way.
  A context that cannot be compacted is reported again every 30 minutes while
  it keeps failing, with a readable message instead of its error code.
- The **Send to the agent**, **Check the fixes** and **Send back** buttons on
  the Code review card show their text again. It was transparent on the
  button's light background, so they looked like empty light rectangles.
- A turn in **Plan** mode no longer ends without a plan to approve when the
  model writes the plan as text. GitHub Copilot, Claude and ChatGPT models
  sometimes did, and the **Plan** tab never opened. Maestrly now asks the model
  once, in a hidden message, to submit the plan it just wrote, or to ask you
  what is missing.
- **Settings → Updates** shows the release notes of an available version as
  readable text. On Windows they appeared as raw HTML tags and attributes.
- The plan of a ChatGPT conversation no longer starts with a `<proposed_plan>`
  line in the **Plan** tab.
- Cursor models that call a Maestrly tool with snake_case argument names, such
  as `old_string` and `new_string` for **Edit**, no longer get the call
  rejected, so the edit is applied instead of the model falling back to the
  shell. When a Cursor tool call is still rejected, or fails while it runs, for
  example an edit whose text is not in the file, its card now shows the error
  and its message instead of a success such as "Edited notes.txt", and the turn
  summary counts it as failed.
- Claude models that call a Maestrly tool by its short name, such as `grep` or
  `memory_upsert`, no longer get the call rejected for arguments that arrived
  as text, for example a `limit` of `"50"`. The arguments get their types back
  before the tool runs, so the call is carried out.
- A conversation whose Claude model called **Ask question** with its questions
  as text opens again. It used to show "Something went wrong" instead of the
  conversation, and the call no longer shows an empty question in a bot's
  conversation.
- Edit a message right after sending it and the edit replaces the original.
  Before, both messages stayed and reached the model, and both showed after the
  next reload. An edit of a message that is no longer in the conversation is
  refused with a message, instead of cutting the conversation at the wrong
  place.
- The macOS package no longer carries the two Intel files of `node-pty`, which
  made macOS 26 warn that Maestrly App depends on Rosetta and will stop working
  in a future macOS release. Packaging now fails if any file in the app has no
  code for the packaged architecture.
- A workspaces environment uses the Codex you installed when it is newer than
  the one its image ships, and the version shown in **Settings** is the one in
  use. Before, it ran the image's Codex, and models released for newer Codex
  versions never showed. A Codex installed while the environment runs takes
  effect the next time the app starts.
- Move a bot to another environment even when its working folder holds `.asar`
  files, such as the ones in an installed `electron` package. The move used to
  fail at the freezing step with "Instance request failed.". Both environments
  need a bot image on this version. See
  [Move a bot to another environment](docs/bot-fleet.md#move-a-bot-to-another-environment).

## [0.23.0] - 2026-10-19

### Added

- Let a bot split independent work into tasks that run at the same time: up to
  four at once across all its conversations, with several image generations
  running together instead of one after another. Tasks share the bot's desktop
  and browser, so only one of them uses the computer at a time. It needs a bot
  environment image on this version. See
  [tasks in parallel](docs/bot-fleet.md#tasks-in-parallel).
- Let a bot delegate: in **Settings → Tasks** choose **Delegate**, check the
  models it may use and say what each is for (fast, balanced or strong). The bot
  hands long work to tasks and declares how hard each one is, and Maestrly runs
  it on an allowed model of that class, on the account with the most usage
  left. Task rows in the bot's conversation show each task's difficulty, model
  and result. **Normal** stays the default. It needs a bot server, a bot
  environment image and a desktop app on this version. See
  [delegate mode](docs/bot-fleet.md#delegate-mode).
- The **Computer** tab of a conversation on a server's workspaces environment
  opens in a pop-up over the chat or in a floating window, like the other
  tools: with its shortcut, **⌘⌃C** on a Mac and **Ctrl+Alt+C** elsewhere (with
  Shift for a floating window), or with the drawer's **Open in a floating
  window** button. The shortcut can be changed in **Settings → Tools & drawer**.
  See [remote workspaces](docs/remote-workspaces.md#computer).
- Gemini 4 Argon and Gemini 3.8 Flash follow instructions written for them,
  based on Google's prompting guidance for Gemini agents, on every provider
  that serves them: Google AI (Antigravity), a Gemini API key, OpenRouter,
  GitHub Copilot and Cursor. With a Gemini API key or OpenRouter they offer
  Low, Medium and High effort only. Claude Opus 5 and Claude Fable 5.1 on
  OpenRouter now get the same instructions as on Anthropic.
- Review a plan from the mobile app. A chat in Plan mode shows its plan as a
  compact card with its steps, and **Read and review** opens it in a sheet:
  comment on a part of the plan, edit its Markdown, see what changed since the
  previous version, and decide at the bottom to approve, request changes,
  discard, build it **With Maestro** or **In a new conversation**. What you
  write stays on the phone while the app runs, and a review of the plan on your
  computer holds it until you hand it off or discard it. Starting a plan review
  is still done on the computer. A host from before this version takes only the
  decision and one general comment; the phone writes your line comments into it
  and hides Edit, Maestro and new conversation. See
  [Mobile app](docs/mobile.md).

### Changed

- The bot gateway database moves to schema 21 to keep how each bot splits its
  work into tasks. Older gateways cannot open it, so back up the gateway volume
  before updating the server. See
  [compatibility](docs/bot-fleet.md#compatibility).

### Fixed

- The context limit you set from the context meter now works with Claude,
  GitHub Copilot, Grok, Cursor and Google AI subscriptions, not only with API
  providers and Codex. Maestrly compacts the conversation at the limit, and the
  meter shows the capped window. Cursor and Google AI compact only between
  turns, so a long turn there can go past the limit. Before, Google AI let you
  edit the limit but did not save it, and the other subscriptions hid the
  option. A save that fails now shows an error. See
  [context limit](docs/chat-context.md#context-limit).
- Google AI (Antigravity) conversations now receive the project's
  `AGENTS.md` or `CLAUDE.md`, the conversation's pinned memory, the skill and
  subagent catalogs, and the current date and git branch. Before, the model
  never saw them.
- The **Subscription usage** dialog in the desktop sidebar now includes
  connected Google AI (Antigravity) accounts alongside Claude and ChatGPT.
- In the **Terminal** tab of a conversation on a server's workspaces
  environment, **⌘T**/**Ctrl+T** opens a new terminal on the server and
  **⌘W**/**Ctrl+W** closes the one shown. Before, both did nothing there.
- Conversations that use an OpenAI API key work again in **Ask** and **Agent**
  modes, with the **OpenAI** preset or a custom OpenAI-compatible provider at
  `https://api.openai.com/v1`. Every first message failed with HTTP 400
  "Invalid schema for function 'start_conversations': … 'uri' is not a valid
  format", because the strict schema sent to OpenAI kept the `uri` string
  format.
- On Windows, after Git is installed while Maestrly is open, ChatGPT
  subscription conversations find `git` without restarting: refreshing `PATH`
  closes idle Codex background processes so the next turn starts with the
  updated `PATH`, while leaving any turn in progress untouched.
- File references and mentions in the chat of a conversation on a server's
  workspaces environment open in the drawer's **Code** tab, as on this
  computer. Before, clicking them did nothing. Markdown links written as
  `file:///path/to/file#L10` open too.
- The buttons that release or pause a bot's chat, in a conversation of a bot on
  a server's workspaces environment, now act on the right conversation. They
  passed the window's own key for it instead of the id the host knows.

## [0.22.0] - 2026-10-19

### Added

- The mobile app shows the subscription usage of the paired server in
  **Settings → Subscription usage**: how much of each plan limit the connected
  Claude, ChatGPT and Google AI subscriptions have used, one block per account
  when a provider has several, with when each window resets. It only reads
  them; the server needs this version to answer. See
  [Mobile app](docs/mobile.md#what-it-does).

- Let a bot run its conversations at once. Its own conversation always answers,
  and up to four side conversations, routine runs and threads with other bots,
  run beside it, so a long routine or an exchange with another bot no longer
  holds your messages. A side conversation that uses a computer gets a desktop
  of its own, freed after a minute idle, and the desktop app and the mobile app
  show and stop each conversation on its own. It needs a bot server, a bot
  environment image and a desktop app on this version; the others keep running
  one turn at a time. See
  [conversations at once](docs/bot-fleet.md#conversations-at-once).
- Keep each conversation between two bots as a thread of its own, with a **Bots**
  tab beside **Conversation** and **Runs** to read it and write in it, instead of
  landing in your conversation with the bot. A thread pauses after 4, 8 or 16
  messages in a row without you (8 by default) and asks for your attention, and
  a side is deleted 30, 60 or 90 days after its last message unless you keep it.
  The new `bot_peers_report` tool brings a thread's answer back to your
  conversation as a card, without starting a turn there. Messages between bots
  from before belong to no thread. See
  [conversations with other bots](docs/bot-fleet.md#conversations-with-other-bots).
- Dictate through OpenAI (`gpt-4o-transcribe`) or Groq (`whisper-large-v3-turbo`)
  on the desktop and on the phone, which handle mixed Portuguese and English
  technical speech better than the phone's own recognizer. On the desktop,
  choose the engine in **Settings › Maestrly Chat › Tools › Dictation**;
  **This computer (Whisper)** stays the default and keeps speech on the
  computer. With an API engine each recording goes to the provider under your
  key, stops by itself after 10 minutes, skips silence, and **Try again** sends
  a failed one again. **Use on my phone too** stores the engine and key on your
  bot server, which keeps the key unencrypted in its database like its other
  secrets, and a phone then dictates through it from **Settings → Dictation →
  Server**. The phone needs the updated app and a bot server on this version;
  without them it keeps its own recognizer. See
  [voice dictation](docs/chat-context.md#voice-dictation) and
  [Mobile app](docs/mobile.md).

### Changed

- The bot gateway database moves to schema 20 to keep the conversations between
  bots and the server's dictation key. Older gateways cannot open it, so back up
  the gateway volume before updating the server. See
  [compatibility](docs/bot-fleet.md#compatibility).

### Security

- A saved "Always allow" rule for a command no longer covers a longer command
  built to hide a second one. Before, a model could get, for example,
  `echo $(echo ')'); rm x` past a saved `echo *` rule without asking: the check
  that splits a command into the commands it runs ignored quotes inside
  `$( )`, missed commands in backquotes with escaped backquotes, in comments
  holding a quote, in heredocs, in `<( )` and in `$'...'`, and on Windows in
  PowerShell comments and arguments in parentheses. It now reads them the way
  the shell does. A command whose structure it cannot read with certainty no
  longer matches any saved rule: it asks every time (unless the conversation
  has full access) and offers no "Always allow". Ordinary commands such as
  `git status`, `npm test -- --run` or pipes still match their rules. See
  [Security model](docs/security-model.md#commands-files-and-git).

### Fixed

- On Windows, the agent's commands run in Windows PowerShell 5.1 instead of
  `cmd.exe`, and every model is told which shell that is. Before, nothing said
  the commands ran in `cmd.exe`: models sent PowerShell pipelines that failed
  with "is not recognized as an internal or external command" and concluded
  PowerShell was missing, or wrote bash syntax. The `bash` tool keeps its name,
  so saved permission rules still apply; its description and the environment
  line of each conversation now name the shell, and on Windows explain how to
  run a `cmd.exe` command. Output is UTF-8 and the exit code is the
  command's own. On macOS and Linux commands still run in `/bin/sh`. Plugin
  hooks still run in `cmd.exe` on Windows.
  See [Plugins](docs/plugins.md#hooks).
- Subagents are told the operating system, today's date and their directory,
  and, when they can run commands, which shell the `bash` tool uses, as the
  main agent already was. Before, a subagent on Windows learned about
  PowerShell only from the tool description, and subagents of every runtime
  had to guess the date. This applies to subagents run with an API key and to
  those of the Claude, ChatGPT, GitHub Copilot, Cursor and Google Antigravity
  subscriptions.
- Moving a bot whose working folder holds a Git repository no longer fails
  while its data is packed. Its whole working folder now moves, `.git` folders,
  empty folders, files ending in `.tmp`, and the links that lead inside it (such
  as `node_modules/.bin`) included, and a large folder moves several times
  faster.
  See [Move a bot to another environment](docs/bot-fleet.md#move-a-bot-to-another-environment).
- An API-key account whose key the provider refuses is flagged instead of
  looking connected: when listing its models returns HTTP 401 or 403, its card
  in **Settings → Accounts** shows **Key rejected** with the provider's message,
  with the key masked, it counts as needing attention instead of connected, and
  the model picker shows a line for it instead of leaving its models out with
  no explanation. Saving or replacing a key checks it right away. When the
  provider cannot be reached or has no model list, the key is saved and shown
  as not verified.
- Conversations that use an OpenAI API key work again, with the **OpenAI**
  preset or a custom OpenAI-compatible provider at `https://api.openai.com/v1`.
  Every first request failed with HTTP 400 "Invalid 'prompt_cache_key': string
  too long", because the prompt cache key had more than the 64 characters
  OpenAI accepts. Subagents had the same problem.
- While signing in to GitHub Copilot, the account card shows the GitHub
  device page next to the one-time code, with **Copy link** and **Open in
  browser**, and a **Copy code** button. If no browser opened, you can still
  finish signing in. The card shows and opens only
  `https://github.com/login/device`.
- Claude Code installed while the app is open is found: **Check again** and
  the refresh button on the Claude account look for it again, so a signed-in
  account reconnects without restarting Maestrly. Before, on Windows, the card
  stayed on **Claude Code unavailable** until a restart. While Claude Code is
  missing or too old, a signed-in Claude account no longer moves to
  **Available to connect**: it keeps its row in **Settings → Accounts** with
  its email and **Claude Code not found** or **Claude Code needs an update**,
  and counts as needing attention.
  See [Install Claude Code](docs/claude.md#install-claude-code).
- On Windows, Git installed while Maestrly is open is found without
  restarting. After **Git was not found. Install Git and try again.**, trying
  again after the install now adds the project, and project conversations,
  their worktrees and diff reviews work too: when `git` does not start,
  Maestrly rereads the `Path` that Windows keeps for new programs and also
  looks in the folders where the Git for Windows installer puts it. Plugin
  sources do the same: adding or updating one after installing Git no longer
  fails with **Git is not installed or cannot run.**
- List the reasoning efforts of Google AI models again, in the model picker and
  in subagent profiles, which showed **No configurable effort** for every Gemini
  model with Antigravity ACP 1.4.

## [0.21.1] - 2026-10-18

### Fixed

- The model picker and the account's model filter list every Claude model
  again: an alias such as `opus` and the model it points to, such as
  `claude-opus-5-5`, are separate rows. Since 0.21.0, a model whose alias the
  filter hid, such as Opus 5.5, was missing from both.
- An environment whose update failed after its old container was removed starts
  again: **Start environment** and **Restart environment** create a new
  container on its home volume instead of failing with "Environment container
  missing". It needs a bot server on this version. See
  [Update, disconnect, and remove](docs/bot-fleet.md#update-disconnect-and-remove).
- The bot server waits up to two minutes for Docker to create, start, stop or
  remove an environment's container, instead of 10 seconds. On a busy server,
  updating several environments at once could leave one without a container
  and another stopped.

## [0.21.0] - 2026-10-18

### Added

- A bot moves to another environment of its server, or to a new one, with its
  conversation and history, memory, files, images, routines and browser profile,
  under its own id: choose **Move to…** in its settings' **Environment** tab, or
  drag it onto another environment in the sidebar, and confirm. The accounts,
  skills and MCP servers of its former environment stay there. It needs a bot
  server and bot images on this version. See
  [Move a bot to another environment](docs/bot-fleet.md#move-a-bot-to-another-environment).
- The mobile app's dictation listens in the language chosen in **Settings →
  Language**; with **System**, it follows the phone. See
  [Mobile app](docs/mobile.md#what-it-does).
- The mobile app pastes a copied image into a message with **Paste image**,
  above the message field and in its **+** menu.
- A new chat in a workspace, started from the mobile app, asks for its branch as
  the desktop does: a new branch, named by you or after the chat, from the
  branch you choose, or an existing local or remote branch. It needs a
  workspaces environment on this version; older ones keep giving each chat a new
  branch of its own.
- The mobile app's **Workspaces** tab lists every chat of each workspace, with
  the chats that share a branch in a folder named after it, as in the desktop
  sidebar.
- The **Files** tab of a conversation on a server downloads and uploads whole
  folders: a folder's download button saves it, extracted, to **Downloads**,
  and **Upload folder…** or dragging a folder sends it to the server. A folder
  never replaces another: a taken name arrives as `name (2)`. It needs a
  workspaces environment and a bot server on this version. See
  [Files](docs/remote-workspaces.md#files).
- **Add account** offers a **Gemini** API key preset, which uses Google's
  OpenAI-compatible endpoint.
- A new chat outside a workspace starts in the mode you last chose in one, not
  always in **Ask**; permissions still start at **Ask for approval**. Without a
  default model in **Settings → Maestrly Chat → Models & agents**, any new chat
  starts on the last model you picked and keeps it once it has answered.
- Let a bot work in the projects of a workspaces environment of its own server,
  not only on the computers you paired, so it keeps working while every
  computer is off. In the bot's settings, the **This computer** tab is now
  **Projects**, with a **Workspaces on the server** section that has a card for
  each environment. Update the desktop app, the bot server and the environment
  image. See
  [work in the projects of your computers](docs/bot-fleet.md#work-in-the-projects-of-your-computers).
- Keep each routine run in a conversation of its own. A **Runs** tab next to
  **Conversation** in the bot's header lists the runs by day and counts those
  that ended with something new. Open a run to read everything it did, ask for
  changes, stop it, keep it, or cite it in the bot's conversation. Per bot,
  choose how long run conversations are kept and which runs notify you. It
  needs a bot server and environment image on this version; the others keep
  running routines in the bot's conversation. See
  [routine runs](docs/bot-fleet.md#routine-runs).
- Create a bot from the mobile app, in an existing environment of the paired
  server: **New bot** at the end of the menu's **Bots** tab, or **+** beside an
  environment. See [Mobile app](docs/mobile.md).
- Uninstall a plugin from its details page, next to **Installed**, on this
  computer, on workspaces hosts and in bot environments. If uninstalling fails,
  the confirmation stays open and shows the error.
- Show the plan and weekly usage of a connected Google AI account, as the cards
  of ChatGPT, Claude and Cursor do, when its runtime reports them.
- Show how to install Claude Code when it is missing or too old: the Claude card
  gives the official installer for your system with a copy button, a link to
  Anthropic's setup guide and **Check again**. See [Claude](docs/claude.md).

### Changed

- A bot's access to a computer now starts at the **Full access** ceiling,
  since the work is already delegated to the bot; the warning still shows, the
  stricter ceilings stay available, and saved connections keep their ceiling. A
  bot also no longer waits for a free slot: it used to run at most eight
  commands at once on a computer, and an answer to a question waited behind
  them.
- A bot's `git push` follows the permission level of its connection to your
  computer. With **Full access** it runs directly, and with the other levels it
  asks for your approval, instead of always being refused.
- Dictation takes over the composer's action bar while it records. **Insert**
  adds the transcription to the draft, and **↑** stops the recording and sends
  the draft followed by it, so a click on Send no longer leaves the microphone
  recording. **Send automatically** is removed, and ⌘D (Ctrl+D) toggles
  dictation in the editor. While an agent works, one button stops it, or queues
  or sends your text, and Esc stops it. See
  [voice dictation](docs/chat-context.md#voice-dictation).
- Dictate on iOS 26 and later with Apple's newer on-device transcriber, which
  punctuates by itself and handles long messages better. A language's model
  downloads in the background, and that dictation uses the previous recognizer.
  See [Mobile app](docs/mobile.md).
- Show a routine run in a bot's conversation as one line with the routine's
  title, time and schedule, with **Instructions** to unfold the prompt, and show
  messages between bots with their sender and recipient, rendered as Markdown,
  folded when long, with **Open bot**.
- Draw diagrams with Mermaid 12 and its new dark look. The ELK layout library it
  bundles (EPL-2.0) is listed in the third-party notices.
- Show compressed swap on the **Server** page apart from **System** memory, and
  mark an environment whose processes were ended for lack of memory with a
  warning in its row and in the sidebar. It needs a bot server on this version
  and a server with cgroup v2.
- The bot gateway database moves to schema 18 to keep bot moves and routine run
  conversations. Older gateways cannot open it, so back up the gateway volume
  before updating the server. See
  [compatibility](docs/bot-fleet.md#compatibility).

### Fixed

- The model picker opens at once on the last lists and shows each account's
  models as soon as they arrive, instead of waiting for every account.
- The model picker lists a Claude model once, not also under its catalog id and
  dated snapshot (`haiku`, `claude-haiku-4-5`, `claude-haiku-4-5-20251001`).
- Searching the model picker matches each word in the model or account name and
  lists the model's own company first: "gemini" shows Google AI before other
  services that offer Gemini.
- Gemini through its OpenAI-compatible endpoint shows model names without the
  `models/` prefix and leaves out image, speech, Live and embedding models.
- **Choose photos** and **Choose a file** in the mobile app open the picker on
  iPhone again instead of doing nothing.
- The mobile app no longer shows **Back online** each time it returns to the
  screen, and shows a reconnection only when it takes more than a moment.
- A Claude conversation whose history was carried into a new session no longer
  fails its first tool call with "No such tool available" before retrying it.
- Dictation on an iPhone whose language and region have no recognizer of their
  own, such as English with the region set to Brazil, no longer says the phone
  can't take dictation in its language: it listens in that language's main
  variant, such as US English.
- **GitHub Copilot** can sign in on the published Linux, macOS, and Windows
  packages again: release builds include the GitHub sign-in configuration they
  were missing. A build without it now says so on the Copilot card instead of
  downloading the Copilot runtime and failing with a generic sign-in error.
- A turn that fails at a provider added with an API key, such as an
  OpenAI-compatible endpoint that runs out of credits, now shows the error in
  the conversation: the provider's name, the HTTP status and the provider's
  message, with keys and tokens masked. Errors that come back without a
  readable message, such as Gemini's, used to leave the response empty. A
  rejected key or exhausted credits now fail on the first request instead of
  being retried, and hovering the red status icon in the sidebar explains it.
- Quitting Maestrly no longer hangs, leaving only its tray icon, while a Claude
  sign-in is waiting for the browser or a pasted code: quitting cancels it.
- A Claude sign-in left unfinished on Windows now gives up after 15 minutes, as
  it already did on macOS and Linux, instead of waiting indefinitely.
- A plugin MCP server that names its publisher's own app, such as Slack in
  OpenAI's catalog, now offers **Sign in** with your own OAuth client from the
  start, or takes your access token under **Edit settings**, sent as
  `Authorization: Bearer`. It used to show only "Token required", with nowhere
  to enter one. Plugins installed before offer the token after the update. See
  [Plugins](docs/plugins.md#mcp-servers-and-sign-in).
- Signing in with your own OAuth client always returns to the same redirect
  URL, `http://127.0.0.1:<port>/callback`, shown with **Copy** in the form and
  under the server, so providers that accept only registered redirect URLs,
  such as Slack, accept it. The port used to change on every sign-in. See
  [Own OAuth client](docs/plugins.md#own-oauth-client).
- A stdio MCP server that stops at once, for example for a missing token, now
  says why: its error, with its environment values masked, reaches the model
  and, in a bot environment on a current server and image, the **Test** button
  of **Tools**. It used to say only "Connection closed".
- A bot told to sign in to an MCP server now points to its environment's
  settings in the app instead of **Settings → Maestrly Chat → Tools** on this
  computer, names **Plugins** for a plugin's server, and asks for a new token
  when the server rejected the one it has.
- Resume Claude, Cursor and GitHub Copilot sessions across turns. They were
  discarded and the whole transcript was resent as text on almost every turn,
  which spent many more tokens than needed. Each existing conversation rebuilds
  its session once on its next turn, then resumes normally.
- Sign in to Claude on Linux: the page now opens in your browser and the card
  has a field for the authorization code, instead of waiting forever for a code
  that had nowhere to be entered. See [Claude](docs/claude.md#sign-in).
- Choosing a Google AI model no longer starts dozens of sessions that stayed
  alive until Maestrly quit and froze the model picker. On macOS and Linux its
  sign-in opens in your browser, and the card shows the link with **Copy link**
  and **Open in browser**.
- Show **context unknown** in the context meter for Google AI and Cursor when
  the runtime reports no measurement, instead of a few hundred tokens of
  transcript. Google AI shows its measured context when the server sends it.
- Sign in to Google AI, Claude, Codex or Grok from the **Accounts** tab of a
  workspaces host through its environment. It used to open the page on the
  server, or call back to a port of this computer that nothing listened on.
- Open the **Code** tab of a cloud workspaces chat behind a reverse proxy such as
  Tailscale Serve, where the editor's Explorer kept loading. The desktop app and
  the workspaces environment image both need this version.
- Render web pages in the Browser tab with the white background of other
  browsers instead of black, which made dark text on pages without a background
  unreadable.
- Show a multi-line command exactly in the approval prompt, in the desktop app,
  the bot views and the mobile app, instead of its segments joined on one
  truncated line.
- Polish provider copy: lists no longer name only some subscriptions, the
  composer hint says Ctrl+V on Linux and Windows, ChatGPT plans show a name
  instead of the raw code, and the Codex and Google AI runtime cards show
  "Latest version" before the first install, then the version to be installed
  with its estimated size.
- Start the Linux `.deb` on a minimal desktop: it now depends on the ALSA and
  GBM libraries it needs, and failed with `libasound.so.2` missing.
- Quit without a confirmation unless an agent, a terminal command or a
  background command is running. Closing the session, shutting down and
  `SIGTERM` never ask, and a failed load of the main window no longer aborts
  startup.
- Wrap long links and words in bot conversations instead of giving them a
  horizontal scrollbar.

## [0.20.0] - 2026-10-16

### Added

- Plugins: install Codex, Claude Code and Agent Plugins plugins from Git in
  **Settings → Maestrly Chat → Plugins**. Their skills, MCP servers, commands,
  agents and hooks work the same with every model; plugins that depend on one
  product, such as ChatGPT app connectors, are counted apart with the reason.
  Plugins belong to the host: this computer, each workspaces environment of a
  server, and each bot environment, which can bring one from this computer.
  See [Plugins](docs/plugins.md).
- MCP servers that use OAuth can keep several signed-in accounts, each with
  where it applies; the model names the account in each call. Servers that do
  not register apps automatically, such as Google's, sign in with your own
  OAuth client. See [Plugins](docs/plugins.md#several-accounts).
- See the phones and computers paired with your bot server, and remove one you
  lost, in **Settings → Bot server → Paired devices** on a computer and
  **Settings → Paired devices** in the mobile app. Update the bot server to use
  it. See [Mobile app](docs/mobile.md#unpair-and-revoke).
- The mobile app shows the chats of any of the server's workspaces
  environments: choose one under the server's name in the menu, start a
  stopped one from there, and a chat notification opens its chat on its own
  environment. See [Mobile app](docs/mobile.md).
- Interactive answers run on the phone, in an isolated web view. Sending a
  message or opening a page from one always asks first. See
  [interactive answers](docs/chat-context.md#interactive-answers).
- Files a bot shares show in the mobile app: videos play in the conversation,
  and any other file downloads and opens the share sheet.
- **Allow everything in this chat** on a chat's permission request in the
  mobile app gives the chat full access after the same warning as its setup,
  and the setup pill shows when a chat has full access or approves for you.
- Free what a conversation leaves behind. Deleting or archiving it ends the
  processes its terminals and `bash` commands left running, such as a server
  started in the background, and deleting it removes the temporary files its
  tools wrote. Only what Maestrly can show the conversation started is touched;
  tools and caches shared by the machine never are. See
  [processes a conversation leaves running](docs/local-data.md#processes-a-conversation-leaves-running)
  and [temporary files](docs/local-data.md#temporary-files-of-a-conversation).
- Edit your last message in the mobile app while no turn runs and nothing waits
  to be sent. The edit keeps the message's attachments and removes the reply
  and everything after it, as on the desktop. Editing a chat's message needs
  Maestrly updated on the computer or server that hosts it. See
  [Mobile app](docs/mobile.md).
- Search a conversation in the mobile app from its header: matches ignore case
  and accents, are highlighted and stepped through, and older messages load
  when the ones on screen run out.

### Changed

- **Settings › Maestrly Chat › Accounts** lists every account in one compact
  list grouped by provider, with its status and usage, and shows the selected
  account's details beside it. Search the list, show only the accounts that need
  attention or are near a usage limit, and connect subscriptions or API keys
  from **Add account**. Providers you have not connected appear under
  **Available to connect**. Each account shows its provider's logo.
- The ChatGPT Web Companion is no longer marked experimental. Its settings show
  the active sessions first, each with its own **End session**, followed by
  the setup steps.
- Open the mobile app with the Maestrly intro. The first open plays the whole
  animation, later opens show the logo briefly, and Reduce Motion shows it
  still. The app icon, splash and in-app logo now match the official logo,
  which they drew without the two inner feet of the M.
- The mobile message field grows with the text up to 40% of the screen, then
  scrolls, and shrinks again when you delete text. A turn's tools, reasoning
  and earlier text fold into one collapsible block, as on the desktop, instead
  of a list that keeps stretching.
- Settings fill the window beside the icon rail, with the sidebar panel out of
  the way. Choose a tab on the rail, or the sidebar toggle, to leave Settings
  and show that panel again.
- **Settings › Maestrly Chat › Models & agents** is grouped by purpose:
  Conversation, Background tasks, Memory and Subagents. Every model shows as a
  chip with its provider, effort and Fast, and picking one saves it at once, so
  the tab has no Save buttons left. An **In use** summary lists the models the
  settings run, and subagent fallbacks read as a chain.
- Remove the list of messages between bots from the Server page. Messages
  between bots still appear in each bot's conversation.

### Fixed

- In the mobile app on iOS, the content of setup sheets no longer slides under
  their Back and Done buttons, and the chat setup screen opens at its title.
- The mobile app offers a button back to the latest message once a conversation
  is scrolled away from it, and sending a message puts the keyboard away.
- Closing a browser tab or conversation shortly after an agent navigated or
  reloaded its browser no longer shows an "Object has been destroyed" error
  dialog.
- Make **Open** on a started-conversation card, and the origin link of a message
  from another conversation, open the conversation in a chat of a remote
  workspaces host. They did nothing before.

## [0.19.0] - 2026-10-15

### Added

- Review a project conversation's changes, or a plan, once instead of in a loop.
  **Review** in the conversation header (or `/code-review`) and **Review plan**
  in the Plan tab open a review room: three read-only reviewers for code, or two
  for plans, investigate in parallel, a verifier confirms or discards each
  finding, and you decide on them one at a time before they go to the agent as
  one message. **Check the fixes** then verifies what was sent. The review holds
  the conversation until the hand-off, and an open review is lost if the app
  closes first. See [code and plan reviews](docs/chat-context.md#code-and-plan-reviews).
- Run several workspaces environments on one server, one per scope of your work
  (for example personal and each company), so their accounts, keys, site
  sign-ins, Git and cloud credentials never mix. Each has its own Docker network,
  its own folder on the server, a name and a color in the sidebar's machine
  switcher, and optional CPU limit and stop when idle. Update the bot server to
  use it. See [several scopes on one server](docs/remote-workspaces.md#several-scopes-on-one-server).
- Move a conversation between this computer and a remote workspaces host, either
  way, from **Move to** in its menu. It keeps its history, attachments, notes,
  unpushed commits and uncommitted changes; the destination clones the project
  when it does not have it, and the source keeps the branch and a backup. A move
  that stops halfway can be continued or undone. See
  [remote workspaces](docs/remote-workspaces.md#move-a-conversation).
- Maestrly for iOS and Android. Pair a phone with your bot server by scanning
  the QR code in **Settings → Bot server → Pair a phone**, then follow and
  direct your bots and the chats and workspaces of the server's workspaces
  environment: read conversations as they stream, send messages, photos and
  files, dictate, approve requests, answer questions and plans, change models,
  modes and skills, compact, and open the pages agents publish. Messages sent
  offline wait on the phone. See [Mobile app](docs/mobile.md).
- Push notifications on paired phones when a bot or chat needs you, finishes a
  turn or a routine, or fails, chosen by category in the app. The bot server
  sends them through Expo's push service with only the bot's name or chat's
  title and a fixed phrase; set `MAESTRLY_GATEWAY_PUSH=off` to send none. See
  [Notifications](docs/mobile.md#notifications).
- Any paired device can create pairing codes for other devices, at most five
  unused at once.
- Give each conversation on a server's workspaces environment its own Linux
  computer. Open the **Computer** tab to watch it or take control while the
  agent keeps working; its `computer_*` tools use the same computer. A computer
  is given back a minute after nobody uses it and its programs are closed; a
  server runs up to eight at a time. Update the desktop app and the bot server,
  and restart the workspaces environments onto the new image. See
  [remote workspaces](docs/remote-workspaces.md#computer).
- Show the red dot of a conversation that needs you on every computer paired
  with the same host, and clear it everywhere once you open the conversation. A
  reload or a reconnection no longer drops a dot you have not read.

### Changed

- A workspaces environment created before moves to a network of its own the
  next time it restarts, and keeps the server's whole workspaces folder until
  you give it a folder of its own on its page.
- The bot gateway database moves to schema 14 to keep each phone's push token
  and notification choices. Older gateways cannot open it, so back up the
  gateway volume before updating the server. See
  [compatibility](docs/bot-fleet.md#compatibility).
- The Browser tab of conversations on a server's workspaces environment now
  streams as video, which keeps scrolling smooth and clicks quick on slow links,
  such as Tailscale Funnel. It falls back to still pictures on servers without
  video. See [remote workspaces](docs/remote-workspaces.md#browser).

### Fixed

- Make the tool shortcuts work in conversations on a server's workspaces
  environment. Their tools, the streamed browser included, now open in pop-ups
  and floating windows, from the shortcuts and the drawer's buttons, as they do
  for conversations of this computer. The Computer tab stays in the drawer.
- Keep the browser of a conversation on a server from staying on "Connecting to
  the browser on the server…" when its stream answered faster than its start.

### Removed

- **Breaking:** remove the paired review loop (a reviewer conversation
  alternating with the executor) and the ChatGPT Web review loop, replaced by
  the review room. ChatGPT Web loses its `start_review_loop`,
  `submit_review_fix`, `wait_review_fix`, `finish_review_loop` and
  `discover_frontend_previews` tools: refresh ChatGPT's tool list to continue.
  Messages from earlier loops stay readable.

## [0.18.0] - 2026-10-14

### Added

- Let the model search the web with a `web_search` tool, in every runtime.
  **Settings → Tools → Web search** picks automatic selection, Tavily, Brave,
  your ChatGPT subscription or DuckDuckGo (no key), or turns it off. Queries go
  to the provider you pick. See [chat context](docs/chat-context.md).
- Get answers with interactive interfaces. The model can write HTML, CSS and
  JavaScript that render in an isolated frame in chats, projects and bot
  conversations, and can preview an interface before showing it. Turn
  **Interactive answers** off in Settings → Tools, or in a bot environment's
  preferences. See [interactive answers](docs/chat-context.md#interactive-answers).
- Publish artifacts from chats on a server's workspaces environment, with
  nothing to set up: they go to the server that runs the chat. **Open** on their
  cards, and the agent's `artifact_open`, open the page in your computer's
  browser. Update the bot server to use it. See
  [remote workspaces](docs/remote-workspaces.md#use-it).

### Changed

- Stream the bots' screens as H.264 video instead of VNC. Screens stay
  responsive on slow or distant links, such as Tailscale Funnel: the bot server
  sends each viewer only what its link carries and adapts the quality and frame
  rate to it. Clipboard text crosses as UTF-8, so accents and emoji copy both
  ways. Update the desktop app and the bot server, and restart each environment
  onto the new image, to open its screens. See
  [screens of a bot](docs/bot-fleet.md#screens-of-a-bot).
- Make standalone chats and bots answer in a conversational voice that matches
  yours, instead of the terse style used for coding work. Project conversations
  are unchanged, and existing conversations start a fresh provider session on
  their next message.

### Fixed

- Make automatic compaction fail less: summary calls get more time and retries,
  and compaction, including `/compact`, reuses the summary prepared in the
  background instead of summarizing the whole history again.
- Make menus, selects, popovers and other floating surfaces opaque, so the
  content behind them no longer shows through.
- Keep a conversation hidden from the sidebar while its deletion runs, instead
  of showing it again until the deletion ends. Deleting several conversations
  now continues past a failure.

## [0.17.0] - 2026-10-13

### Added

- Let the agents of different conversations read, wait for and message each
  other. Ask a conversation to open another agent and bring its result back, send
  a follow-up to a conversation it started, or let a conversation report back to
  the one that gave it work. The first message to an unrelated conversation needs
  your confirmation, and turns the agents start stop after three exchanges
  without you. See
  [talking to other conversations](docs/chat-context.md#talking-to-other-conversations).
- Edit your last message to a bot with **Edit and resend**, as in desktop chats.
  The bot's reply and everything after it are removed. The edited text runs as a
  new turn and keeps the message's attachments. Editing is available while the
  bot is idle with nothing queued. Update the desktop app, the bot server and the
  bot environment to use it. See
  [bot conversation controls](docs/bot-fleet.md#bot-conversation-controls).
- Play videos that bots share (MP4, M4V, WebM, and MOV) in the conversation.
  The file card shows the first frame and the duration, and opens a player with
  speed, volume, full screen, and keyboard shortcuts. **Download** still saves
  the file. Formats the app cannot decode keep only the download.
- Follow a bot file's download: its card shows progress, speed, and the time
  left, and **Cancel** stops it and removes the partial file. Leaving the chat
  keeps the same transfer, and a system notification says when it finishes or
  fails. See [send and download files](docs/bot-fleet.md#send-and-download-files).
- Let a bot environment rotate between its Claude or Codex accounts when one
  reaches its usage limit. **Automatic account rotation** appears in the
  environment's **Accounts** tab once it has two accounts of the same kind.
  Update the bot server and restart the environment on the new image to use it.
  See [configure an environment from the app](docs/bot-fleet.md#configure-an-environment-from-the-app).
- Get address suggestions in the drawer browser from your history, open tabs,
  and Google search suggestions, with inline completion of frequent sites.
  Cmd/Ctrl+T opens a tab and Cmd/Ctrl+W closes the active one, without closing
  the window. Typed text that is not an address, local host, or IP address is
  sent to Google's suggestion service without cookies. History stays on this
  computer and **Clear browsing data** deletes it. See
  [drawer browser history](docs/local-data.md#drawer-browser-history).

### Changed

- Ask the agent to start other conversations in your own words, for example
  "send another agent to review this". When the message does not ask for them
  in so many words, the chat asks you to confirm with **Start** or **Don't
  start** instead of refusing; "don't open conversations" is still respected.
  See [starting conversations by asking the agent](docs/chat-context.md#by-asking-the-agent).
- Redesign the sidebar around an icon rail for Chats, Workspaces, and Bots,
  with Artifacts, Usage, Settings, and Help at its bottom. Collapsing the
  sidebar keeps the rail. With a remote workspaces server, the list shows one
  machine at a time, with a switcher that says what each machine is doing.
  **Show archived** moves to the list's **⋯** menu.
- When every account of a bot has reached its usage limit, the bot waits until
  the first account is expected back, checking at least every 10 minutes,
  instead of retrying every few seconds. The conversation says when it will try
  again, and other start failures back off up to 5 minutes.
- Address bar entries such as `localhost:3000` and local IP addresses open over
  HTTP instead of becoming a search.

### Fixed

- Show a confirmation the agent needs while a tool runs, such as creating a
  public GitHub repository, as soon as it is asked in an open conversation
  instead of only after switching back to it.
- Use a Claude or Codex subscription account again as soon as its usage limit
  resets and it answers, instead of treating it as exhausted until you
  refreshed it in Settings. Account failover now also covers Codex subagents of
  other runtimes, review loops, and background and bot compaction.
- Keep a bot's answered question in place in its transcript instead of at the
  end of the turn.
- Stop showing a bot's recalled memories as a downloadable attachment of your
  message.
- Keep a bot environment's screen responsive when its browsers download files:
  downloads go straight to the environment's `~/Downloads` instead of opening
  save dialogs that blocked input. Restart the environment on the new image to
  apply it.

### Removed

- **Breaking:** remove the Kanban platform: the web dashboard, the API server,
  the headless runner, and their `client-sdk` and `runner-core` packages.
  Desktop no longer offers **Settings → Platform**, the desktop executor, the
  workspace link to a Kanban project, the `board_*` and `get_linked_kanban`
  tools, the GPT Web **Linked Kanban** access, or web project chats. On first
  launch, the desktop deletes the stored platform connections, credentials,
  links and executor settings, and removes the executor's login item.
  Conversations that were projected from the web remain as ordinary local
  chats. Paired ChatGPT Web conversations ask to be paired again once, because
  their access no longer includes the Kanban.

## [0.16.0] - 2026-10-12

### Added

- Experimental: run your chats and workspaces on your bot server. **Set up
  workspaces on this server** on the server page starts a second Maestrly there
  for them, in an environment of its own that holds no bots. The sidebar lists
  the chats and workspaces of this computer and of the server side by side, and
  conversations on the server keep working while this computer sleeps or is
  off. In the drawer, **Terminal**, **Plan**, **Review**, and **Notes** run on
  the server; **Files** browses, previews, uploads, and downloads with a
  resumable queue; **Browser** shows the agent's browser live and lets you use
  it; and **Code** opens VS Code running on the server. Chats on the server use
  the server's own accounts and memory, chosen in **Settings of** and **Memories
  of**. The server and this app must run the same version, so use **Update
  bots** after updating the app. Several computers paired with one server see the
  same chats and workspaces, and workspaces of one server are not isolated from
  each other. See [Remote workspaces and chats](docs/remote-workspaces.md).

### Changed

- The bot gateway database moves to schema 11 to tell environments that run bots
  from the one that hosts workspaces. Older gateways cannot open it, so back up
  the gateway volume before updating the server. See
  [compatibility](docs/bot-fleet.md#compatibility).
- Update Electron to 44.7.0 and refresh the app's minor and patch dependencies.

### Fixed

- Wait for a bot's new browser tab to be ready before a tool drives it, so the
  first navigation of a conversation is not replaced by the tab's empty start
  page.
- Keep Mermaid diagram labels from being clipped in chats when line spacing or
  font size changes.

## [0.15.0] - 2026-10-08

### Added

- Create or clone a project directly from a chat and start development in it.
  Choose a Projects folder in Settings → Execution; GitHub search and repository
  creation use your signed-in GitHub CLI. New GitHub repositories are private
  by default, and public publication requires confirmation. See
  [creating or cloning a project](docs/chat-context.md#creating-or-cloning-the-project-first).
- Search a bot conversation with Cmd/Ctrl+F, step through matches with Enter
  or Shift+Enter, and close search with Esc. Search includes older transcript
  pages and opens folded activity containing a match.
- Let a bot of your bot server start and follow development conversations in the
  projects of your computers. Each computer gives the bot access on its own, in
  the bot's **Settings → This computer**, choosing the projects, models, actions
  and approval ceiling, and lists the other computers with access so you can
  remove them. Calls reach a computer only through the event stream it keeps open
  to the server, and fail at once when it is offline. Update the desktop app, the
  bot server and the bot environment to use it. See
  [work in the projects of your computers](docs/bot-fleet.md#work-in-the-projects-of-your-computers).

### Changed

- Place the activity line after the agent's text and cards, and keep its latest
  text visible while it works. Tool screenshots stay in their details unless
  the agent explicitly shares them; shared screenshots and generated images
  remain visible in the conversation.
- Open bot conversations at the end and offer a go-to-bottom button after
  scrolling up. Following new messages resumes when you return to the end.

### Fixed

- Preserve an unsent bot message when switching conversations, and keep a sent
  message visible while the bot prepares its turn.
- Refresh a bot's context window after changing its model, so its context meter
  and compaction use the selected model's limits.
- Keep the embedded VS Code memory snapshot files out of project Git status,
  including main checkouts, and write snapshots only when the app requests one.
- Update the image library bundled with the local AI runtime to sharp 0.35.5,
  which fixes a vulnerability in its SVG renderer (GHSA-wq5f-xc86-pv6w), and the
  MCP SDK copy used by the Claude runtime to 1.31.0 (GHSA-6qxp-vccf-f47h). The app
  installs the updated local AI runtime from its own package, without network
  access.
- Save an environment's settings when Cmd/Ctrl+S is pressed right after an
  edit. The shortcut could arrive before the settings panel registered the
  change and was then ignored, leaving the edit unsaved.

### Removed

- **Breaking:** remove the connection for external agents such as Grok Bot and
  other MCP clients; use [Maestrly bots](docs/bot-fleet.md) instead. Desktop no
  longer offers **Settings → Bots** or its `/mcp/bots` endpoint, and the server
  no longer serves `/mcp`, connectors, delegated tasks, or their web pages.
  Conversations such an agent created remain, with their bot badge marked
  revoked, and become yours to write in. Upgrading revokes the connections the
  agents had on this computer and deletes the OAuth clients registered for them.

## [0.14.1] - 2026-10-04

### Fixed

- Wait for active artifact queries before cleaning up storage from earlier
  versions, and let new queries wait until that cleanup finishes. This prevents
  the local host from reopening during removal and reporting that it stopped
  after artifacts were moved to the bot server.

## [0.14.0] - 2026-10-04

### Changed

- **Breaking:** artifacts are hosted only on the bot server. Without a paired
  server, agents ask you to connect one instead of publishing on this computer,
  and **Settings → Artifacts** offers an artifact-only server setup. Artifacts
  that earlier versions hosted on this computer no longer open until you move
  them to the server, with their IDs, versions, comments, and previews, or
  delete them; shared ones become private. See
  [artifacts from earlier versions](docs/artifacts.md#artifacts-from-earlier-versions).
- Give each bot one Linux desktop with its Maestrly browser, terminal, files,
  and other programs together. A dock opens its browser, running shells, and
  home folder; browser logins remain shared by the environment. Update the bot
  environment to use the unified desktop; older images keep separate Browser
  and Apps screens. See [bot screens](docs/bot-fleet.md#screens-of-a-bot).
- Show the bot's conversation beside its computer, and the environment's
  overview beside its screen, with resizable panels and a narrow-window switch.
  Bot and environment settings use tabs and keep unsaved changes together in
  one save bar.
- Enable Maestrly tools by default, with separate controls for Terminal,
  Browser, Notes, Memory, Conversation history, Debugger, Artifacts, and Kanban
  in Settings and each conversation. Existing explicit opt-outs are preserved.
- Move server, runner, gateway, and bot containers to Node.js 24 and update
  dependencies. Contributors now need Node.js 24.11 or later within Node.js 24.

### Added

- Send a development plan from a standalone chat to a registered project
  workspace on an explicit request, choosing a new branch and its base while
  preserving model, effort, and Fast settings. Retries reuse the same destination
  conversation. Ask chats keep their read-only permissions.
- Open standalone chats, workspace agents, and bot conversations in independent
  windows. Live responses, drafts, attachments, and queued messages stay with
  the conversation when you move it out or return it to the app. See
  [separate chat windows](docs/chat-context.md#separate-chat-windows).
- Share a personal memory collection across standalone chats and providers,
  with search, editing, archive, export, and recall controls. Optional automatic
  saving starts off; project and bot memories remain separate. Memory stays in
  this computer's application profile. See
  [personal memory](docs/chat-context.md#personal-memory-in-chats).
- Attach PDFs and UTF-8 text or code files to bot messages, and download files
  generated by bots to Downloads without overwriting existing files. Downloaded
  copies remain available across navigation and restarts, with Show in folder.
- Manage an environment's accounts, models, skills, tools and MCP servers,
  runtime components, and preferences from the desktop app. The settings are
  shared by its bots; update the gateway and restart the environment on the new
  image to use them. See
  [environment settings](docs/bot-fleet.md#configure-an-environment-from-the-app).
- The bot server's own port now also serves the artifact viewer, so one route
  to the server, such as Tailscale Serve, reaches bots and artifacts. See
  [reach the server from another device](docs/artifacts.md#reach-the-server-from-another-device).
- Clicking outside the artifact details panel closes it.

### Fixed

- Retry Claude turns that have not yet produced output when another process
  is refreshing the same account's OAuth token, instead of signing out the
  account and interrupting its other conversations. Model and usage discovery
  also retry this temporary contention.

## [0.13.0] - 2026-10-01

### Added

- Connect Google AI Pro or Ultra accounts through Google's official Antigravity
  ACP server and use its Gemini models in chat, Maestro, subagents, and bot
  environments. The runtime downloads on first sign-in; accounts and bot
  sign-ins remain separate. See [Google AI](docs/antigravity.md).
- Check, update, or roll back the Antigravity runtime in Components. Bots update
  installed runtimes automatically and switch existing processes when the
  environment is idle. Failed updates keep the current version and account data.
- Host artifacts on a paired bot server so shared pages stay available while
  your computer sleeps. Choose where desktop conversations publish, control
  publication per bot, and browse both hosts in the Artifacts center. Existing
  servers and migrated bots start with artifact hosting/publication off.
- Install an artifact-only server with just the gateway image; creating the
  first bot downloads its runtime later. Installer updates add the artifact
  viewer port, with a separate SSH tunnel for VPS setups. Public addresses and
  Tailscale access remain manual. See [server artifacts](docs/artifacts.md#hosting).

## [0.12.0] - 2026-09-30

### Added

- Dictate messages locally with whisper.cpp in chat and bot composers. Send
  transcriptions automatically or review them first, choose the language, and
  hold the microphone button to record. Recordings without speech are discarded.
- Experimental: cap a bot's context window in its compaction settings, including
  the shared environment default, to bound context use and cost.
- Agents can publish web pages as artifacts, such as prototypes, reports, and
  dashboards, with Maestrly tools on. Each change becomes a new version.
  **Artifacts**, in the sidebar, shows every artifact with a preview of its page,
  its versions, and the conversation it came from; pages open in an isolated
  frame. See [Artifacts](docs/artifacts.md).
- Share an artifact with other people: personal links that show every device
  that joins, access requests you approve, or a link for anyone with an optional
  access code and expiry. You can revoke a device, a person, or every session,
  and the sidebar counts new activity. Sharing needs a public address that you
  provide, such as Tailscale Serve. See
  [Sharing](docs/artifacts.md#sharing).
- People who can open a shared artifact can comment on a passage or a spot of the
  page. Comments appear as pins on the page, with previews, conversations
  beside them, and a list; the viewer's top bar also gains version steps, page
  widths, and full screen. You read, answer, and resolve comments in
  **Artifacts**, agents can read and answer them with Maestrly tools, and **Send
  to conversation** puts the open comments in the conversation's message box.
  See [Comments](docs/artifacts.md#comments).
- Experimental: see a bot's reasoning in its conversation, like in chats, once
  its bot server and environment are updated. Older bot servers and computers
  keep working without it.
- Choose how conversations show agent activity in **Settings → Appearance &
  sound → Agent activity**: **Compact** (the default) or **Expanded**, which
  shows every reasoning block and tool card as before.
- Experimental: see when bots can be updated and update them in one click with
  **Update bots**. Maestrly updates the bot server it installed, then each
  environment restarts on the new image once none of its bots is working,
  waiting for you, or under your control, even while your computer is off. An
  environment's view shows what its update waits for and offers **Update now**
  and **Cancel update**.
- Experimental: bots update Claude Code and Codex on their own, without
  waiting for a Maestrly release. Each environment checks npm every six hours,
  tests a new release before using it, never interrupts a turn in progress,
  and never goes below the version its image ships. A bot's **Settings →
  Components** shows the versions and offers manual checks; servers can turn
  automatic checks off with `MAESTRLY_GATEWAY_BOT_RUNTIME_UPDATES=off`.
- Experimental: an environment's view shows the Claude Code and Codex versions
  its bots run, where each comes from, an installed version still waiting for
  work in progress to end, and **Check for updates**.

### Changed

- Require macOS 13 or later. Apps on macOS 12 are not offered this update.
- Fold the reasoning, commands, searches, and other tool steps behind each
  answer into one activity line in chats, workspaces, subagent transcripts, and
  bot conversations. While the agent works, the line shows its current step;
  afterwards it summarizes what it did, including steps that failed or that you
  denied. Open it to see every step and its details. The answer, questions,
  plans, subagents, published artifacts, generated images, and tool screenshots
  stay in view.

### Fixed

- Share plain-text clipboard contents while controlling a bot or environment
  screen, preserve Caps Lock, and show the bot's pointer on its screen.
- Keep subagent cards visible outside the compact activity line, and show bots'
  to-do lists without offering desktop-only tools inside bot environments.
- Let bots use new Claude models such as Opus 5.5: the bot image now ships
  Claude Code 2.1.285, so bots see these models as the desktop app does,
  including the extra high effort, instead of a reduced context window and a
  request to update Claude Code on every turn.
- Close only the open list, not the whole dialog, when pressing Escape in a
  searchable dropdown such as the environment choice when creating a bot.
- Never move a bot server back to an older version when another computer
  already updated it past this app.

## [0.11.0] - 2026-09-28

### Added

- Experimental: run remote bots as separate Maestrly desktops in Docker, on this
  computer or on your own Linux server, with their own screens, browser, model
  accounts, and files. Bots on a server keep working while your computer is off.
- Set up the bot server from Settings → Bot server: Maestrly installs it on this
  computer's Docker or on an Ubuntu or Debian VPS over SSH, pairs this computer,
  and updates the server to the app's version. Bots reach only the public
  internet unless you let them reach private networks.
- Group up to eight bots in an environment that shares one desktop, home folder,
  and set of model accounts, skills, MCP servers, and site logins.
- Pair your computer with a bot gateway you manage, manage bots from the Bots
  sidebar, watch or take control of a bot's screen, and answer its questions and
  approval requests from Awaiting you.
- Add model accounts to an environment or bring them from your computer,
  schedule routines on the server, allow selected bots to exchange bounded
  messages, and review their activity.
- See the screenshots and images a bot's tools produce in its conversation, and
  send it images from your computer by attaching, pasting, or dropping them.
- Choose a bot's reasoning effort, fast mode, and access from its composer,
  dictate messages with the microphone, and follow its context use and
  estimated cost; its model list follows the models you enabled for its
  account.
- Hear an alert when a bot finishes or fails what you asked, or needs you.
- Split the sidebar into Chats, Workspaces, and Bots tabs.
- Recall relevant memories for each message in project conversations with
  memory; a chip under the message opens the recalled memories. Turn it off in
  Settings → Chat → Memory.
- Save memories from conversations in the background with a memory model you
  choose, and consolidate overlapping automatic memories. Saving starts off.
- Let agents search and read their own conversation history.

### Changed

- Encrypt MCP connection details (URLs, headers, commands, arguments, and
  environment values) at rest when secure storage is available. Earlier
  versions cannot read them: after a downgrade, set up those MCP servers again.
- Open and continue long conversations faster.

### Fixed

- Deliver browser and desktop screenshots to GPT-6 models on ChatGPT
  subscriptions when they call tools from code.
- Remove the temporary directory of a Codex runtime check on Windows instead
  of leaving it behind.

## [0.10.0] - 2026-09-26

### Added

- Attach PDF files to chat messages. Models that read PDFs receive the
  document; other runtimes receive text extracted locally.
- Click a PDF in a sent message to open it in the system's PDF viewer.
- Drag files onto the chat composer to attach them.

### Fixed

- Delete a conversation's attached images and PDFs when the conversation is
  deleted, instead of leaving them in the application profile.

## [0.9.3] - 2026-09-24

### Added

- Send requested tasks to new conversations in isolated worktrees, and hand
  approved plans to new Standard conversations.

### Fixed

- Run independent subagent tasks in parallel for Claude and Codex conversations.

## [0.9.2] - 2026-09-23

### Fixed

- Ignore malformed or incomplete task-list tool input in task cards instead of
  interrupting the chat interface.

## [0.9.1] - 2026-09-23

### Added

- Update the Codex runtime without waiting for a Maestrly release. Settings ›
  Maestrly Chat › Components checks the latest official stable release, tests
  its compatibility before switching, keeps the previous version for rollback,
  and can install updates automatically when enabled. Open conversations keep
  their current version until Maestrly restarts.

### Fixed

- Update the integrated Codex runtime to 0.155.1 so connected accounts can
  discover GPT-6 Sol and GPT-6 Luna from the provider catalog.
- Wait for the native macOS updater to finish preparing a downloaded update
  before offering the restart, and keep Maestrly running with a retryable error
  if the installer does not take over shutdown.

## [0.9.0] - 2026-09-22

### Added

- Connect a personal bot, such as a Grok bot, to the native conversations on
  your own desktop through an MCP endpoint the application serves itself, with
  no server, database or relay, and no organization, project, board, card or
  runner involved.
- Turn that endpoint on in Settings, choosing the local address it binds to and
  the public HTTPS address the bot dials; it is off until you enable it, and it
  answers only requests that arrive under that address.
- Approve or deny every bot authorization on the desktop itself, grant access
  per bot and workspace, and revoke it at any time; a bot only ever sees the
  conversations it created itself.
- Give every bot conversation a fresh, exclusive worktree, and resume that same
  worktree when the bot continues the conversation.
- Show bot conversations in the sidebar with a badge naming the bot, and let
  the person pause one so every bot instruction is refused until they resume it.
- Choose how far each bot goes before it asks you — request approval, approve
  for me, or full access — when you approve its request and later on its card;
  the bot is offered only the modes at or under that ceiling, and plan
  approvals always stay with you.
- Release a bot conversation for your own messages, after a confirmation that
  says what it means: the bot keeps the conversation and is not told what you
  write, so ask it to read the conversation again when that matters. Only one
  turn runs at a time, a bot instruction waits for the turn you started, and a
  bot can neither cancel nor steer it. Blocking your messages again closes the
  composer without interrupting anything, and pausing the bot still hands the
  whole conversation back to you.
- Let a bot read a conversation of its own back page by page, so it can pick up
  what you wrote in it; it reads public message text alone, never reasoning,
  tool work, attachments or any other conversation.

### Fixed

- Keep the composer showing the account, model, reasoning effort, fast mode,
  permission mode and behavior mode a conversation will actually run with when
  something other than you changes them — a bot configuring its conversation, a
  delegated stage, or a provider failover — instead of the previous values until
  the conversation is reopened.

## [0.8.0] - 2026-09-20

### Added

- Add standalone chats with private persistent files, isolated permissions,
  provider support, and sidebar lifecycle controls outside project workspaces.
- Add native Cursor subscription support across chat, Maestro, subagents, image
  interpretation, desktop execution, and account-isolated sessions.
- Add optional incremental background compaction with persistent checkpoints,
  resume, cancellation, retry controls, and provider-specific configuration.
- Add in-app update discovery and installation through GitHub Releases on
  macOS, Windows, and AppImage, with release notifications for Debian packages.
- Delegate development work to an external agent (for example a Grok Bot
  routine) through an authenticated MCP endpoint, with per-project and
  per-action grants the owner controls and can revoke at any time.
- Choose the account, model, reasoning effort, fast mode and execution mode for
  each stage of a delegated task, and change them while it runs; an effort is
  never translated between providers.
- Follow a delegated task to delivery: independent review bound to the exact
  code revision, required checks, artifacts, commit, push, pull request and
  merge, plus follow-up rounds when checks fail or changes are requested.
- Notify an external routine with a signed, at-least-once callback instead of
  polling, and manage connectors, delegations and OAuth consent in the web
  interface.

### Changed

- Redesign Kanban card and column-agent dialogs with responsive layouts,
  clearer configuration, contextual prompts, and concurrent agent execution.
- Replace the fixed drawer tool strip with searchable, reorderable, persistent
  tabs stored per conversation.
- Update compatible minor and patch dependencies across all workspaces.

### Fixed

- Keep messages visible and queued correctly during compaction, align portable
  Codex recovery with resolved context settings, and recover short turns whose
  terminal events are lost.
- Repair legacy databases during startup so workspace removal succeeds, while
  preventing unrelated UI updates from interrupting live chat subscriptions.

## [0.7.0] - 2026-09-16

### Added

- Preserve the complete available conversation when switching models or
  providers, compacting before dispatch when transport limits require it.
- Block model transfers that remain oversized or whose required compaction
  fails, avoiding silent context truncation.

### Fixed

- Restore Kanban project chat tool execution for Claude and avoid repeating
  project context after the first message.

## [0.6.1] - 2026-09-15

### Fixed

- Stream live context-window usage for Codex/Astra and Claude instead of
  showing stale measurements.
- Show compaction progress and failures, with staged retries that reuse
  successfully completed work.

## [0.6.0] - 2026-09-13

### Added

- Give project chat scoped control over boards, columns, cards, comments, and
  column automations, with versioned and idempotent mutations.
- Refresh board and open-card details in web clients through live server events
  without overwriting in-progress drafts.

### Fixed

- Use a properly sized macOS template icon for the menu bar, removing the white
  square while preserving platform-specific colored icons elsewhere.

## [0.5.0] - 2026-09-13

### Added

- Link desktop workspaces and conversations to Kanban projects and boards, with
  scoped read and write tools for local agents, Maestro, and GPT Web.
- Enforce project permissions, resource versions, idempotency, and audit
  attribution for agent-driven board mutations.

### Changed

- Replace model-specific harness branching with versioned declarative profiles
  shared across providers, prompts, sessions, subagents, and live controls.

### Fixed

- Hide the paired review loop badge after the loop reaches a terminal state.

## [0.4.3] - 2026-09-13

### Fixed

- Compile internal workspace packages before creating desktop installers, fixing
  the missing module error on startup in v0.4.2.
- Reject desktop packages that omit compiled workspace entry points.

## [0.4.2] - 2026-09-12

### Fixed

- Use a Debian-safe package name and the desktop workspace artifact paths in
  native release builds.
- Validate native packages before tagging without launching packaged GUI apps
  in hosted runner sessions.

## [0.4.1] - 2026-09-12

### Fixed

- Restore native packaging and packaged smoke commands used by the release
  workflow after the monorepo workspace migration.

## [0.4.0] - 2026-09-12

### Added

- Multi-tenant Kanban platform with audited execution, project chat, scoped
  permissions, OAuth Device Flow, and self-hosting support.
- Opus 5 behavior profile across Claude, Copilot, subagents, resumes, and review
  executions.

### Fixed

- Shut down delayed Codex processes reliably on Windows.
- Accept ephemeral Claude sessions in paired review loops and release the split
  view when a loop reaches a terminal state.

## [0.3.0] - 2026-09-09

### Added

- Ordered Claude subscription account rotation for chat, subagents, summaries,
  and image interpretation, with configurable fallback accounts.

### Fixed

- Preserve conversation context and completed tool results when switching
  subscription accounts after usage limits are reached.
- Make GPT account failover transparent and preserve physical account ownership.
- Harden archive extraction and web text parsing.

### Changed

- Update compatible dependencies and development tools.

## [0.2.0] - 2026-09-07

### Added

- GPT-6 Astra support for OpenAI API and ChatGPT subscription sessions, with
  conversation continuity and context compaction.
- Mid-turn text steering and live reasoning updates for subscription runtimes
  that support them.
