# Google AI subscription (Antigravity)

Maestrly's desktop chat can use a Google AI Pro or Ultra plan through Google's
official Antigravity ACP server (version 1.2.1 or a newer validated release). In
**Settings › Maestrly Chat › Accounts**, choose **Add account**, pick
**Google AI**, and choose **Sign in with Google**. The first sign-in downloads
the server; then complete Google's sign-in in your browser and choose a Gemini
model in the conversation model picker. On macOS and Linux, Maestrly opens
Google's page in your default browser and also shows the link with **Copy link**
and **Open in browser** while it waits, in case no browser opened. Google rejects
this sign-in in embedded browsers, so finish it in a regular browser on the same
computer. To add another Google account with its
own label, choose **Add account** again, or **Connect another Google AI account**
in an account's **⋯** menu. An eligible Google AI plan and an internet connection
are required.

Google AI is available for chat, Maestro, subagent profiles, and the desktop
executor's provider selection, and bot environments. The model list comes from the
Antigravity server, which offers Gemini models only; variants that differ only by
thinking level appear as one model with Low, Medium, or High effort. When the
server reports them (version 1.4.0 does), the account shows its plan name and
the remaining weekly quota of each model group, read through the server's
`/usage` command without a model turn; older versions show neither. The server
does not report per-turn token usage or reasoning text, so Maestrly shows
neither for this provider.

The server cannot close a session, and each open session keeps a helper process
running until the server stops. Maestrly therefore reads the model list, plan,
and quota through a single session per server process, and validates a chosen
model against that list instead of opening another session.

## Runtime

The server is downloaded on first sign-in and stored in the selected profile's
application data. It supports macOS arm64/x64, Linux arm64/x64, and Windows
arm64/x64. Neither the desktop installer nor the bot image includes the server.

In **Settings → Components → Google Antigravity ACP server**, use **Check for
updates**, **Update to v…**, or **Go back to v…**. Desktop checks for new releases
and lets you decide when to install; **Update automatically** is optional. Bots
enable automatic updates by default after the first installation. Checks run
about a minute after startup and every six hours in packaged builds and bots;
ordinary development builds stay manual.

Maestrly reads the official ACP registry's version metadata and downloads only
canonical Google HTTPS archives. Google does not publish archive checksums.
The built-in reference version has measured SHA-256 pins; a newer version is
trusted through Google's HTTPS download origin, then its digest is recorded
after layout and ACP compatibility checks pass. That recorded digest protects
subsequent repairs and offline verification; it is not a Google signature.
Downloads have size limits and cannot redirect when establishing a new digest.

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
the Google page in your computer's browser. The app relays the callback to the
environment's loopback listener. Cancel stops preparation or sign-in and cleans
up an account slot created for that attempt. If the callback port is occupied on
your computer, close the other sign-in and retry; this provider has no device-code
fallback. All bots in that environment can use its connected accounts.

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
endpoint that requires a per-session token. Every tool call goes through
Maestrly's permission prompts, plan and ask modes, and conversation controls. The
server only receives automatic approval for calls to that endpoint; other
permission requests are rejected, except for the image tool described below.

## Image generation

With **Image generation** on (**Settings › Maestrly Chat › Tools**), a Google AI
account can draw the images of the `generate_image` tool with Google's Gemini
image model, for conversations on any model. **Generator** chooses who draws:

- **Automatic** (default) uses ChatGPT first, then Google AI. Conversations on
  Google AI draw with their own account first, then ChatGPT.
- **ChatGPT** or **Google AI (Gemini)** uses only that subscription; the tool is
  not offered while it is not connected.

When Google AI draws, a Flash model receives the request in a separate session
that has no Maestrly tools and enables only the server's built-in image tool.
Maestrly approves that tool's first call once and rejects any other. The session
is closed as soon as the image arrives, and its files, including the server's
copy of the image, are deleted. Images use the plan's quota and, like the rest of
this provider, report no token usage. The image tool was validated with server
1.4.0; if an older server does not offer it, the tool reports that Google AI did
not generate an image.

The server always runs in an app-owned working directory, never in your
project, so project files such as `.agents/hooks.json` cannot run commands
through it. The project directory is passed to the model in its instructions and
used by Maestrly's tools. Because the server ignores project rule files, the
first message of each Antigravity session carries the project's instructions
(`AGENTS.md` or `CLAUDE.md`), the conversation's pinned memory, and the skill and
subagent catalogs; the date and git branch come with every message. A change to
the memory section (a personal chat refreshes it on every message, a project
chat after a compaction) does not start a new session: the next message carries
the current memory section instead. Changes to the instructions or the tool list
do start a new session.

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

The server cannot close a session, so each one keeps a helper process
(`localharness`, 40–100 MB) running until the server exits. Once a server has
opened 24 sessions (conversations, subagents, summary stages, searches and
images all count), new requests start a fresh server and the old one stops when
the requests still running on it finish; conversations resume their sessions on
the new server. A server that runs out of memory stalls, and the stall drops
every open session at once (`Harness process exited unexpectedly (WS close
code 1011)`). The server reports that loss as the turn's text; Maestrly treats
it as an error, never as the answer. A conversation turn ends with that error,
keeping what it already wrote, and the next message starts a fresh session; the
turn is not retried because its tools may already have run. A summary stage
retries once in a fresh session, and so does a subagent if none of its tools
had started.

When Google's API rejects a model call (for example `400 INVALID_ARGUMENT`,
"Request contains an invalid argument."), the server may retry it and then
sends only Google's message as the turn's last text. Maestrly recognizes that
message when nothing follows it and ends the turn with an error that names the
status, instead of showing it as the answer. A model that writes the same words
and keeps going is not affected. The next message starts a fresh session.

The first prompt also carries every tool's description and schema. Over a budget
of 96 KB, Maestrly lists MCP tools with a one-line summary, then app tools if
that is not enough; core, skill and delegation tools keep their schemas. The
model fetches the full entries with `get_tool_schemas`, and a call to a
summarized tool with invalid arguments returns that tool's schema. Subagents get
the same treatment. When the instructions and tool list alone already exceed the
limit, Maestrly stops with that cause instead of compacting the history.

## Credentials and local data

Each Google account gets its own app-owned home directory in the profile, created
with owner-only permissions. The Antigravity server keeps its Google sign-in in a
file in that directory, not in the OS secure store. Maestrly reads only the
`project_id` field of that file to tell accounts apart; it never reads, logs, or
copies the tokens. The plan name the server reports is kept in
`maestrly-account.json` in the same directory. Do not copy these files into
project files or commit them.

Signing out deletes the account's home, including its sign-in and the server's
session files, while keeping Maestrly's chat history. Deleting a conversation
also deletes its Antigravity session. Resetting local data signs out every Google
account. See [Local data](local-data.md) before moving or resetting a profile.

Model access, authentication errors, rate limits, and service availability are
governed by Google. If access fails, check the provider status and sign in again.
The Antigravity server has its own terms; see
[Third-party notices](../THIRD_PARTY_NOTICES.md).
