# Google AI subscription (Antigravity)

Maestrly's desktop chat can use a Google AI Pro or Ultra plan through Google's
official Antigravity CLI (`antigravity acp --process-per-session`, version 1.5.29
or a newer validated release). In **Settings › Maestrly Chat › Accounts**, choose
**Add account**, pick **Google AI**, and choose **Sign in with Google**. The first
sign-in downloads the CLI. Complete Google's sign-in in a regular browser.
Maestrly opens the page locally and shows the link in the account card. If
the browser is on another computer, copy the link there. Paste the authorization
code or the full `https://antigravity.google/oauth-callback?…` URL into the
same card and submit it. Keep the code private. Choose a model in the
conversation model picker after the account connects.

To add another Google account with its own label,
choose **Add account** again, or **Connect another Google AI account** in an
account's **⋯** menu. An eligible Google AI plan and an internet connection are
required.

Google AI is available for chat, Maestro, subagent profiles, the desktop
executor's provider selection, and bot environments. The model list comes from
the Antigravity CLI (including Gemini, Claude, and GPT models available on the
account); variants that differ only by thinking level appear as one model with
Low, Medium, High, or XHigh effort. The account shows its plan name and the
remaining weekly and five-hour quota of each model group, read through the CLI's
`/usage` command (`antigravity -p "/usage" --output-format json`) without opening
an ACP session or consuming a model turn. Per-turn token usage, context occupancy,
and reasoning text are reported directly by the CLI.

Each ACP session runs in its own worker process (`--process-per-session`) and is
torn down explicitly with `session/close` when a disposable session finishes or a
live session is dropped.

## Runtime

The CLI binary is downloaded on first sign-in and stored in the selected
profile's application data. It supports macOS arm64/x64, Linux arm64/x64, and
Windows arm64/x64. Neither the desktop installer nor the bot image includes the
binary.

In **Settings → Components → Google Antigravity ACP server**, use **Check for
updates**, **Update to v…**, or **Go back to v…**. Desktop checks for new releases
and lets you decide when to install; **Update automatically** is optional. Bots
enable automatic updates by default after the first installation. Checks run
about a minute after startup and every six hours in packaged builds and bots;
ordinary development builds stay manual.

Maestrly reads Google's official Antigravity CLI auto-updater manifests, verifies
canonical `storage.googleapis.com/antigravity-public/antigravity-cli/` artifact
URLs and Google's published SHA-512 digests, extracts the binary, and validates
it with a credential-free `antigravity acp --process-per-session` handshake
before activating it. For releases newer than 1.5.29 it also checks that
`login --no-browser` prints an allowed Google OAuth URL and prompts for a code,
then closes the input without signing in. Downloads have size limits and verified SHA-512 integrity,
and accepted versions support offline verification and rollback.

Failed updates keep the current version. Existing conversations retain their
running process. Restart Desktop to move those conversations to the new version;
bots switch once all bots in the environment are idle, including background
compaction. Updates preserve account homes and sign-in. Versions below the
build's reference version are never selected, and rollback or compatibility
failures prevent automatic retries of the rejected version.

## Bot environments

When creating a bot in a new environment, select a connected Google AI account
in the account setup list and complete the Google sign-in card after the
environment starts. You can also choose **Sign in with Google AI (Antigravity)**
in an existing environment's **Settings → Accounts** section, or reconnect an existing slot.
Use matching desktop, gateway, and bot-image releases that support Google AI.

This starts a separate Google session in the environment; it does not transfer
the computer's credential. First-time setup downloads the runtime before opening
the Google page in your computer's browser. With CLI 1.5.32 and newer, paste
the code or full callback URL into the sign-in dialog. With CLI 1.5.29, Maestrly
relays a loopback callback when available. If the CLI opens a local onboarding
page instead, Maestrly switches to the same code prompt.
If the callback port is occupied on your computer, close the other sign-in and retry.
Cancel stops preparation or sign-in and cleans up an account slot created
for that attempt. All bots in that environment can use its connected accounts.

The environment's **Settings → Components** section shows its ACP version, a pending
version while work still uses the old process, and update status. **Check for
updates** discovers releases; **Update** installs one explicitly. Scheduled
automatic installation follows the runtime's preference. The settings page also exposes installation, manual updates,
rollback when available, and the automatic-update preference. Older environments
retain the original runtime summary in Overview until updated. The server setting
`MAESTRLY_GATEWAY_BOT_RUNTIME_UPDATES=off` disables scheduled checks. See
[Bot fleet](bot-fleet.md) for server setup and environment updates.

## Tools and permissions

Antigravity's own tools, including file reading, are disabled. The model works
through Maestrly's tools, served to the Antigravity server by a loopback-only MCP
endpoint that requires a per-session token. Maestrly checks each call against
the current turn's tools and permission policy. Dedicated image generation and
web search sessions have their own restricted profiles.

Switching between Ask, Plan, Agent, Design and Maestro keeps the conversation's
ACP session and its native history. Changing permissions between ask, auto and
full also keeps the session. The model sees a stable catalog across these
switches. Maestrly sends the full mode guidance and enabled tool list when a
session starts or resumes and whenever the guidance, permissions or enabled
tools change. Other messages carry a short mode reminder. Ask and Plan still
refuse file changes and commands, even with full permissions. Plan can submit a
plan for review. Ask can hand off work to other conversations under the usual
authorization checks.

Vision-capable Antigravity turns and subagents receive tool images (such as
`browser_screenshot`, `computer_screenshot`, `preview_interface`, and external
MCP image results) directly rather than through the Image Interpreter. Images up
to 10 KiB travel inline in the MCP tool result; larger images — which the
Antigravity server would otherwise offload to disk paths the model cannot open —
are queued into the active turn via a concurrent ACP `session/prompt` before the
tool call finishes. The Image Interpreter only runs when images are disabled for
the turn or as a fallback if mid-turn delivery fails.

### Text result pages

Antigravity CLI 1.5.32 keeps about 9,790 bytes of an oversized text result,
replacing the middle with a notice. For Antigravity turns and subagents,
Maestrly budgets **9,000 bytes** per pageable result, including JSON escaping,
the continuation hint and room for MCP framing. Other runtimes keep their
existing limits.

| Tool | How to continue |
| --- | --- |
| `read` | Repeat with the indicated 1-based line or directory entry `offset`. |
| `grep`, `glob` | Repeat with the indicated 1-based match or path `offset`. Keep the same search arguments. |
| `inspect_subagent`, `mcp_search` name listings | Follow the transcript `cursor` when `hasMore` is true or the listing's zero-based `nextOffset`. |
| `webfetch`, history, notes, memory, plans, skills, conversation reads, logs, artifact results and large schemas | Follow the returned `continue_output` cursor to finish the requested result. |

File and search pages stop at whole rows, up to the requested `limit`. Offsets
assume the files stay unchanged. `grep` marks matching lines clipped at 2,000
characters. Use `read` for the full line. A single oversized row or an already assembled
result can span several parts. Each part prefers a line boundary and marks a
split line explicitly. Follow the `continue_output` hint before any native
next-page cursor. The last part has no further host hint. The host keeps these
snapshots in memory for the active turn only (up to 32 results and 32 MiB
total, oldest evicted first). This avoids repeating a network request or
changing the contents of a history window between parts. An expired cursor
requires requesting the original page again.
A single `read` row over 32 MiB returns a page-store size error.

Commands (`bash`) and external MCP calls keep the CLI's head and tail preview
and file link. Repeating a command can have side effects, and a third-party
tool's pagination contract is unknown. The CLI saves what it received from
Maestrly, so existing command capture limits and spill files still apply.
To inspect the CLI's saved text, pass
the local `file://` URL or absolute path to `read` and follow the offsets.
This works in Ask and Plan as well as Agent and Design when read access is
granted. The file is outside the workspace under the Google AI account home,
so external-directory approval can be required. Unattended policies that
deny external paths still block it. There is no blanket exemption for the
account home, which also holds credentials and other sessions' data.

## Image generation

With **Image generation** on (**Settings › Maestrly Chat › Tools**), a Google AI
account can draw the images of the `generate_image` tool with Google's Gemini
image model, for conversations on any model. **Generator** chooses who draws:

- **Automatic** (default) uses ChatGPT first, then Google AI. Conversations on
  Google AI draw with their own account first, then ChatGPT.
- **ChatGPT** or **Google AI (Gemini)** uses only that subscription; the tool is
  not offered while it is not connected.

When Google AI draws, a Flash model receives the request in a dedicated
`maestrly-image` agent session that has no Maestrly tools and exposes only the
server's built-in image tool (`generate_image`). Maestrly approves that tool's
first call once and rejects any other. The session is closed via `session/close`
as soon as the image arrives, and its files, including the server's copy of the
image, are deleted. Images use the plan's quota and report token usage when
provided by the server.

### Native audio, video, and PDF inputs

Starting with Antigravity CLI `1.5.27`, the ACP `initialize` response advertises
`agentCapabilities.promptCapabilities.audio: true` alongside `image` and
`embeddedContext`. When the connected CLI advertises that capability, Maestrly
delivers user attachments and `read_media` tool results natively over ACP.
[`@file` references](chat-context.md#file-and-folder-references) send only the
path.

- Images use ACP `image` content blocks.
- Audio files (`wav`, `mp3`, `m4a`, `ogg`, `webm`, `flac`) use ACP `audio`
  content blocks.
- Videos (`mp4`, `webm`, `mov`, `mkv`, `avi`) and PDFs within the page limit use
  ACP embedded `resource` blobs with sanitized `file:///<basename>` URIs so
  local storage paths are never sent to the server.
- Tool results carrying images or audio larger than 10 KiB, or any video, are
  delivered mid-turn via ACP steering so the model inspects the original media
  bytes directly. Maestrly waits up to 30 seconds for delivery confirmation.
  This limit applies only to the handoff. If delivery fails, Maestrly tries the
  configured interpreter or tells the model to continue with the information
  available. If the turn ends without a reply after a media result, Maestrly
  shows an error and starts a fresh session on the next turn.

Older installations below `1.5.27` do not advertise `promptCapabilities.audio`
and degrade cleanly to the configured multimodal interpreter or a text notice.

## Session continuity

The server always runs in an app-owned working directory, never in your
project, so project files such as `.agents/hooks.json` cannot run commands
through it. The project directory is passed to the model in its instructions and
used by Maestrly's tools. Because the server ignores project rule files,
Maestrly attaches the project's instructions (`AGENTS.md` or `CLAUDE.md`),
the initial memory section and the host tool catalog through
`_meta.antigravity.systemPrompt.append`. Each turn carries its date, git state
and mode. Changes to Ultra or Maestro guidance refresh the full instructions
for that turn. Skill and subagent catalogs and generated-interface instructions
travel with the first message, on resume and when they change. Changes to
the memory section, app tool switches or generated interfaces take effect
without replaying the conversation.

After a process restart Maestrly resumes a matching session with a fresh
endpoint. A missing session, a different account, a changed history boundary,
changes to the stable instructions (including the workspace path, project
rules or model profile), or a different catalog signature require a new
session. The signature covers tool names, descriptions, schemas and which
tools are deferred. For example, changing the external MCP server directory
can change the signature. Tools within those servers are discovered through
`mcp_search` under the current mode. Older sessions with mode-specific
instructions start fresh once on upgrade.

When a new session imports a long conversation and the prompt exceeds
Antigravity's text limit, Maestrly reduces the imported history in steps when
you send a message. Switching the model does nothing by itself.

1. Older tool outputs become one-line stubs. The three most recent turns, plans,
   to-do lists and questions keep their outputs, and no message text changes.
   This applies only to the text sent to Antigravity: the conversation keeps
   every output, so another model still receives them.
2. If that is not enough, the history is summarized and recent messages follow
   the summary verbatim. When the last answer came from another provider, that
   model writes the summary, because it saw the whole conversation. It is asked
   to keep every decision, constraint and preference you stated. Its usage is
   billed to that model. If it cannot summarize (for example, no quota or a
   signed-out account), Antigravity summarizes in stages that fit its limit. A
   bot's compaction model, when set, is used instead of either.

Once the history is reduced, the model is told that the full history is
available through `history_search` and `history_read`. Summarizing can delay the
first response after switching providers. Your current message is sent in full.
If the prompt still cannot fit, Maestrly stops with an error before sending it;
shorten the message or compact the conversation and retry.

The Antigravity CLI runs with `--process-per-session`, spawning an isolated
worker process for each session and tearing it down when Maestrly calls
`session/close` (which Maestrly sends when dropping, replacing, or deleting a
session, and immediately after one-shot probes, searches, and image generation).
Once a server has opened 24 sessions, new requests still rotate to a fresh
server and the old one stops when active turns finish; conversations resume
their sessions on the new server. If a session worker exits unexpectedly
(`Harness process exited unexpectedly (WS close code 1011)`), the server may
report that loss as the turn's text; Maestrly treats it as an error, never as
the answer. A conversation turn ends with that error, keeping what it already
wrote, and the next message starts a fresh session; the turn is not retried
because its tools may already have run. A summary stage retries once in a fresh
session, and so does a subagent if none of its tools had started.

When Google's API rejects a model call (for example `400 INVALID_ARGUMENT`,
"Request contains an invalid argument."), the server may retry it and then
sends only Google's message as the turn's last text. Maestrly recognizes that
message when nothing follows it and ends the turn with an error that names the
status, instead of showing it as the answer. A model that writes the same words
and keeps going is not affected. The next message starts a fresh session.

Antigravity declares every tool of Maestrly's MCP server to the model with its
description and schema. Past its own budget of about 20,000 tokens it silently
drops the largest declarations, and the model then gets
`unknown tool: "mcp_maestrly_…" — check spelling`. Maestrly therefore declares
up to 45 KB of core, skill and delegation tools and the app tools the model uses
unprompted (memory, history, the plan). The other app tools, `routine_propose`
and `swarm_update` are looked up on demand. If the declarations still exceed
the budget, Maestrly defers MCP tools first, then app tools, then the largest
remaining tools. Deferred tools appear in the session's system prompt as
`<maestrly_tools>`, one line each. The model fetches their schemas with
`get_tool_schemas` and runs them through `call_tool`; each call still shows
under the tool's own name and goes through its own permission check. A call
with invalid arguments returns that tool's schema.

Antigravity compiles each declared schema with Go's regular expressions, and a
single pattern they reject (lookahead, lookbehind, backreferences) fails the
whole session. Declared schemas leave such patterns out; Maestrly still
validates every call against the full schema. Subagents get the same treatment.
When the instructions and tool list alone already exceed the prompt limit,
Maestrly stops with that cause instead of compacting the history.

## Credentials and local data

Each Google account gets its own app-owned home directory in the profile, created
with owner-only permissions. The Antigravity CLI runs with
`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, keeping its Google sign-in in
`.gemini/antigravity-cli/antigravity-oauth-token-unified` on 1.5.32 and newer
or `.gemini/antigravity-cli/antigravity-oauth-token` on older releases.
The unified file takes precedence when both exist. Maestrly reads only the account identifier
(`id_token_email`, falling back to `project_id`) from that file to tell accounts
apart. It never logs or copies the tokens. The plan name the server
reports is kept in `maestrly-account.json` in the same directory. Do not copy
these files into project files or commit them.

Signing out deletes the account's home, including its sign-in and the server's
session files, while keeping Maestrly's chat history. Deleting a conversation
also deletes its Antigravity session. Resetting local data signs out every Google
account. See [Local data](local-data.md) before moving or resetting a profile.

Model access, authentication errors, rate limits, and service availability are
governed by Google. If access fails, check the provider status and sign in again.
The Antigravity server has its own terms; see
[Third-party notices](../THIRD_PARTY_NOTICES.md).
