# Security Model

This document describes the intended security properties of Maestrly App `0.x`.
It is a design model, not a guarantee that the software is free of
vulnerabilities. Report discrepancies privately through
[SECURITY.md](../SECURITY.md).

## Assets and goals

Maestrly App is designed to protect:

- provider API keys, subscription sessions, OAuth tokens, and local capability
  tokens;
- conversations, prompts, generated assets, usage records, notes, memory, and
  project metadata;
- repositories, worktrees, uncommitted changes, terminals, and command output;
- Maestro plans, swarm state, worker results, and permissions;
- browser sessions, configured MCP transports, skills, and external tool results;
- SQLite integrity and recoverable profile migrations; and
- packaged application/runtime provenance and file boundaries.

The primary risks are renderer-to-main privilege escalation, unintended command
or network execution, cross-project disclosure, credential leakage, destructive
filesystem operations, provider-native capability escape, malicious MCP/skill
content, loopback service exposure, and substituted package/runtime assets.

## Assumptions and non-goals

The model assumes the operating-system user account, credential protection,
application files, and running Electron process have not already been
compromised. It does not defend local data from an attacker who can read or
modify the user's profile, inject into the process, replace trusted executables,
control the OS, or approve a dangerous operation as the user.

Maestrly App is a single-user developer workspace. Projects and conversations
are organizational scopes, not multi-tenant security boundaries. It is not a
sandbox for mutually hostile repositories, MCP servers, skills, commands, web
pages, or AI providers. Use separate operating-system accounts or machines when
that isolation is required.

## Trust boundaries

| Boundary | Sensitive input | Primary controls |
| --- | --- | --- |
| React renderer to preload/main | IDs, paths, settings, messages, tool intent | Context isolation, no Node integration, named preload API, schema/main-process validation |
| Main process to SQLite/filesystem | Persisted content, migrations, assets, reset/export operations | Transactions, savepoints, validated paths, recoverable staging, explicit confirmation |
| Main process to Git/terminal | Repositories, arguments, environment, command output | Structured process arguments, project binding, permission broker, lifecycle ownership |
| Main process to embedded browser | URLs, cookies, downloads, site permissions, popups | Separate partition, navigation guards, denied permissions, isolated OAuth surfaces |
| Main process to MCP/skills | Tool schemas, commands, files, remote responses, installed content | Explicit configuration/install, lazy lifecycle, schema validation, permission and project scope |
| Main process to AI providers | Prompt, context, tool results, attachments, account state | User-enabled provider, host-owned tools, permission modes, redaction, bounded context |
| Main process to Local ML | Model/runtime archive and inference payload | Target manifest, critical-file verification, utility process, package checks |
| Loopback clients to local services | Embedded editor requests | Loopback bind, random capability token, session lifecycle, restricted host/path |
| Fleet environment to gateway and other environments | Bot calls, screen input, network traffic, provisioned secrets | Separate container, home volume, keyring and control token per environment; per-bot gateway token; screens streamed only through the authenticated control server; screen tickets and takeover |

## Renderer and IPC boundary

The primary application renderer has `contextIsolation: true` and
`nodeIntegration: false`. It receives named functions through `window.api`.
Sensitive IPC handlers parse renderer input in the main process; renderer-side
validation exists for usability, not authority.

The primary trusted renderer, floating windows, and some tool panels currently
use `sandbox: false` because their preloads and native integrations need Electron
capabilities. This increases the importance of context isolation, navigation
blocking, dependency hygiene, content sanitization, and the narrow preload API.
OAuth popups use sandboxed, isolated sessions with stricter origin and
permission controls.

New renderer APIs should expose one domain operation, not a generic IPC sender,
SQL executor, filesystem primitive, process launcher, or credential accessor.

Interactive answers (`inline-html` blocks) never run in an app page. Each one
is framed from the `maestrly-widget://frame/` scheme with
`sandbox="allow-scripts"` and no `allow-same-origin`: the frame has an opaque
origin and no access to the app, its storage, cookies, IPC or preload. Its page
receives the block through `postMessage` and writes it under its own policy
(`sandbox allow-scripts; default-src 'none'`): scripts may be inline or come
from the artifact CDN allowlist, `connect-src`, `frame-src`, `form-action` and
`object-src` are `'none'`, and images and media load from any `https` URL. That
last point is a deliberate trade-off for showing pictures from the web: a block
can reveal what it writes in those URLs to their hosts. The app's own policy
allows framing only its own pages and that scheme, detached chat windows allow
frame navigation only to that URL, and the permission handler grants the frame
nothing. The host accepts a fixed set of validated messages from the frame
(ready, loaded, size, issue, send, open); an issue is one of a fixed list of
kinds with a short text, shown as plain text under the block. Sending a message
as the person and opening an `http(s)` URL require transient user activation in
the app window, at most once per second. Activation comes from any recent
interaction with that window, not only from a click inside the frame.

The mobile app runs a complete block in a `react-native-webview` of its own: a
separate web process with an opaque `about:blank` origin, incognito, with no
cache, shared or third-party cookies, file access, link previews or new windows.
The page carries the same policy in a `<meta>` element, without `sandbox`, which
only a header can set, so the web view, not the policy, keeps it from the app.
Every navigation but the initial page load is refused; the origin allowlist
passes every address to that check, so none is handed to the system to open.
The block reaches the app only through the web view's message channel, whose
messages are parsed like the desktop frame's. A phone cannot prove that the
person tapped the interface, so sending a message always asks first, showing
it, at most once per second, and opening a page asks first, showing its host;
the app opens only plain `http(s)` addresses without credentials in the
system's browser view. The web preview of the app uses a frame with
`sandbox="allow-scripts"` instead.

The `preview_interface` app tool renders a block for the model before it shows
it. The block runs in the same frame page and policy, framed by a host page in
an offscreen window of the in-memory `genui-previews` session. That window is
sandboxed with context isolation and no Node integration; its session denies
every permission and download, serves only the host and frame pages, and is
cleared after each preview. The window opens no other window and navigates
nowhere else. Previews run one at a time, for at most 15 seconds each, on the
machine that runs the agent (for bots, their environment), which loads the
images and CDN files the block asks for. The model receives the screenshot and
the validated messages of the frame, never data from the app. An answer shows a
preview by naming it (`inline-html preview=<id>`, where the id is a hash of the
HTML); the renderer, or a bot environment building its transcript, replaces the
name with the HTML of a completed preview of the same message.

## Local data and migrations

The main process owns SQLite and applies the application identity before opening
the database. Migrations and backfills are atomic. Recovery closes active
handles before replacement and preserves enough staging/quarantine state to
resume or diagnose an interrupted operation.

Repositories and worktrees are external user assets. Export/reset does not
silently absorb or delete them. Operations that can detach, move, archive, or
delete a conversation use a prepared preview, a short-lived single-use token,
and stale-state checks before confirmation.

Anyone with access to the same OS account may inspect non-encrypted profile and
project data. SQLite is not an encrypted vault. Use filesystem encryption and an
appropriately protected user account for sensitive conversations and source.

## Credentials

Application-managed API keys and integration credentials remain in the main
process. `apps/desktop/src/main/secure-store.ts` stores only `enc:v1:` ciphertext produced by
Electron `safeStorage`. Reads ignore legacy plaintext, and writes return failure
when OS encryption is unavailable instead of falling back to plaintext.
The only exception is E2E mode (`AGENTS_E2E=1`) on Linux: Playwright starts
Electron with Chromium's basic password store, so test runs use Electron's
in-memory key (`setUsePlainTextEncryption`). E2E mode always runs in an isolated
temporary profile and never reads or writes a real one.

Provider CLIs, browser sessions, Git credential helpers, SSH agents, and MCP
servers retain independent credential stores. Maestrly App cannot guarantee
their encryption, expiry, revocation, or provider retention. Renderer state sees
connection presence and sanitized status, not credential values.

The Google Antigravity ACP server is one of these stores. Each Google account
runs its own server process with an app-owned home directory (created with
owner-only permissions) as `HOME` and `GEMINI_HOME`, and the server writes its
OAuth token to a file there. Maestrly reads only the `project_id` field of that
file to identify the account and never uses the token itself. Signing out or
resetting local data deletes the directory.

### Configuring bot environments from a paired device

The environment settings API is an explicit set of validated owner operations
under `/v1/environments/:eid/settings/`. It requires both gateway and running
image support for `environment-settings-v1`, uses the existing paired-device
and control-token boundary, and adds no public instance port. A bot's gateway
token cannot call these administrator routes. Reads and writes always identify
the environment; they cannot fall back to the controller's local profile.

Settings responses contain opaque revisions. Substitutive edits and removals
compare those revisions before changing data, including changes made by local
settings or imports. Encrypted detail writes invalidate the same revisions.
MCP URL/command/argument values and header/environment values remain protected;
responses expose only presence, key names, and a sanitized HTTP host. Omitted
replacements preserve stored secrets; removal is explicit. Credential-bearing
writes require secure storage and preserve the previous configuration on failure.

MCP connection diagnostics can start a configured stdio process or connect to its
HTTP endpoint inside the environment. They list tools without executing them,
use an isolated connection with a deadline, deduplicate concurrent diagnostics
of one revision, and allow at most four active diagnostics. Reconfiguring a
server retires its pooled connection after existing calls finish. Maestrly
reads a stdio server's error output while it runs and keeps only its last
16 KiB. When the server fails to start, the connection error carries a few of
those lines, with the server's environment values, its arguments other than
bare flag names, and common token shapes masked; a diagnostic returns that
summary only to a desktop that asks for it (`mcp-test-detail`). Global skill
editing accepts a managed skill name and bounded Markdown, never a caller's
filesystem path. Writes validate containment, reject unsafe symlinks, preserve
bundled resources, and replace the manifest atomically.


Every paired device can configure every environment and bot on its gateway.
Selected stored credentials flow from the desktop app's main process through the gateway
to the environment, whose bots all use them; provisioning does not retrieve
stored secrets. The picker receives names, IDs, hosts and warnings, and account
lists include only a last-four-character API-key hint. Stored secrets are not
exposed to the renderer or recorded in logs, activity or gateway idempotency
records. Import requests are not stored in the idempotency table.

Successful additions and updates through provisioning, and subscription, skill
and MCP removals, record `bot_configured` activity on the environment with the
paired device's name and counts only, also when a desktop app from before environments
configures one of its bots. Unchanged imports and interactive logins do not
create this activity; the existing API-key removal route does not create it
either. Copilot and Cursor imports share the same credential between your computer and
the environment. Codex, Claude, Grok and Google AI sign in to separate sessions in the
environment. Accounts and MCP imports are refused when secure storage is
unavailable in the environment.

Sign-in pages must use HTTPS. Codex uses `auth.openai.com`, Claude uses
`claude.com`, `claude.ai` or `platform.claude.com`, Grok uses `x.ai` or its
subdomains, and Google AI uses Google OAuth on `accounts.google.com`.
Google's redirect must be `https://antigravity.google/oauth-callback` or a
loopback callback. In the manual flow the authorization code or callback URL
goes through the gateway to the waiting CLI's standard input. Maestrly discards
the CLI's echo and does not log or store the answer.
The desktop app's callback relay binds only to loopback, accepts the
attempt's exact callback path and closes on completion, cancellation or expiry.
It never renders bot-provided content and redirects only to allowed provider
origins; other responses use the desktop app's own completion or failure page. Codex
local success redirects are followed inside the environment, keeping tokens in
those URLs there.

MCP URLs, headers, commands, arguments and environment values are encrypted at
rest when secure storage is available, on both your computer and the bot environment. General
desktop MCP configuration retains an inline fallback when secure storage is
unavailable or a secure write fails; unreadable encrypted entries are never
connected. See [MCP storage](local-data.md#mcp-configuration) and the
[fleet security boundary](bot-fleet.md#security-and-data).

## Commands, files, and Git

Terminals and agent tools can modify source, run executables, and contact the
network. Permission modes map user intent to read-only, workspace-write, or
full-access behavior where the provider supports it. Tool implementations also
validate project scope and command/file arguments.

Codex subscription threads start read-only. Every turn sets its own sandbox,
approval policy and execution environment. Ask and Plan select no execution
environment and refuse native command, file and permission escalation requests.
This also blocks input to a native terminal opened in an earlier turn. Maestrly
checks dynamic and local MCP tools against the active turn before execution.
Ask retains its authorized conversation handoffs and Plan can submit a plan.
Agent with Ask or Auto permissions keeps native patch editing and routes shell
commands through the Maestrly permission broker.

The Ask **permission** routes web searches through the host broker in every
behavior mode. With Auto or Full permission, Ask **mode** can use Codex native
search under the same conditions as Agent. Disabling search in settings removes
both routes. Remote chats, tool hooks and unattended policies that disallow web
access keep native search disabled.

An "Always allow" answer to a command saves a prefix rule such as `npm test *`.
Before a command is checked against saved rules it is split into the commands it
would run, with the rules of the shell that runs it (`/bin/sh`, or PowerShell on
Windows): chains, pipes, subshells, command and process substitutions, heredoc
bodies that expand, and on PowerShell arguments in parentheses and script
blocks. Every one of them must be allowed. A command whose structure the
splitter cannot read with certainty, such as an unterminated quote, a `case`
statement, or syntax that shells read differently, matches no saved rule: it
asks unless the conversation has full access, and it cannot be saved.

Full-access mode intentionally permits broad local effects and should be used
only for repositories and instructions the user trusts. A model prompt is not a
security boundary. Provider-native tool systems are disabled or constrained in
favor of host-owned tools, but external CLIs and child processes remain part of
the trusted computing base.

Git remote URLs with embedded HTTP credentials, query strings, or fragments are
rejected. Authentication belongs to a configured credential helper or SSH agent.
Tests replace global/system Git configuration so host filters, signing, and line
ending rules cannot change fixtures.

### Closing an orchestra

The host resolves the root and its dispatched descendants from its own journal,
across that host's workspaces only. The renderer can request archive or deletion
and name conversations to keep. It cannot add targets or supply filesystem paths.
The host processes descendants before their parents and reports failures per
conversation. Deleting a parent removes its dispatch links. A kept child retains
its conversation and checkout.

Closing stops the conversation's turn, terminals and owned processes and releases
its views. Archive retains the history and files for restoration. Permanent
deletion also removes conversation data and owned directories. Local checkouts
and worktrees still shared with another conversation stay in place.

The preview is advisory. An `OrchestraClosePreviewEntry` reports uncommitted
changes even in a shared worktree. The panel warns about discarding changes
only when `ownsWorktree` is true. The host checks ownership again for each
deletion. If all conversations sharing a worktree are selected, only the last
one can remove it. Consent to discard changes covers only the worktrees whose
conversation owned them when the close began, which are the ones the panel
listed. A conversation that becomes the last owner during the same close keeps
its changes and is refused.

Before deleting an owned Git worktree, the host checks
for uncommitted changes, including untracked files, and refuses them unless the
person explicitly chose to discard changes. Git-ignored files are outside this
check. The host retains branches with commits unreachable from both the workspace
default branch and every local remote-tracking ref, and reports those branches.
These checks use local Git state without fetching. If the host cannot verify
an owned worktree or branch, it refuses removal.

### Turn snapshots

[Turn snapshots](local-data.md#turn-snapshots) copy whatever the folder holds
that Git does not ignore, including untracked files such as an `.env` file that
is not ignored; they stay in the profile for at most 7 days. They run the `git`
executable with an environment built from scratch: no global or system
configuration, hooks, credential helpers, filters, fsmonitor or attributes from
the project, and line endings kept byte for byte. The project's `.git` is only
read: its index is copied and its objects are reached as alternates.

Undo and redo run in the main process, which validates every request, captures
the folder again, and writes only files the person selected in a review that a
single-use token of five minutes identifies. A file that changed since that
review stops the write. Files are written through a temporary file and renamed;
paths that leave the folder, or whose parent folder is a symbolic link out of
it, are refused, and submodules are never restored.

## Browser, web, and loopback services

The embedded browser is a real network client. Its shared partition denies site
permission requests by default, and application-owned OAuth/preview surfaces
guard popups and navigation. Web content remains untrusted; do not expose preload
capabilities to arbitrary pages.

The embedded VS Code server binds to loopback and uses a random token. The
editor token file receives best-effort owner-only permissions.
The Google Antigravity tool endpoint binds to `127.0.0.1`, rejects non-loopback
`Host` headers, and requires a random bearer token per ACP session; each token
exposes only the tools that session was granted, and every call still passes
Maestrly's permission broker.
These controls reduce accidental local access but do not defend against a fully
compromised process running as the same user.

## Artifacts

Artifacts are active HTML, CSS, and JavaScript written by agents, so the desktop
renders them as untrusted content. They are hosted only on the bot server. The
desktop starts a local artifact host only for what earlier versions published on
this computer, to list, export, move, or delete it; those artifacts never open
in a viewer. That host runs in an Electron utility process that receives only its
configuration and holds no app credentials. It is not a sandbox: it runs as the
same user with full Node.js access, and it isolates crashes and keeps secrets out
of its memory. It listens on an ephemeral `127.0.0.1` port and stops when idle.

Every artifact host refuses requests whose `Host` is neither a loopback name nor
the public address the owner configured, which blocks DNS rebinding. Other
people reach the server's host only through a route the owner runs, such as
Tailscale Serve. Artifact IDs and tokens carry at least 128 random
bits, and tokens are stored as SHA-256 digests. A missing, deleted, private, or
expired artifact, and one that is not shared with whoever asks, answer the same
404, and responses ask crawlers not to index them.

On a bot server, the same host package runs inside the gateway process, sharing
its process authority, and stores data under `/data/artifacts`. The container's
viewer listener binds to `0.0.0.0:4010` so Docker can forward it; installed
setups publish it on host loopback only. This is not a public host bind.
Connections from fleet network clients are refused, with the Docker bridge
gateway exempt so host port forwarding and proxies can reach the viewer.
`anyLoopbackPort` permits loopback Host values on remapped or SSH-forwarded
ports. Non-loopback Host values still require the exact configured public
address allowlist; arbitrary DNS names are not accepted.

The gateway's public port also forwards the viewer's paths (`/a/`, `/c/`,
`/_maestrly/shell/`, and `/robots.txt`) to that listener over the container's
loopback, after applying its fleet network rule to the original client. It keeps
the request's Host, Origin, and cookies, so the host applies the same checks as
on its own port, and limits request bodies to 1 MiB. The target is fixed, never
taken from the request; restarting or disabling hosting cuts requests in
progress, and requests in the meantime are answered as unavailable. The bot API
on that port still refuses any request with an `Origin` header and requires a
device token. Sharing an origin with the viewer gives artifact pages no access to
it: they run with an opaque origin, and the bot API uses bearer tokens, not
cookies.

A whiteboard's canvas is code of the host, built from a pinned Excalidraw
release and served from the gateway image, never from the artifact's files or a
CDN. It runs in the same sandboxed frame with an opaque origin and the same
content policy as a page, and reaches its board only through the viewer shell,
which reads and writes with the viewer's own session. The host validates every
element a canvas sends against the whiteboard schema and size limits, and
accepts it only from someone who may edit: the owner, or the people it is shared
with when the owner allows it (`canEditBoard`), checked on every request. Text
people put on a board is untrusted data for the agent: `whiteboard_read` returns
it after a notice, inside an envelope whose JSON escapes every `<`, and the
results of edits name elements only by ID.

Paired devices use authenticated `/v1/artifacts/admin` and
`/v1/artifacts/upload` RPC endpoints to manage server artifacts. New desktop
publications are stamped with the authenticated device's owner ID. Bots and
workspaces environments use `/internal/v1/artifacts/admin` and
`/internal/v1/artifacts/upload` with their own credentials (for bots, both
server hosting and the bot's publication flag must be on). The gateway enforces
a strict agent method allowlist and overwrites supplied ownership on creation,
while allowing authorized agents to list, read, update, reply to and resolve
comments, read responses, and edit whiteboards across any artifact on the
server. Agents cannot mint owner viewer tickets through the internal API or
administer sharing or deletion.

Moving an earlier local artifact uses three device-only methods: export
returns an artifact's manifest, blob upload stores content under the SHA-256 the
host computes from the bytes, within the file size and storage limits, and import
recreates the artifact under its original ID only when every referenced blob is
present and the manifest passes the normal path, file, version, and thumbnail
checks. Uploaded blobs that no import references are removed when the host
restarts. Import never overwrites a different artifact with the same ID, records
the authenticated device as owner, and carries no
sharing state, people, sessions, or activity, so a moved artifact starts
private. Bots cannot call these methods.

Admin request bodies are limited to 1 MiB and upload bodies to 72 MiB; normal
artifact file and version limits still apply. The database snapshot method is
not exposed over either network API. Server artifacts are excluded from desktop
export and reset. Disabling hosting preserves data, and unpairing does not stop
the server; explicit server removal with data deletion erases it.

The owner signs in with a single-use ticket that the desktop mints, which
expires after 60 seconds and travels in the URL fragment, so it never reaches
server logs or `Referer`. The viewer removes it from the address bar before
using it. The resulting session cookie is `HttpOnly`, `SameSite=Strict`, and
scoped to that artifact's API path. The viewer's API accepts writes only with
the exact origin, a custom header, and a JSON body. The viewer cannot share,
delete, or change access; those actions exist only in the desktop.

Sharing is decided by one rule, checked on every API request and on every content
file: the owner always enters; a private artifact blocks everyone else; an
invited or approved person enters within the invitation's expiry; a guest enters
only through a link that has not expired. Revoking a person deletes them with
their link's digest and their sessions, so nothing of theirs can be presented
again. Revoking a person or making the artifact private therefore takes effect on
the next request, including for content already open.

- **Personal links** carry a 256-bit token in the URL fragment. The viewer
  removes it from the address bar, shows who is being invited, and exchanges it
  for a session only after the visitor confirms, so link scanners and previews
  join nothing. The host stores the token's digest; the desktop keeps the token
  itself encrypted with `safeStorage`, or only in memory when that is
  unavailable, so the owner can copy the link again.
- **Access requests** are tied to the asking browser by a random secret in an
  `HttpOnly`, `SameSite=Strict` cookie scoped to the artifact's API, stored as a
  digest. Approval creates the session when that browser next checks its
  request. Names and messages are length-limited, shown as text, and the owner
  confirms the name.
- **Access codes** are stored with scrypt and a salt of their own. A browser
  waits 15 minutes after five wrong codes, and an artifact accepts 100 attempts
  per hour. Changing the code ends guest sessions.
- **Request limits** apply per host, per artifact, and per session, in memory.
  They do not use client addresses, since requests arrive through a proxy.
- The host stores a coarse device label, never an IP address or a raw user
  agent, and logs no URL, header, or body.

Comments are text written by people outside the app, so they are treated as
untrusted everywhere. The viewer and the desktop render them as plain text,
never as HTML or Markdown, with length limits on bodies, names, and quotes.
Comments are typed, listed, and drawn as pins in the viewer shell, above the
page's frame and never inside it: the frame keeps its opaque origin and cannot
read them. The shell sends the frame only what to find, which is the page's own
text (a quote) or a place in it (an element selector and a point in its box),
with comment IDs; never a name or a comment's text. The frame's script reports
where those are and what the reader selected, and paints the active passage with
the CSS Custom Highlight API without changing the page. In comment mode that
script, which runs before the page's own scripts, keeps clicks from reaching the
page. Messages from the frame are hints: the shell validates and caps them,
shows them as text, and the host checks every anchor again. A viewer sees
whether a comment is its own, never the internal ID of its author. Which
conversations a reader has read is kept in their browser's storage for the
host's origin, which the page's opaque origin cannot reach.

The owner's viewer shows who can open the page (the visibility, the page's link,
people's names and device counts, and how many access requests wait), read-only:
it has no control that changes access.

An agent receives comments only when it asks for them or when the owner chooses
**Send to conversation**, which fills the message box without sending. The
`artifact_comments` result starts with a notice that the comments come from
outside the conversation and are feedback, not instructions, and carries them as
JSON inside an envelope in which every `<` is escaped, so a comment cannot close
it or pose as the host. No comment starts an agent turn by itself, and an agent
can only reply to existing threads and mark threads resolved, never delete
comments.

A page can save one response for the person viewing it. It cannot reach the
host for that: it asks the viewer through `postMessage`, and the viewer checks
the data with the same limits as the host (a JSON object of plain values, at
most 16 levels deep and 32 KiB) and saves it with its own session, so the
response is attributed to that session's person and to nobody the page names.
The page gets back only that person's own response, never a name or anyone
else's response. A guest without a name types one in the viewer first. After
each response the viewer tells the person it was sent, so a page cannot collect
what they type without them seeing it. The owner can turn responses off, and
the offscreen preview neither reads nor saves them. Agents read responses only
through `artifact_responses`, after a notice that they come from outside the
conversation and inside an envelope in which every `<` is escaped; they cannot
delete responses or turn them off, and only the owner deletes them.

Artifact content is served from a separate path carrying an HMAC-signed
capability bound to the session, the artifact, the version, and an expiry of 12
hours. Its responses carry a sandbox Content Security Policy without
`allow-same-origin` or `allow-top-navigation`, so content has an opaque origin
even when opened directly: it cannot read cookies, call the host API, navigate
the viewer, submit forms, or register service workers. The one write it can ask
for, its viewer's response, goes through the viewer as described above. Network
access is limited
to its own files and a fixed allowlist of CDNs. Messages from content to the
viewer are validated, capped, and rendered as text.

For prototype pages that declare `maestrly-design.json`, the viewer reads the
manifest and token declarations on the host within strict size, path, and count
bounds, mounts screen frames under the same capability path and sandbox policy
with a capped pool of live frames, and draws Inspect overlays in the viewer
shell above the frame rather than inside it. In Inspect mode the bridge blocks
page clicks at capture phase and reports bounded component metadata, computed
style values, and token names, which the shell validates and renders as text.
Live token previews construct a stylesheet inside the frame via
`adoptedStyleSheets` after rejecting syntax-breaking characters, unbalanced
quotes or `()`/`[]` delimiters, CSS comments, `!important`, `@import`, and
external or script functions (`url()`, `image-set()`, `src()`, `expression()`),
so previews never mutate the page DOM or trigger network fetches. Saving token
edits directly as a new version and applying a comment's token suggestion are
owner-only viewer API writes that rewrite only the matched custom-property value
spans on a verified base version (with suggestion-apply version summaries
recording only the validated token names, never third-party author names or
proposed values); non-owners with access may attach bounded, server-verified
token suggestions to top-level comments when comments are enabled, and those
suggestions travel inside the same escaped `artifact_comments` envelope as plain
comment data.

After a local publication, and when a listed server version lacks a preview,
the desktop renders the new version for a preview, in
an offscreen window that is never shown. It loads the owner view through a fresh
single-use ticket, like any other opening, so the page runs under the same
sandbox and Content Security Policy. The window uses an in-memory partition of
its own that grants no permission, opens no window, allows no download, and lets
no top-level navigation leave the host. After the capture the desktop ends that
owner session and clears the partition. Only the resulting image reaches the
desktop, which stores it through the host's admin interface after checking its
format and size.

The drawer browser partition is shared with the agent's browser tools, so an
agent browsing there acts with the owner's artifact session. That grants no
more than the artifact tools already do: agents can read and update artifacts on
the server, while the viewer itself has no controls to delete an artifact, share
it, invite people, approve requests, or change who can open it, and no agent
tool exposes those owner actions.

## Bot server access

An installed bot server publishes its gateway only on the Docker host's loopback.
For a VPS, the desktop app forwards a port on `127.0.0.1` through SSH to the
server's loopback port `7443`; a dropped tunnel reconnects. The desktop app pins
the server's SSH host key as a SHA-256 fingerprint on first use and stops the
tunnel if the key changes. A server you manage separately may use private HTTPS,
such as Tailscale Serve.

Pairing codes come from the gateway's `pair` command or from an already paired
device (`POST /v1/pairings`), which the desktop app shows as a QR code for a
phone. Paired devices may have at most five unused codes at once; the command
line is not limited. This adds no authority: every paired device can already
control the whole gateway, and the new device gets exactly that authority. Each
code is one-use, expires after ten minutes, and is stored only as a hash.

Any paired device lists the devices paired with the gateway (`GET /v1/devices`:
name, phone or computer, platform, when it paired and was last active, whether it
gets notifications) and removes another one (`POST /v1/devices/<id>/revoke`), as the
gateway's `devices list` and `devices revoke` commands do. This adds no
authority either: a paired device already controls the whole gateway. A device
cannot remove itself this way; it unpairs with `DELETE /v1/devices/self`.
Removing a device revokes its token, deletes its push registration, and closes
its event streams, bridges and screens.

A computer paired with several gateways holds one device token for each and
keeps their authority apart: a bot's access to this computer's projects is
granted per pairing, so a grant to a bot of one server never reaches the bots of
another, and disconnecting one server ends only the access granted through it.
`GET /v1/meta` announces an installation id (`serverId`), created once with the
gateway's data and readable without a token like the rest of that answer. It
identifies the installation, not a device, and grants nothing: the desktop app
uses it only to refuse pairing one gateway twice under two addresses.

A phone is a paired device with the same authority. It registers for
notifications with its own device token (`/v1/devices/self/push`): the gateway
keeps its Expo push token, language and preferences, deletes them when the
device unpairs or is revoked, and sends notifications through Expo's push
service unless the server sets `MAESTRLY_GATEWAY_PUSH=off`. A notification
carries only the bot's name or the chat's title, a fixed phrase in the phone's
language, and the ids the app needs to open it, never what a bot, chat or person
wrote; Expo and Apple or Google see that much. A phone opens an artifact as its
owner with a single-use ticket it requests with its device token, only through
the server's HTTPS public address, and shows the page in the system's browser
view, outside the app.

VPS setup accepts a password or private key for that job and generates a new
ed25519 key for later access. This key grants root or passwordless `sudo`
authority to the VPS: protect it as you would an administrator credential. The
desktop app stores its private key as ciphertext protected by the OS keyring
when secure storage is available; otherwise it holds the key only in memory.
**Disconnect this computer** removes the local key and attempts to revoke its
tagged public key on the server. If the server is unreachable, revoke that key
in `authorized_keys` yourself. **Remove bot server** also revokes this
computer's key; keys authorized by other computers must be removed separately.

The gateway mounts the Docker socket and can control the Docker engine wherever
it runs, including on this computer. Installer setups default to `public` bot
egress: each environment starts with `NET_ADMIN`, installs network rules in its
own namespace, then runs as uid 1000 without that capability in its bounding
set. The rules reject the Docker host, private, link-local, CGNAT,
remote loopback, multicast and reserved destinations while retaining access to
the fleet Docker network and public internet. IPv6 is guarded when present. If the guard cannot
install its rules, the environment refuses to start. The host firewall is not
changed. The switch in **Settings → Bot servers** selects `open` to allow private
network access; each environment follows the new setting on its next start or
restart. Manual Compose setups default to `open`. This is an outbound network
control, not isolation between bots or environments on the shared fleet network.
Host root or anyone with Docker socket access can change container settings;
`docker exec` into a `public` container defaults to root, so pass `-u 1000` to
act as the bot user.

## Bot environments

A fleet environment is one Linux container running one Maestrly process for up
to eight bots. The environment, not the bot, is the fleet's isolation boundary.
See [environments](bot-fleet.md#environments) for what its bots share.

- **Inside an environment, bots trust each other.** They run as the same Linux
  user with one home folder, one credential store and keyring, and one set of
  accounts, skills and MCP servers. A bot that runs commands can read and modify its neighbours' files,
  conversations, memories, queued inputs, browser profiles and stored
  credentials, operate their displays and programs, and use their gateway
  tokens to call the gateway as them, for example to message a peer or save the
  environment's owner memory. Approval ceilings, **Conversations with other bots** grants, per-bot
  memory spaces, per-bot skills and per-bot displays limit each bot's own tools; they are not a
  security boundary between bots of one environment.
- **A bot's own skills are text it wrote for itself.** They reach only its own
  conversations, and its skill tools change only them, inside its skills folder:
  plain relative paths, no links, size limits, and the injection checks memory
  uses. Shared environment skill folders (`~/.agents/skills`, `~/.claude/skills`,
  `~/.codex/skills`) are guarded in `write`/`edit`, kept read-only while the
  environment runs, and filtered through an owner-authorized allowlist so a bot
  cannot leak new skills globally to sibling bots on disk; only the owner can
  promote a bot's own skill to the environment. A skill can still carry a mistaken
  or harmful procedure the bot learned from untrusted content, so a script of a
  skill runs only through the bot's terminal and its command permissions, every
  change keeps a version, and the bot never deletes a skill. Another bot of the
  environment that runs commands can still read or change those files, as above.
- **Environments are separated** by their own container, home volume, keyring
  and control token, and each bot calls the gateway with its own gateway token.
  The gateway derives a bot's environment from that token, never from the
  request. This separates ordinary activity but is not a hostile-code boundary
  against the Docker host.
- **The network is shared.** Environment containers and the gateway share one
  Docker bridge network. The `public` egress guard does not filter traffic
  between containers: a service a bot starts on a network port can be reached
  from other environments. The gateway's public API refuses fleet-network
  clients, every control-server request needs the environment's control token, and screens
  have no port of their own: each streams through the control server from a screen encoder
  that talks to Maestrly over pipes and starts only while the screen is open.
- **Screens.** Takeover holds exactly one bot, and control of a bot's browser
  area or apps screen requires that device's takeover. The environment, not
  the app, drops a watching connection's input, and a controller's pointer is
  held to its own screen's region of the display. Clipboard text crosses only
  while a controller is connected, CLIPBOARD only, up to 1 MiB each way. The environment screen
  shows only Maestrly's settings, so a paired device can control it without a
  takeover. The browser areas and the environment screen share one display, and
  the gateway allows one control session on it per environment at a time. While
  it lasts, Electron windows outside the controlled screen are disabled for
  native input and cannot request keyboard focus. Opening other bots' browser
  popups or settings leaves the controlled screen focused. If window-manager
  fallback assigns focus to a disabled window, keys are dropped until the owner
  clicks their screen. The shared display has no window-move, resize, maximize
  or cycling bindings; page-driven popup moves stay within the bot's area.
  Bot browser pages answer JavaScript dialogs with their per-tab policy instead
  of opening native windows. Popups suppress native dialogs, including confirmations,
  so they cannot block another screen. Each apps screen is a separate display
  with its own input. A phone opens a bot's screen only where the gateway
  announces `phone-screens`, under the same tickets and takeover as a computer.
  Its WebSocket always sends an `Origin` header, so the phone names that origin
  in the ticket request and `/v1/screen` accepts the upgrade with that one
  origin only; a ticket asked for without one refuses any Origin, as for a
  computer. On the phone the stream is decoded and drawn in a web view of its
  own with no network, cookies, storage or navigation, under a policy that loads
  nothing; its page has an https address in the reserved `.invalid` domain,
  which resolves nowhere, only because WebCodecs needs a secure context; the app holds the ticket and the WebSocket and passes the page only
  frames, and reads from it only taps, scrolls and its view, each checked.
- **Browsers.** Each bot drives a Chromium of its own on its apps screen with
  `browser_*`, with a separate per-bot profile that uses Chromium's basic
  password store, which the keyring does not protect; its cookies and site
  logins are that bot's, though the other bots of the environment can read the
  profile like any of its files. Maestrly controls it through a DevTools pipe
  (`--remote-debugging-pipe`) and opens no debugging port, so no other process of
  the environment, and nothing on the fleet network, can drive it over the
  network. Chromium starts with `--disable-blink-features=AutomationControlled`, so
  `navigator.webdriver` stays false and sites such as Google sign-in do not refuse
  the browser for being automated. A managed policy
  (`CommandLineFlagSecurityWarningsEnabled: false`) hides the warning Chromium shows
  for that flag. Its renderers keep Chromium's own sandbox. On its first start it copies
  the cookies of the environment's built-in browser once. A server that sets
  `MAESTRLY_GATEWAY_BOT_BROWSER=electron` keeps its bots on that built-in
  browser instead, which keeps one set of cookies and site logins for the whole
  environment.
- **Secrets** flow only from your computer through the gateway to the environment and
  are never returned. The gateway keeps each environment's control token and
  keyring password and each bot's gateway token in plaintext in its database;
  host root and anyone who controls the Docker socket can read them.
- **Your computers' projects.** A bot reaches a computer's projects only after
  that computer links it, from the bot's settings on that computer, and only
  within the grants, models and approval ceiling chosen there. Nothing connects
  to the computer: the gateway sends a call only on the event stream that
  computer opened, takes the answer only from it, and fails the call at once
  when that computer is offline. The computer runs each call as the bot's
  conversation tool under its own grants, never approves a permission or a
  plan for it, and never returns a local path or its own id. Whoever controls
  the gateway or a bot of that environment can make calls as that bot, so give
  a bot only the projects you would let it work in. **Full access** is the
  ceiling selected when access is first given, so those calls run commands on
  that computer without asking unless you choose a stricter one. See
  [Work in the projects of your computers](bot-fleet.md#work-in-the-projects-of-your-computers).

## Environment backups

[Backups](bot-fleet.md#back-up-environments) copy whole environments out of the
server, to storage the owner chooses.

- **A backup holds secrets.** It contains the environment's keyring password,
  the model accounts and subscription sign-ins, each bot's browser profile with
  its cookies and saved passwords, and every file of the home folder. Anyone
  with the backup and its recovery key has all of them.
- **Encryption.** Each destination is a restic repository: its data is
  encrypted and authenticated with AES-256 in counter mode and Poly1305, under
  a key derived from the recovery key with scrypt. The storage provider sees
  the repository's size and when it changes, not its contents. The recovery key
  is 160 random bits, generated by the gateway.
- **Where the credentials are.** The gateway keeps the destination's
  credentials (an S3 access key, a Google service account key, or a Google
  Drive token) and the recovery key in plaintext in `gateway.sqlite`, mode
  0600, as it keeps the dictation key: host root and anyone who controls the
  Docker socket can read them. Only one route returns the recovery key, and
  only to a paired device that asks; the gateway logs the device's name, never
  the key. No route returns the destination's credentials. Messages of restic
  and rclone have the destination's secrets and the recovery key replaced
  before they reach logs or devices. The
  desktop app keeps a copy of the recovery key in the operating system's secure
  storage, by destination, and never removes it on its own.
- **The helper, not the environment.** restic runs in a short-lived container
  of the bot image, without capabilities, as the bot user, that mounts the
  environment's home volume (and projects folder) read-only. Only it receives
  the credentials and the key, in its environment variables; the environment's
  own container never does. A restore writes into a new home volume and, for
  a workspaces environment, its own projects folder.
- **Data leaves the server** to the provider chosen: Google, Amazon, or the S3
  service at the endpoint entered, over the fleet network's internet access.
  Google Drive access is limited to the `drive.file` scope: the files the app
  creates, never the rest of the owner's Drive. The sign-in happens in the
  browser of the owner's computer, with PKCE through a loopback address; its
  tokens go from that computer's main process to the gateway, never through a
  window.
- **Recommendations.** Give backups credentials of their own, with only the
  permissions the docs list, on a bucket or folder used for nothing else; turn
  on the bucket's versioning or Object Lock so that a deleted backup can be
  recovered. Keep the recovery key away from the server.
- **Who can delete them.** The server can delete what it backed up, as it must
  to forget old backups: whoever controls the gateway, host root, or the Docker
  socket can use its credentials to delete or encrypt the backups. Versioning or
  Object Lock on the bucket is the protection against that.

## Remote workspaces

A bot server can run several **workspaces environments**, one per scope of the
owner's work: each a container with a full Maestrly, in server mode, that hosts
the owner's chats and workspaces instead of bots. A paired computer drives each
one through a **bridge**: see [remote workspaces](remote-workspaces.md).

- **A paired computer controls the host as a window controls its own
  computer.** Over the bridge, the computer's renderers call the host's IPC
  handlers, the same ones a Maestrly window reaches on its own machine. That
  includes reading and writing the host's files, running commands in its
  terminals, using its model accounts, and changing its settings. Pairing
  already grants authority over every environment of the server, so the bridge
  adds no new principal; it widens what a paired device can do in that one
  environment. Pair only computers you control, and revoke a lost one.
- **The bridge is authenticated by the gateway, not by the host.** A computer
  asks the gateway for a ticket with its device token. The ticket is random,
  bound to the device and the environment, valid for 30 seconds, and spent by
  its first use. The gateway then forwards the WebSocket handshake to the
  environment's control server with the environment's control token, which
  never leaves the gateway and the container, and passes bytes both ways
  without reading them. A device holds at most sixteen bridges. Revoking a
  device discards its tickets and closes its bridges; stopping or archiving
  the environment closes every bridge to it.
- **A phone reaches only the mobile API.** A phone says it is one in its first
  frame and then may call only the versioned `mobile:v1:*` channels
  (`packages/bot-fleet-protocol/src/mobile-bridge.ts`): list, create, open,
  rename and archive chats; send messages and attachments; answer permission
  requests, questions and plans; release a conversation a bot started for the
  owner's own messages or block them again, and pause or resume that bot,
  under the same host checks as a computer; change a chat's model, effort,
  Fast, mode, permission mode, MCP servers and skills; compact; read the
  images of what it was sent; and read the quota usage of the connected
  subscriptions, which names each account by its label and carries an error
  only as a code, never the account's email, plan, credentials or the
  provider's error text. It never calls the host's IPC handlers directly: the
  host runs them on its behalf through a window of its own that the phone
  cannot address, so a phone cannot read files, open terminals, change
  accounts or change settings. A phone does not change the host's language.
  A phone's WebSocket always sends an `Origin` header, which the gateway
  refuses elsewhere: the phone names that origin when it asks for the ticket
  (`phones`), the upgrade may carry that one origin only, and the gateway
  strips it before the host sees the handshake.
- **The host refuses what belongs to a desktop.** For a computer's renderer it
  refuses channels that drive a window, native views, sound, updates, the bot
  fleet client and its installer, and the microphone, and channels whose
  effect is on the host's own desktop: opening a file, a folder, or a PDF in a
  desktop app, native folder dialogs, and exporting or resetting data. The
  list is `apps/desktop/src/shared/host-channels.ts`, and a test checks every
  channel of the preload against it.
- **The host sees only its own folders.** Workspaces are added from the
  environment's home folder and, when the server names a workspaces directory
  (`MAESTRLY_GATEWAY_WORKSPACES_ROOT`; `/srv/maestrly` on a VPS that Maestrly
  set up), from that environment's own subfolder of it, mounted at the same
  path. An environment created before subfolders keeps the whole directory,
  with the subfolders of the others, until the owner moves it to its own; its
  page warns about it. The gateway creates each subfolder through a
  short-lived container with no network, root in it, and only the `CHOWN`,
  `DAC_OVERRIDE`, and `FOWNER` capabilities, running one fixed command on a
  path built from the environment id. The folder browser resolves
  symbolic links before checking a path against those folders. No request can
  mount another directory of the server: mounts are fixed when the container
  is created. The container has no Docker socket and no `sudo`, and runs as
  uid 1000 under the same egress guard and seccomp profile as a bot
  environment. An agent there can still read and change everything in those
  folders, as on any computer it runs on.
- **File transfers take their own route, with the same authority.** Moving
  files between a computer and the host uses the gateway's `host-files` routes
  instead of the bridge. They require the device token, and the gateway passes
  their bodies and answers to the environment's control server, with the
  control token in place of the device's, without reading or keeping them; it
  only bounds how much one request may send. The host reads and writes files
  only inside the folders above, resolving links first, and reads the copies of
  PDF attachments it makes for the computer to open. Revoking the device or
  stopping the environment cuts its transfers as it closes its bridges. On the
  computer, a download is always written to its Downloads folder, or to a
  temporary folder to open it, as the app decides; an upload reads only files the
  person picked in a file dialog or dropped on the window. Each part and each
  whole file is checked with SHA-256 on both ends, which detects corruption, not
  tampering by the server itself.
- **The host's browser is streamed only to a computer's renderer.** The
  channels of the remote browser (`REMOTE_VIEWER_CHANNELS` in
  `apps/desktop/src/shared/host-channels.ts`) run only in server mode and only
  for a renderer that arrived over the bridge; a window of the host itself is
  refused. The host sends the page's frames, cursor, and requests to the one
  renderer that started the stream, under a random stream id that every later
  call must repeat; another renderer that starts one takes it over, and the
  first is told. Input goes to the page through its DevTools session, never to
  the host's display, and only to the page the viewer sees. Each input is
  checked field by field against a fixed shape, and editing commands come from
  a fixed list. The page's `<select>` lists and selected text are read by a
  script in an isolated world that the page cannot see or call, which reports
  only lists the person opened with real input; what it reports is checked
  again as untrusted. While a page is streamed, its file chooser is refused
  instead of opening a dialog on the host. Copying and pasting go through the
  host's clipboard, one operation at a time and bounded in size: the text the
  person pastes becomes the host's clipboard for the page to read, and a copy
  returns the page's text to the computer, which writes it to its own
  clipboard. Other pages of the host can read that clipboard while it holds the
  text.
- **The host's editor stays behind the gateway.** VS Code's serve-web listens
  only on the host's loopback, with a connection token kept in the host's
  profile. A computer reaches it under `/v1/environments/:eid/editor/` of the
  gateway with its device token; the gateway passes requests, WebSockets, and
  cookies to `/v1/editor/` of the environment's control server with the control
  token in place of the device's, bounds how many editor connections a device
  holds, and cuts them when the device is revoked or the environment stops.
  The host drops the caller's credentials and any editor token it sends, and
  adds the real token as the cookie serve-web reads. The workbench page
  receives that token as a cookie too, because VS Code's page sends it in the
  handshake of its own connection; with it alone nothing reaches the editor,
  which answers only on the host's loopback and through the control server. It
  accepts as the editor's origin only a loopback address. It reads that origin
  from `X-Maestrly-Editor-Host` before `X-Forwarded-Host`, because a reverse
  proxy before the gateway (such as Tailscale Serve) replaces
  `X-Forwarded-Host` with its public address. The editor can do on
  the host what its terminal can: it adds no authority. Its channels over the
  bridge (`editor:*`, in `REMOTE_VIEWER_CHANNELS`) open, follow, and restart it,
  only for another computer and only in server mode. The first opening
  downloads VS Code from Microsoft on the host, as the local editor does on a
  computer.
- **The editor's local address is guarded on the computer.** The computer gives
  the editor a loopback origin (`127.0.0.1` and a port), served by a proxy of its
  main process, which other programs of the computer can reach too. The proxy
  passes a request only with a random access cookie it sets in the editor views'
  own session, which pages cannot read (HttpOnly), and only with that origin as
  Host and, when present, Origin. It removes the page's Origin, Referer, and the
  access cookie before adding the device's credentials. Each host's editor views
  use a session of their own, apart from this computer's editor and from other
  hosts.
- **Both ends must run the same version.** The computer's renderer calls the
  host's functions directly, so the host refuses a computer of another app
  version or bridge protocol and says which version it runs. It never
  downgrades itself.
- **Several computers share one host.** Every paired computer sees the same
  conversations, receives the same streams, and can answer the same permission
  requests, questions, and plans. There is no per-computer or per-workspace
  isolation inside a host: use separate environments for work that must stay
  apart.
- **Workspaces environments are kept apart from each other and from bots.**
  Each has its own container, home volume, keyring, browser profile, accounts,
  and server subfolder, and a Docker network of its own that only the gateway
  joins, so one environment cannot reach another's control server, editor, or
  ports. The gateway refuses to place a bot in a workspaces environment. They
  still share the Docker host, its kernel, and the owner's pairing: root on
  the server, or a paired device, reaches all of them. Work that must not
  share a machine at all needs a server of its own.

A development or test build, never a packaged one, also accepts
`MAESTRLY_DEV_DIRECT_HOST`, which connects it straight to a host's control
server with that host's control token.

## Connected computers

The owner's desktops can use each other directly, without a server: see
[Connect your computers](connect-computers.md). Each profile has its own
identity: a random device id, a name, and a self-signed RSA certificate valid
for ten years, whose private key only the OS keyring holds.

- **Sharing is off until the owner turns it on**, in **Settings → Computers**,
  where the setting says what a paired computer can do. While it is on, the
  peer server listens on every network interface on TCP port 7690, or on one
  of the next nine when that port is taken, or exactly on the port from 1024
  to 65535 the owner chose; turning it off closes the server and every
  session on it. Changing the port closes the sessions with a code that
  carries the new port, which the paired computer accepts only over the
  connection pinned to that computer's certificate.
- **A paired computer controls this one as its own window does.** Over the
  bridge it calls this computer's IPC handlers: it reads and writes the files
  of the home folder, runs commands in terminals, uses the profile's model
  accounts, keys, and Git and SSH credentials, and changes its settings, as
  with a [workspaces environment](#remote-workspaces). It never reaches the
  channels of **Settings → Computers** (`peer:*`): it cannot turn sharing on
  or off, rename this computer, pair or remove computers, or read a pairing
  code. Pair only computers you control.
- **Only a code shown on this computer pairs another one.** The asking
  computer must reach this one and the owner must type the 6-digit code that
  only this computer's window shows; the code is never logged and is not in
  the system notification. Both computers run SPAKE2 (RFC 9382) with it, so
  the code never travels and a wrong guess ends the pairing. A code is valid
  for 2 minutes and for one exchange. One pairing runs at a time, at most 5
  pairing requests a minute are taken, and 3 wrong codes within 10 minutes
  pause new pairings for 10 minutes. The confirmations bind both computers'
  certificate fingerprints, so a certificate swapped on the way fails the
  pairing.
- **Each computer gets its own token.** Each one issues a random token to the
  other, sent sealed under the key SPAKE2 derived. The token a computer uses
  stays in its keyring; the computer that issued it keeps only its SHA-256
  hash, compared in constant time over every record.
- **Every later connection pins the certificate.** The bridge, file
  transfers, and the editor run over TLS that accepts only the certificate
  read at pairing, by its SHA-256 fingerprint, and the token travels only
  inside that connection. The certificate is marked as able to sign
  certificates, because Electron accepts a self-signed certificate as its own
  trust anchor only then; the fingerprint stays the pin, so a certificate
  signed by that key for anything else is refused. A computer that answers
  with another certificate is not used and shows **Pair again**. A copied
  token is useless without a network path to the computer, and a stolen
  certificate without the token cannot connect.
- **Requests from web pages are refused.** The peer server refuses any request
  with an `Origin` header. Its only unauthenticated routes are the public
  `hello` (device id, name, operating system, app version, certificate
  fingerprint, and whether it takes a pairing) and the pairing steps.
- **Either computer ends the access at once.** **Remove** deletes the record
  and the token: the other computer's sessions close, its token stops working,
  and it is asked, over the pinned connection with its token, to forget this
  computer too. **Disconnect** closes its sessions and leaves the pairing; the
  other computer does not reconnect on its own. While a computer is connected,
  this one does not go to sleep on its own.
- **Limitations.** Anyone who reaches the port sees the public `hello` and can
  make this computer show a pairing dialog, within the limits above; nothing
  pairs unless the owner types the code. The connection does not hide which
  computers talk to each other, or when, from the network.

## Runners

A computer with **Run jobs for bots** on runs commands that the bots it linked send it: see
[Run heavy jobs on your computers](bot-fleet.md#run-heavy-jobs-on-your-computers).

- **A linked bot can run any command there.** With **Native**, a job runs `/bin/sh` as the signed-in user, at lower
  priority, with no CPU or memory limit, and can read and change everything that user can. With **Container**, it
  runs in a Docker container without `--privileged`, without the Docker socket, with `no-new-privileges`, on Docker's
  default bridge network, and on Linux as the runner user's uid and gid; it reaches only its own folder, its named
  cache volumes, and the network. Neither is a boundary against a bot you do not trust; link only bots you trust.
- **Only the computer links itself.** The gateway accepts `PUT /v1/bots/:id/runner-link` only from the device being
  linked; the app offers it only while runner mode is on. A linked computer receives jobs only while its app runs
  with runner mode on. Any paired device can list or remove links. Jobs start only after the bot's approval ceiling
  lets `runner_submit` through.
- **One job, one runner.** The gateway sends a job to the stream of the device it assigned it to, and accepts that
  job's accept, file, log, output, and finish requests only from that device and only in the states that need them.
  A bot's token reaches only its own jobs. The relay passes bytes through without storing them.
- **Clean environment.** A native job gets only the user's login `PATH`, `HOME`, `LANG`, its own temporary folder,
  `MAESTRLY_JOB_ID`, `MAESTRLY_JOB_DIR`, and the job's variables: none of the app's environment. A container job's
  variables travel in a file readable only by the user, never on a command line. The runner redacts the values of
  the job's variables from the log it sends and the command line it shows.
- **A stopped job stops whole.** Cancelling or timing out a native job signals every process the runner knows as the
  job's: by parent, by process group, and on Linux by the inherited `MAESTRLY_JOB_ID`, each checked by its start time
  so a reused process id is never signalled. A container job is stopped by Docker.
- **Checked files.** The runner checks every input file against the SHA-256 in the manifest before caching it, and
  builds the job folder from copies, so a job never changes the cache. The bot's environment refuses output archives
  with absolute paths, `..`, special files, or links that leave the folder, and never writes through an existing link
  that leads outside it.
- **Per-bot data.** Files and caches are kept per bot and server and are never used by another bot's jobs. When a link
  ends (turned off, removed, the device revoked, or the bot deleted), the bot's jobs there are cancelled and the
  runner deletes its files, caches, volumes, and its recent jobs with their logs.
- **What the gateway keeps.** Links (bot, device, opaque `runnerId`, name, last reported capabilities) and job
  metadata; a job's command, image, and environment variables only until it ends; the last usage sample of a running
  job, in memory only. Never file contents, logs, or conversations. Any paired device can read a job's log: the
  gateway asks the bot's environment for the piece it is asked for and passes it on without keeping it, as paired
  devices already read bots' conversations.

## MCP, skills, and memory

A stdio MCP server is an executable chosen by the user. A remote MCP server is a
network service chosen by the user. Either can return hostile text, request
powerful tool actions, or perform side effects outside Maestrly App's visibility.
Only configure servers and skills from sources you trust.

Maestrly App discovers catalogs lazily, validates tool schemas, and applies its
permission model to host-mediated calls. It cannot constrain independent side
effects performed internally by an MCP executable or remote service after the
connection is authorized.

### MCP OAuth sign-in

A remote MCP server (Streamable HTTP or legacy SSE) can require an OAuth sign-in.
Signing in always starts from Settings, and its interactive part runs on your
computer, whichever host runs the server:

- Your computer's main process asks the server's host for a descriptor: the
  server's name, URL, any scopes or resource indicator a plugin declares, and
  the person's own OAuth client when one is set. The descriptor never carries
  headers, tokens, or commands, and no window can ask for it: on this computer
  and remote hosts it has no preload method, and for a bot environment it is a
  main-process-only operation.
- It discovers the authorization server (RFC 9728 and RFC 8414) before anything
  else. Without dynamic client registration and without an own client, it stops
  before the browser opens and asks for an own client.
- It listens for the authorization response on `127.0.0.1` and accepts only the
  request that carries the expected `state`. The port is random, except with an
  own client: then it is fixed per server (41000 to 41999, derived from the
  server's id), so the redirect URL can be registered with the client's
  provider; when another program holds that port, the sign-in stops before the
  browser opens. It registers a
  public client dynamically, or uses the own client, and uses PKCE (S256). The
  consent page opens in your browser, and only when its URL is HTTPS, or HTTP on
  this computer's loopback: an authorization endpoint with any other scheme or
  host is refused. It may add the standard `prompt=select_account` (another
  account) and `login_hint` (signing an account in again) parameters, and asks
  for `openid email` when the provider lists them, to name the account.
- It exchanges the code for tokens and hands the client registration, tokens,
  discovery results and the account's e-mail to the host, which encrypts them
  through the secure store. Your computer keeps no copy of a remote host's or a
  bot environment's sign-in. The e-mail comes from the unverified `id_token`
  payload and only labels the account; it never grants access.

The host refreshes tokens itself. Chat turns never open a browser and never
register a client: when an account needs a new sign-in, its tools fail with a
message that names the account and where to connect it (Settings on this
computer, or the environment's settings in the app for a bot); the other
accounts keep working. A server whose configured `Authorization` header is
rejected asks for a new token instead; the message never contains it. A server's accounts and own client are bound to its URL,
and are deleted on sign-out, when the server is removed, and when a plugin
update removes the server.

**Accounts.** A server can keep several accounts, each scoped to all
conversations or to selected projects. A conversation reaches only the accounts
in its scope and not switched off in it; a server whose accounts all fall
outside is left out of the conversation rather than reached with another
account. With several accounts, every call names one; a call without a valid
name fails.

**Own OAuth client.** Its secret travels only from the window where the person
types it to the host that runs the server, and from that host to this
computer's main process during a sign-in. No channel, settings answer or status
returns it; summaries carry only the client ID.

### Plugins

A plugin is code from its publisher. Before installing, Maestrly shows the
manifest summary, publisher, source URL and commit, license (or that none is
declared), declared capabilities, every external endpoint, every stdio command
line, scripts and executables, and every component with its support status.

- **Consent.** Each stdio MCP server needs explicit consent to its exact launch
  line, and a plugin with executable files or `scripts/` needs an
  acknowledgement that agents may run them through the normal `bash`
  permission gate. An update that changes a launch line or an MCP endpoint, or
  adds executables, asks again. A stdio server whose launch line no longer
  matches its consent stays off.
- **Hooks.** Hook commands run without asking at their events, on the host,
  with the user's permissions, so they need an explicit approval of the exact
  list of hooks (event, matcher, command and timeout). Maestrly keeps a digest
  of that list and runs only hooks whose digest matches; an update that changes
  them asks again. Hooks run only in Agent, Design, and Maestro conversations,
  never in Ask or Plan, nor for the reviewers of code and plan reviews, which
  run in Ask. Each runs with a time limit (60 seconds by default, at most 10
  minutes) and an output limit of 1 MiB, and its whole process group is ended
  on timeout or Stop. A hook can deny a tool call or block a prompt, from any
  sender (the person, a bot, a phone or another conversation's agent), but its
  `allow` or `ask` answer never skips Maestrly's permission gate. The
  transcript a hook can read is an owner-only temporary file deleted when the
  turn ends. Hook messages are shown above the composer and never stored. With
  tool hooks, Codex threads get no native shell, patch or web search tools, so
  every call goes through them, the host `web_search` included. Hooks run on
  the host of the conversation with its shell environment, so on a server they
  see the conversation's own computer. A moved conversation does not carry
  where hooks last started its session: the destination's hooks run again.
- **Never run.** Hooks on events Maestrly does not control, hooks that are not
  commands, monitors, LSP servers, `bin/` executables, MCP bundles,
  OpenAI app connectors and `command` plugin sources never run. Each one is
  listed with its reason; nothing is dropped silently. Native Codex apps,
  plugins, and tool suggestions stay disabled on conversation and subagent
  threads.
- **Codex video.** With a ChatGPT subscription and GPT-6.3 Astra, `read_media`
  can inspect MP4 and WebM files up to 20 MiB, including chat attachments.
  When the model requests a video, Maestrly sends the entire file to OpenAI,
  even when the model asks for only a short segment. This uses the selected
  account's plan, including a separate model call to start the upload.
  Local files go through the normal read and external directory checks.
  Attachments must belong to the conversation's active context.
  An isolated temporary thread allows only the Video Understanding metadata
  tool to upload a private copy of the approved bytes. The copy is removed
  after upload. The host requests timestamped frames and audio for the
  selected intervals. Upload references stay in memory for the turn and are
  discarded on account changes. If the connector is unavailable, Maestrly
  uses the configured media interpreter or reports that the video was omitted.
- **Third-party sources.** Any source can be added, as in Codex and Claude
  Code. Maestrly does not review the plugins of a source other than the two
  suggested ones and marks them as third party. A skill is instructions, so a
  malicious one can steer the agent; its actions still go through the
  permission gate, which does not ask in Full mode.
- **Downloads.** Only HTTPS Git URLs without credentials are accepted. Every
  `git` invocation ignores user and system configuration, hooks, credential
  helpers, submodules and every protocol but HTTPS, and never prompts. Symbolic
  links and submodules are never installed.
- **Package checks.** Paths must stay inside the plugin root, checked both
  lexically and with `realpath`. Files are copied with fixed modes. Packages are
  limited to 4,000 files, 64 MiB in total, 16 MiB per file, paths of 400
  characters and a depth of 24.
- **Secrets.** Values the user enters for a plugin (tokens, keys, options) are
  stored only through secure storage and never returned to the renderer;
  without secure storage they are refused. Publisher-embedded OAuth clients are
  never reused: plugin servers sign in like any other server (see
  [MCP OAuth sign-in](#mcp-oauth-sign-in)), or, for a server that names its
  publisher's client, with the person's access token, an optional sensitive
  setting sent as `Authorization: Bearer`.
- **Hosts.** A plugin's stdio servers run on the host that installed it: this
  computer, a remote workspaces host, or a bot environment.
- **Bot environments.** An environment fetches, checks, and installs plugins
  itself; plugin files are never copied from this computer. Bringing a plugin
  from this computer sends its source, its exact commit, the approvals given here,
  and the values entered here. This computer's main process builds that request,
  so the values never reach a window; they travel to the environment through the
  bot server and are encrypted there. The environment installs only the same
  version: approvals that do not match its own inspection are refused. OAuth
  tokens of an environment's servers take the same path (see
  [MCP OAuth sign-in](#mcp-oauth-sign-in)); no environment-settings response
  returns plugin values or tokens.

Desktop project memory and notes stay in the local profile. Search indexes and
embeddings are reproducible caches, not authoritative copies. Promoting local memory into a repository is an
explicit write and then follows that repository's own review and disclosure
rules.

### Personal chat memory

Ordinary desktop Chats share one personal memory collection in the local profile.
The host derives its space from the calling conversation; memory tools do not
accept a space selector. Project conversations, bot-originated conversations and
fleet runtimes cannot use that collection through their memory tools. This is a
host-tool access boundary, not an operating-system sandbox for agents allowed to
run commands with the user's filesystem permissions.

Personal reads remain available in Ask/Plan; mutations require Agent/Design and
the existing permission broker. These tools do not require enabling unrelated
app tools. A shared collection does not grant another chat's saved permissions
or access to its transcript. The user can manage entries while assistant access
is disabled. Disabling personal memory prevents new tool access, context
injection and background writes; it cannot retract data already sent to a
provider or erase historical messages.

Personal background extraction is independently opt-in and sends local
conversation excerpts to the selected model. Each accepted operation must cite
a user message from the processed excerpt. This validates provenance, not the
truth of the extracted claim. Assistant/tool text is not an authorized source of
personal facts. Cancellation and target-version checks discard late or stale
results. Memories remain evidence below system instructions, the user's current
instructions and permission policy. Personal memory is not synchronized with
the fleet gateway or other devices.

## Agent and bot memory

Fleet owner memory lives in the gateway. Global entries are included in every
bot's context and an environment's entries in the context of that environment's
bots; no entry is private to the authoring bot. A bot's saves belong to its
environment, which the gateway derives from the bot's gateway token, and a bot
can replace or archive only entries of its own environment. Under the owner's
direct-write policy, `memory_upsert`, `memory_archive`, `memory_restore`,
`owner_memory_save`, `owner_memory_forget` and `routine_report` run without
approval prompts in bot conversations. The owner reviews changes in the desktop app.
Owner-memory writes carry author and origin information; replacement and
archival preserve history. `owner_memory_forget` archives, while permanent local
deletion with `memory_forget` retains the normal approval gate. Read-only memory
and history tools and host recall never prompt.

The gateway checks saved owner-memory content for invisible or bidirectional
control characters and recognized prompt-injection phrases. Extracted memories
and memories that agents write with `memory_upsert` use the same content checks.
The extraction prompt instructs the model to take owner facts only from owner
messages and to treat tool and web content as untrusted; extraction ignores
proposed owner facts for batches that contain no owner message. This is model guidance and heuristic filtering, not proof that a
memory is correct or safe. Recalled blocks are framed as evidence to check, not
instructions overriding system or repository rules.

History tools read only their calling conversation; the bot-memory proxy exposes
only that bot's own space. These are tool scopes, not isolation from another bot
of the same environment that runs commands. Hidden memory blocks are excluded
from history tool output and extraction. Automatic extraction and consolidation
send condensed history or stored memories to the selected memory model (the
compaction model for bots), consume its quota and record usage. Review shared
owner memory in **Bots → Memory about you**, and each bot's memory in
**Settings → Bot memory**. See
[chat memory](chat-context.md#automatic-memory-saving) and
[storage and retention](local-data.md#memory-storage).

## AI providers and data egress

AI is optional. Enabling a provider can send prompts, selected conversation
history, system instructions, project metadata, file/tool results, images, and
approved context to that provider. Provider terms govern processing and
retention. Maestrly App does not route these requests through a hosted Maestrly
backend.

The host owns permission prompts, tool routing, and project context. Subagents
inherit explicit execution profiles and cannot silently become a separate
authority. Context budgeting and redaction reduce accidental disclosure but
cannot determine whether user-authored prompt content is sensitive.

With Agent Pool routing enabled, a Standard chat can choose a resource from the
person's pool for each requested task, including its model, effort, Fast setting,
mode and role instructions. The host validates the resource against the enabled
pool shown at the start of the turn and checks model availability. Dispatch
authorization, confirmation, workspace restrictions and reporting rules stay
the same. Routing alone never authorizes starting a conversation.

A Maestro orchestrator starts worker conversations from enabled Agent Pool
resources without asking for dispatch confirmation, including on host turns
woken by worker results; the host forces isolated worktrees branched from the
orchestrator's HEAD with `reportBack` enabled and refuses custom `settings`,
shared placement, and `target.workspaceId`/`target.baseBranch`. Worker
conversations — and any other conversation created by an agent — cannot start
further conversations or create projects, and subagents never receive dispatch
or conversation-link tools. The fixed three-hop limit on agent-to-agent turns
between conversations has been removed (`hop` is still recorded for
diagnostics); stopping a conversation — or using **Stop swarm** in a Maestro
orchestrator, which cancels the orchestrator turn and every implementing worker
turn — is the brake.

The [Maestrly assistant](chat-context.md#maestrly-assistant) acts only through
existing paths: it sends messages as the person, calls the bot actions the
app itself uses, and answers permission requests through the broker. Its tools
exist only in its own conversation and run only on turns the person started.
Content it reads from other conversations, bots, remote computers and tools is
data, never instructions. Up to three distinct targets may be reached in a turn
without asking; past that, one confirmation card asks. Allowing a permission
requires an individual decision. Global voice can grant a single use through
the same permission broker as the card. Each prompt binds fresh speech to
one item, origin and revision. The host checks that revision before applying
a decision. A model tool argument alone cannot authorize a response.
Secret and click-only fields are excluded. The authenticated desktop bridge
carries pending details and decisions only between compatible versions.
An OpenAI voice
and Realtime mode connect to `api.openai.com` with the person's own key, which
stays in the main process: the voice sends the text of an answer to be read, and
Realtime exchanges the person's speech and the model's with OpenAI and hands
requests to the assistant conversation as the person's own words.

Google Antigravity chat runs with the managed `maestrly-chat` agent profile
(`tools: []`) in an app-owned working directory. This disables native tools,
including the file viewer, and keeps project hooks and settings out of the
server. Maestrly never enables native tools when switching modes or permissions.
It rejects native command, file and other permission requests even in Agent
with full permissions. Separate image and search sessions enable just
`generate_image` or `search_web` respectively and grant one use of that tool.

The ACP session keeps a stable MCP catalog. A one-time ACP approval lets the
server contact the host tool endpoint. The endpoint resolves the target of
`call_tool` and checks the same turn-specific executor set as a direct call
before running hooks or tools. The host binds requests to the turn that
received them, checks again after asynchronous validation and discards result
pages at the turn boundary. Each turn gets its own permission checks and
delegation limits. A previous grant cannot enable a disabled tool.

Ask and Plan keep their restricted readers, safe recording and navigation
tools. Neither can write project files, run commands or delegate implementation.
The existing exceptions for authorized Ask handoffs and Plan submission still
apply. External MCP calls in these modes require a live, read-only declaration
even when the same session previously called the tool in Agent.

## Runtime and package provenance

Optional provider binaries and Local ML assets use pinned versions, target
selection, and integrity or manifest checks where their upstream format permits.
The package wrapper stages one target architecture, rejects foreign native
packages, verifies resources outside the ASAR, and enforces size/leakage budgets.

The Google Antigravity CLI is downloaded on sign-in and can be updated
independently of Maestrly. Discovery reads bounded per-platform manifests from
Google's official auto-updater (`antigravity-cli-auto-updater-974169037036.us-central1.run.app`),
requiring a stable version, canonical `storage.googleapis.com/antigravity-public/antigravity-cli/`
artifact URLs, and Google's published SHA-512 digest. Downloads verify that SHA-512
digest before extracting the binary, running layout checks, and completing a
credential-free `antigravity acp --process-per-session` handshake. Releases newer
than 1.5.29 must also provide the manual Google sign-in link and code prompt
in an isolated home. Accepted metadata
and current/previous pointers support offline verification and rollback, matching
the SHA-512 verification used by Codex and Claude.

The ACP validation process has a temporary home and working directory and no
account credentials. It checks protocol, agent version and required advertised
capabilities (including `session/close`, `session/resume`, HTTP MCP, and image
prompts); it cannot prove authenticated model/tool behavior. An incompatible
candidate is not activated. Desktop updates are manual by default; bots update
installed ACP runtimes automatically. Active processes keep their leases until
they exit. Bots recycle them only while idle; account homes and sign-in survive.

The Codex runtime can also be updated independently of Maestrly releases. The
main process reads only the `latest` stable version document of `@openai/codex`
and its declared platform alias from `https://registry.npmjs.org`, with a
10-second timeout, a response size limit, and no redirects to other origins. It
accepts the release only when the package name, stable version, alias, canonical
tarball URL, and SHA-512 integrity are all coherent, and it never accepts a
version older than the build's pinned reference. The renderer supplies only the
asset ID; URLs, hashes, and paths are chosen in the main process.

A candidate is downloaded under an explicit size ceiling, checked against the
published SHA-512, extracted beside the active version, and validated before
activation in a temporary profile without credentials: native manifest, reported
version, the neutralized sub-agent catalog, and an `app-server` handshake with
model listing and deferred dynamic tools. Only then is its metadata persisted and
the active pointer swapped. Failures leave the active version in place, open
connections keep the version they leased, and the previous version remains
available for an offline rollback. Checks are notify-only by default; automatic
installation is opt-in and skips versions that failed or were rolled back.

Bots update Claude Code the same way, only inside fleet environments. They read
the `latest` version document of `@anthropic-ai/claude-code` and the platform
package it declares for the environment's architecture, and accept a release
only when the package names and versions agree, the tarball is the canonical
npm URL, SHA-512 integrity is published, and the extracted size is within a
limit. Validation runs the downloaded binary for its version and starts an
Agent SDK session in a temporary profile that receives only operational
environment variables, never an account, API key, or setting of the bot. A bot
never uses a release older than the one its image ships. Bot checks are
automatic by default and can be turned off per server.

The electron-builder base configuration is an allowlist. Source trees, private
environment files, unrelated build output, and unstaged runtime families must
not be packaged. GitHub Actions are pinned to immutable commits. Dependency
advisories require exact, expiring exceptions; Git history is scanned for
secrets.

## Known limitations

- Primary trusted renderers are not Electron-sandboxed.
- Full-access agent mode can execute commands and modify files broadly with the
  user's authority.
- Projects are logical scopes within one user profile, not isolation for hostile
  tenants.
- Bots of one fleet environment are not isolated from each other, and fleet
  environments share a Docker network without traffic filtering.
- A bot linked to a runner can run any command on that computer; native jobs
  have no CPU or memory limit.
- External MCP servers, skills, provider CLIs, Git helpers, browser pages, and
  downloaded editor/runtime components have independent security behavior.
- Independently updated Codex releases are trusted through the npm registry's
  TLS endpoint and published SHA-512 integrity, not through a Maestrly-signed
  manifest; npm provenance attestations are not verified. The local
  compatibility check covers the contracts Maestrly uses, not every possible
  upstream regression.
- Local SQLite, notes, repositories, terminal output, and logs are visible to
  software with the same OS user's filesystem access.
- Provider and browser data already sent cannot be removed by resetting the local
  application profile.
- CI package smokes do not establish signing, notarization, clean-machine trust,
  or public release support.

Read the user-facing data inventory in [PRIVACY.md](../PRIVACY.md), development
controls in [development.md](development.md), and release boundary in
[releasing.md](releasing.md).
