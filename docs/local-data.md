# Local data and recovery

Back up the application profile and project repositories separately. Production
uses `maestrly-app`, beta uses `maestrly-app-beta`, and development uses
`maestrly-app-dev-<instance>` under Electron's OS application-data directory.
Each channel opens only its own profile.

## Export and backup

Use in-app export before reset, schema experiments, or moving data between
machines. Exports contain supported database state and app-owned assets with
integrity metadata. They exclude provider credentials, repositories, worktrees,
search indexes, embeddings, and reproducible caches.

Standalone chats keep working files under `standalone-chats/<conversationId>` in
the application profile. Exports include those files, skipping symbolic links
and reporting unreadable or excluded entries. Archiving retains the directory;
deleting the chat removes it. Back up the complete profile before reset.

Keep exports and project backups independently. Never test a migration or
recovery against the only copy of real data.

## Usage ledger

`chat_usage_ledger` in the app database keeps token and cost accounting per
assistant turn and billing-only helper call, without a foreign key to
conversations or messages so historical consumption survives transcript,
conversation, and workspace deletion. **Reset local data** deletes the ledger.
In-app exports include its sanitized entries under `usageHistory` (without
private `contextIdentity` values or message text).

Each entry records the effective chat `mode` frozen for that work (`agent`,
`design`, `plan`, `ask`, or `maestro`) in addition to `provider_id`, `model_id`,
`usage_json`, and `created_at`:

- Assistant turns store `mode` in `chat_messages.meta_json`, and SQLite triggers
  copy it into `chat_usage_ledger` on insert and update. In-turn subagents and
  image generation roll into their parent message's usage breakdown under that
  same mode.
- Host-managed subagents record the mode they execute with (for example `ask`
  for read-only code review), and code review billing records `ask`.
- Compaction (mid-turn, preflight, manual, and background) snapshots the
  conversation's effective mode at the time the compaction starts.
- The standalone Maestro Configurator records `maestro`.
- Background memory extraction and space-wide memory consolidation leave `mode`
  `NULL` (unattributed), because they operate asynchronously across multi-turn
  chunks or multiple conversations.
- Entries written before the `mode` column existed remain `NULL` and are treated
  as unknown in exports (`mode: null`) and grouped usage aggregation
  (`'unknown'`).

## Desktop voice recovery

During a [Realtime call](chat-context.md#call-a-conversation), Maestrly stages
transcripts in the calling computer's SQLite database. Local destinations use
`voice_drafts`. Remote ones use `remote_voice_drafts` with a reference that
includes the host ID. Both store the text, conversation reference, destination
name, time and delivery state. It does not store
call audio. Successful delivery leaves the message in chat history. Unresolved
speech, including speech the voice did not forward, can appear in the
assistant for review after a disconnect or transfer. Discarding a draft removes
that copy. Deleting a local conversation removes its drafts. Deleting a
remote conversation does not delete recovery text on this computer.
Discard it here. A lost connection can leave remote delivery uncertain,
even if the other computer has already received the request.

An interrupted send or a lost queue entry without a matching saved message is
marked uncertain on restart. Check the destination before resending. A remote
relay includes a request tag in its attribution line. The sending computer
keeps the tag and receipt in `assistant_remote_relays` until the originating
message is deleted. Remote queues are held in memory on the receiving host.

## Agent Pool routing

Conversation preferences in `conversations.ui_prefs` store an explicit routing
choice as `uiPrefs.chat.poolRouting`. When absent, standalone chats default to
on and project conversations to off. The optional `uiPrefs.chat.poolRoutingProfileId`
references a Maestro profile. Edits apply on the next turn. If the profile is
deleted, the chat falls back to the global default. With no explicit selection,
a chat converted from Maestro retains its conversation-specific configuration
when present. Choosing a delegation profile leaves that configuration and
Maestro's last-used profile untouched.
When a resource starts a Standard conversation or a Maestro worker, the
destination stores its original ID and label in `uiPrefs.chat.dispatchAgent`.
Changing the model or renaming the resource leaves that record intact.

## Maestro swarm state

`maestro_swarm_tasks` in the app database (`maestrly-agents.db`) stores the task
board of each Maestro orchestrator conversation, keyed by
`(orchestrator_conversation_id, task_key)`. Each row records `title`,
`resource_id`, `depends_on_json`, the worker's `conversation_id` and `branch`,
`base_commit` (the commit the worker branch started from; a branch still at it
is never marked merged), `phase` (`queued`, `implementing`, `delivered`, `reviewing`, `changes`,
`merged`, `blocked`, or `failed`), `changes_reason` (`review` or `conflict`),
`review_round`, `note`, `merged_commit`, and timestamps. The host injects this
board into each orchestrator turn as a hidden `maestro-swarm.md` part so
compaction and restarts preserve swarm state; rows are removed by foreign-key
cascade when the orchestrator conversation is deleted or when local data is
reset.

`maestro_decisions` stores the decisions Maestro asks of you: the question, its
options, the tasks it blocks, your answer and the message that delivered it. An
answer that no turn has carried yet is sent after a restart. Clearing the
conversation or leaving Maestro withdraws the open ones, and deleting the
conversation or resetting local data removes them. In `chat_messages`, the
metadata of a backstage message carries `space: "backstage"`; messages from
earlier versions have no such mark and stay in the conversation.

The `chat.maestro.v1` setting in `app_settings` stores the default Maestro
strategy and its Agent Pool. Schema version 2 stores a conversation `mode`
(`agent`, `design`, `plan`, or `ask`) instead of `capability` for each resource
and no longer binds an imported physical `agentName`. Version 1 configurations
migrate automatically on read.

The same setting holds the other three built-in pools in `otherPools`, keyed by
strategy. A single write saves the edited pool and sets the default strategy.
When `otherPools` is absent, all four strategies start with the previously
shared pool. The first save preserves the original pool for the other three
strategies. Custom profiles in `chat.maestro.strategy-profiles.v1` keep their
own pool and orchestrator. Conversation overrides in `conversations.ui_prefs`
remain snapshots.

The legacy `chat_maestro_runs` and `chat_maestro_run_messages` tables remain in
the database schema so older profiles still open cleanly, but are no longer read
or written.

## Paired bot servers

`fleet.servers` in `app_settings` lists the bot servers this computer is paired with, in pairing order: this
computer's id for each, its address, this computer's device id and name there, and when it was paired.
`fleet.gatewayIds` keeps the installation id each server announced, by which this computer refuses pairing one server
twice. Each server's device token is `fleet.deviceToken.<id>`, encrypted through the keyring, or kept in memory for the
session without one. `artifacts.publishServer` records the server chosen in **Settings → Artifacts → Publish to**, and
the window keeps the server the **Bots** tab shows in its local storage. **Disconnect** removes a server's record, its
installation id, and its token.

`fleet.backup.recoveryKeys` keeps the recovery keys of the [backup destinations](bot-fleet.md#back-up-environments)
this computer connected a server to, by destination label (such as `s3://my-bucket/maestrly-backups` or
`drive://Maestrly backups`), encrypted through the keyring; without one, this computer keeps no copy and says so. No
action removes it on its own, not disconnecting backups nor removing the server: it restores backups on a new server.
Google Drive sign-ins for setting up backups stay in the main process's memory for 15 minutes and are never written
here.

## Bot server installation

When the desktop app installs a bot server, `fleet.installer` in
`app_settings` records whether it runs here or on a VPS, the app image
version, the local gateway or SSH tunnel port, the private-network setting,
and the installation time. For a VPS it also records the SSH host, port, user,
pinned host-key fingerprint and the tag of Maestrly's authorized key. It
contains no password or private key.

`fleet.installer.sshKey` holds the generated VPS private key as ciphertext
protected by the OS keyring through Electron `safeStorage`. If secure storage
is unavailable, the key remains in memory only; after restarting the app, use
**Set up again** with the server's password or key. The password or private key entered for setup is
not saved. **Disconnect this computer** clears the install record and stored
key, while leaving the server's Compose files and volumes running. On a VPS,
it attempts to revoke this computer's tagged public key.

The app writes `<userData>/bot-server/compose.yml` and
`<userData>/bot-server/.env` for an install on this computer. On a VPS it writes
the same files under `/opt/maestrly-bots/`. The `.env` names both images, the
gateway bind and port, display name, time zone, Docker network and bot egress
mode; it does not hold the SSH key. The Compose `gateway-data` volume holds
the gateway database, and each environment has a
`maestrly-env-<id>-home` volume (older environments may have a
`maestrly-bot-<id>-home` volume). Back up the gateway volume and every
environment home together; see
[updates, backups, and removal](bot-fleet.md#updates-backups-and-removal).

**Remove bot server** requires a connected server and deletes its bots,
environments and their home volumes, the Compose gateway and data volume, the
configured images when Docker can remove them, and the app-managed Compose
files. It clears this computer's install record and key; on a VPS it also
revokes this computer's key and removes `/opt/maestrly-bots/`. Other
computers' authorized keys must be removed separately. It leaves Docker
itself installed. Removal affects other paired computers too.

## Memory storage

Desktop durable entries remain in `local_memories`. Its `workspace_id` now names
a memory space: a workspace, the profile's `personal-chat` space, or a fleet bot's
own `bot-self:<botId>` space. Bot
profiles from before environments used a single `bot-self` space, which is
re-keyed when the bot is adopted (see
[bot environment data](#bot-environment-data)). The migration removes the
workspace foreign key and preserves workspace deletion cleanup through a
trigger. Entries can have source `auto` for automatic extraction. Conversation
provenance does not make saved entries disappear when a transcript is deleted.

Ordinary standalone chats share `personal-chat`; project and bot conversations
do not use it. The existing schema supports this space without a new table or
synthetic workspace. Personal configuration lives in `app_settings` under
`chat.personalMemory`, separately from project recall/extraction configuration
at `chat.memory`. Missing settings enable personal access and recall but leave
extraction disabled. Unreadable or invalid personal settings disable assistant
access without removing entries. Deleting a chat or workspace leaves personal
entries intact. Manage and export them from **Settings → Chat → Models & agents →
Personal memory → Manage personal memory**; exports
include the full collection, including archived and superseded entries. There is
no automatic import from project/bot memory and no cross-device synchronization.

`conversation_memory_state` stores the frozen core, source baseline and recalled
IDs; `memory_extraction_state` stores the extraction cursor and failure state.
Both are deleted with their conversation. `memory_consolidation_state` tracks
new automatic entries and the last consolidation per space, and the
`memory.consolidation.products.<spaceId>` setting lists the entries that space's
last consolidation created; both are deleted with the space. Search indexes and
embeddings remain rebuildable caches; back up the profile for authoritative data.

The [bot gateway](bot-fleet.md#security-and-data) database is at schema v7.
Schema v5 added `owner_memories`, `routine_runs` and
`meta.owner_memory_revision`. Schema v6 adds `environments` and
`environment_secrets`, gives each bot an `environment_id` and display `slot`,
and adds a nullable `environment_id` to owner memory (null for global entries)
and activity. The migration turns every bot into an environment of one, in one
transaction with integrity and foreign-key checks. Schema v7 adds
`environments.compaction_json`, the default compaction model of an
environment's bots without one of their own (`bots.compaction_json` is null);
the migration seeds it from each environment's bots in the same transaction. Owner memory survives bot
deletion; entries that belong to an environment are deleted with that
environment. Routine runs are deleted with their bot; deleting a routine deletes only its runs from before
[conversations of their own](bot-fleet.md#routine-runs), and the others outlive it. Each bot's own
memory lives in its environment's desktop profile inside the environment's
persistent home volume. Back up both gateway data and environment homes. A
gateway binary refuses a database newer than its supported schema; an older
gateway cannot open v7 unless it supports v7. Downgrade by restoring a matching
backup.

## Conversation history index

[History search](chat-context.md#conversation-history-tools) uses an index in
`maestrly-history-index.sqlite`, next to the app database (`maestrly-agents.db`),
with its own `-wal` and `-shm` sidecars. It is a rebuildable cache. It holds
word and trigram full-text tables of each message's visible text and shortened
tool calls, without storing that text, plus a per-message hash and each
conversation's indexing progress. On 50,000 synthetic messages it took about a
third of the size of the app database. Deleting the file is safe: the app
indexes the conversations again.

In the app database, triggers on `chat_messages` record each new, changed or
deleted message in `chat_history_index_queue` (message id, conversation id and
time). The index applies these changes about three seconds after the last
write, or at once before a search. Messages that existed before the index are
indexed in the background in short slices, conversations most recently active
first. A deleted message leaves the index with the next pass, and search never
returns a message that is no longer in `chat_messages`; deleted terms are
removed from the file, not just unlinked. Older app versions keep adding to the
queue, and a version with the index applies the queue when it starts.

A damaged index, or one written by an incompatible version, is removed and
rebuilt. On a SQLite build without FTS5 trigram support, the app removes the
file, clears the queue and searches by scanning messages. Exports skip the
index and the queue; **Reset local data** removes both.

## Model picker

`chat.lastSelection` in `app_settings` holds the account and model last picked
in a conversation's model picker, and `chat.lastStandaloneMode` the mode last
chosen in a chat outside a workspace. New chats start from them when no default
model is set; neither holds a credential. Each window keeps the last model lists
of every host in its local storage under `chat.modelPicker.rows.v1:<host>` and
shows them while the accounts answer; it is a rebuildable cache of model ids and
account names. `chat.apiKeyChecks` in `app_settings` keeps, per API-key account,
the last answer of its model listing: whether the provider accepted the key,
refused it (HTTP 401 or 403), or could not tell, with the HTTP status and the
provider's message redacted. It is tied to a fingerprint of the key, never the
key itself, and is forgotten when the key, endpoint or format changes.

## MCP configuration

On every desktop, `chat.mcpServers` in `app_settings` keeps the MCP identities
`{ id, name, transport, enabled }`. Connection details (`url`, `headers`,
`command`, `args`, `env`) are encrypted through the secure store under
`chat.mcpServer.<id>` when secure storage is available. Existing inline details
migrate when the list is read, and are removed from the inline list only after a
successful secure write.

Without secure storage, or if a secure write fails, details remain inline in
`chat.mcpServers`. Treat that profile data as sensitive. A server whose encrypted
details cannot be read remains listed as needing reconfiguration and never
connects. Removing a server also removes its secure-store entry. Bot provisioning
requires secure storage before accepting MCP imports.

The OAuth sign-in of a remote MCP server is stored apart from its connection
details, encrypted under `chat.mcpOAuth.<id>` on the host that runs the server,
so that a token refresh never rewrites the details. The record (version 2) holds
the server URL it was made for, the person's own OAuth client (client ID and
secret, when set), and each signed-in account: its id, name, e-mail, scope,
client registration, tokens, and discovery results. A version 1 record (one
sign-in) is read as a single account named **Account 1** for all conversations
and rewritten. It is written only through secure storage, is left out of data
exports, and is removed on sign-out (one account, or all of them) and when the
server is removed. Accounts switched off in a conversation are listed in that
conversation's preferences as `<serverId>#<accountId>`; no token is.

## Plugins

Plugin records live in `app_settings`:

- `plugins.marketplaces.v1`: the marketplace sources (URL, ref, sparse paths,
  last fetched commit and error). The two OpenAI sources are listed once by
  default (`plugins.presetsSeeded.v1`) and fetched only when opened or refreshed.
- `plugins.installed.v1`: each installed plugin, with its source, commit,
  enablement, scope, consent, MCP server ids (`plg_…`), and the normalized MCP
  configuration and input declarations of the installed version. It never holds
  input values.
- `plugins.secrets.<plugin>`: the values entered for a plugin, encrypted through
  the secure store. A record that cannot be decrypted leaves the plugin's
  servers that need those values unavailable.

Files live under `<userData>/plugins`:

| Directory | Contents |
| --- | --- |
| `sources/<marketplace>/` | Partial Git clone of a marketplace source |
| `sources/ext/<hash>/` | Partial Git clone of a plugin hosted in another repository |
| `packages/<plugin>/<version>/` | Installed files of one version, never modified after install |
| `data/<plugin>/` | `PLUGIN_DATA` of a plugin's MCP servers; kept across updates, deleted only on request |
| `.staging/` | Temporary copies, removed after 30 minutes |

Startup finishes interrupted removals, rolls back interrupted installs and
updates, and deletes directories no record references. Uninstalling removes the
plugin's servers, cached tool catalogs, skill settings, stored values and
installed files.

Plugin hooks keep little state. A conversation's `hookSession` preference
records where its `SessionStart` hooks last ran on this host; a conversation
move leaves it behind. While a turn runs hooks, the
conversation's text is copied to an owner-only file under the system temporary
folder (`maestrly-hook-transcripts/`) for hooks that read `transcript_path`;
the file is deleted when the turn ends. Hook messages are never stored.

A remote workspaces host and a bot environment keep the same records and files in
their own profile, in the environment's persistent home volume. A plugin brought
from a computer is downloaded there from its source; the computer keeps its own
copy, and later changes on either side do not affect the other.

## Configuration brought to an environment

Global skills sent from a computer are installed atomically in
`~/.agents/skills/<name>` in the bot environment, with provenance `fleet` (shown
as **From a computer**). They live in the environment's persistent home volume and
are shared by its bots; changing or removing the source on that computer does not update
that copy automatically.

Subscription slots created for remote sign-in are ordinary subscription slots,
kept in the environment's profile with credentials managed by the corresponding
provider integration, and every bot of the environment can use them. They
survive container replacement with the home volume. New slots are removed when
their sign-in fails, expires or is cancelled; successful slots remain until
removed. Back up environment homes together with gateway data as described in
the [fleet guide](bot-fleet.md#updates-backups-and-removal).

## Bot environment data

A fleet environment's home volume holds one Maestrly profile for all of its
bots. The environment's model providers and API keys, subscription slots,
skills, MCP servers and settings are shared, and so are the cookies and site
data of the browser that bots drive with `browser_*`. Each bot keeps its own
data under its bot id:

| Bot data | Where it is kept |
| --- | --- |
| Membership and display slot | The `fleet.instance.bots` setting |
| Profile and pause state | The `fleet.instance.bots.<botId>.profile` and `fleet.instance.bots.<botId>.paused` settings |
| Gateway token | `fleet.instance.bots.<botId>.gatewayToken` in the secure store; only in memory when secure storage is unavailable |
| Conversation | A standalone conversation of the profile, with working files in `standalone-chats/<conversationId>` |
| Queue and transcript extras | `fleet-instance/bots/<botId>/inputs.json` and `transcript.json` in the profile |
| Queued attachments and tool images | `fleet-inputs/<botId>/` and `fleet-images/<botId>/` in the profile |
| Durable memory | The `bot-self:<botId>` memory space in `local_memories` |
| Chromium profile of its browser, with its cookies and site logins | `~/.config/maestrly-bots/<botId>/chromium`, with `.maestrly-shared-cookies-imported` once the environment's shared logins were copied into it |
| Tabs its browser reopens, with the conversation each belongs to | `~/.config/maestrly-bots/<botId>/chromium-tabs.json` |
| Session bus, desktop socket, wallpaper, and the size and place of its browser window | `~/.cache/maestrly-bots/<botId>/` (`bus`, `desktop.sock`, `wallpaper.*`, `presenter.json`) |
| Jobs it sent to [runners](bot-fleet.md#run-heavy-jobs-on-your-computers): the conversation that sent each, its folder and spec, its last state, its log, and what its outputs put in the folder | `fleet-instance/bots/<botId>/runner-jobs/<jobId>/`, removed 7 days after the job ends; while a job runs, also its manifest and the output archive as it arrives |
| SHA-256 of the files in the folders it sent jobs from, so unchanged files are not read again | `fleet-instance/bots/<botId>/runner-digests/` |
| Its own [skills](bot-fleet.md#bot-skills): those in effect, archived ones, proposals waiting for review, the content of their versions (stored once by SHA-256), and their provenance, history, review mode and how often it loaded each skill | `fleet-instance/bots/<botId>/skills/` (`library/<name>/`, `archive/<name>/`, `proposals/<name>/`, `blobs/<sha256>`, `state.json`); a damaged `state.json` is set aside as `state.damaged-<time>.json` and rebuilt from the folders |

A job's log is also written into its folder, at `.maestrly/runner-jobs/<jobId>.log`; the outputs are unpacked in
`.maestrly/runner-jobs/<jobId>.staging` there before they move into place.

Claude Code, Codex and Google Antigravity ACP releases a bot downloads live in the
profile's `runtime-assets/` folder, with the accepted release metadata in the
`runtimeAssets.claudeCodeReleases`, `runtimeAssets.codexReleases` and
`runtimeAssets.antigravityReleases` settings.
They are shared by the environment's bots and survive container replacement;
Maestrly keeps the active version, the previous one, and any version a running
turn still uses, and removes the rest. Google AI credentials and ACP conversation
files live separately under `antigravity/accounts/` in the profile. Runtime
updates preserve those account homes; signing out removes the selected home.

A bot drives its own Chromium with `browser_*`, with that bot's own profile,
which shares nothing with other bots' profiles; the links its programs open go
to the same browser. That profile uses Chromium's basic password store rather
than the environment's keyring, so treat passwords and cookies saved there as
unencrypted. The environment's built-in browser, which bots drove before and
still drive on a server set to `MAESTRLY_GATEWAY_BOT_BROWSER=electron`, runs in
the environment's Maestrly process and keeps one set of cookies for all its
bots; each bot's Chromium copies them once, on its first start. Bots of the same environment
can read all of these files; see the
[fleet security boundary](bot-fleet.md#security-and-data).

Archiving a bot uninstalls it and keeps its data; only its gateway token is
removed from the environment until the bot is restored. Deleting it forever
removes its conversation and working files, its memory space, its folders under
`fleet-instance`, `fleet-inputs`, `fleet-images`, `~/.config/maestrly-bots` and
`~/.cache/maestrly-bots`, and its settings. It never removes the environment's
accounts, skills, MCP servers or other files in the shared home folder.

Moving a bot to another environment carries everything in the table above but its
membership, its gateway token (the gateway installs it again) and its cache folder
under `~/.cache/maestrly-bots/`, which the new environment makes again. Its
conversation keeps its id, its messages, its attachments and generated images,
and its whole working folder, `.git` and empty folders included; memory
extraction resumes where it was, and compaction and model sessions are rebuilt
from the transcript.
Symbolic links in the working folder move when they lead inside it, an absolute
one rewritten to lead into the folder where the bot arrives; other links, and the
Chromium caches of its profile (`Cache`, `Code Cache`, `GPUCache` and the like),
do not move. While the package passes, each environment keeps it in
`bot-moves/` in the profile and deletes it once the step ends. Once the bot runs
in its new environment, the former one deletes its copy as deleting a bot
forever does. The gateway keeps each move in the `bot_moves` table of its
database (schema 17), with the slot it holds in the new environment until it
completes.

The first start of a bot image with environments on the home volume of a
single-bot container from before environments adopts that bot, found by its
`fleet.instance.profile` setting, as the bot in slot 1:

1. The queue, transcript extras, attachments and images are copied (hard-linked
   when possible) into the bot's own folders; the legacy files stay
   authoritative until the next step succeeds.
2. One database transaction writes the bot's profile and pause settings, re-keys
   its memories from `bot-self` to `bot-self:<botId>`, records it in slot 1 and
   removes the legacy settings.
3. The legacy files are removed. Leftovers are removed at a later start.

A failure before the transaction leaves the legacy bot unchanged, and the next
start tries again; the adoption can run again safely. It copies no secrets: the
bot gets its gateway token again when the gateway installs it, and the
environment keeps the control token and keyring password the container already
had.

### Environment backups

The gateway keeps [backups](bot-fleet.md#back-up-environments) in three tables of its database (schema 24):
`backup_settings`, with the destination, its credentials and the recovery key in plaintext, the schedule, the retention,
which environments are backed up, and when the repository was last pruned and measured; `backup_environments`, with
each backed-up environment's next backup; and `backup_runs`, with the last 50 backups and restores of each environment,
their progress, snapshot, size and error. Forgetting the destination clears `backup_settings`; deleting an environment
forever removes its `backup_environments` row.

For each backup of a running environment, its Maestrly writes a copy of its database into the
`.maestrly-backup-staging` folder of its profile and removes it once the backup read it; a copy left by an interrupted
backup is removed when the environment starts again. A restore puts that copy in place of the database and removes
the folder. restic keeps its cache, which saves downloading the repository's index on each backup, in the Docker volume
`<MAESTRLY_GATEWAY_NETWORK>-backup-cache`; removing it only makes the next backup slower.

## Voice model

Voice dictation uses a speech model installed only after you confirm its
download from the microphone or in **Settings › Maestrly Chat › Components**. It
lives in the profile at `runtime-assets/whisper-model` (547 MB, verified
against a pinned SHA-256 before use) and can be removed from Components; the
next dictation offers to download it again. **Open by voice** uses a smaller
wake-word model at `runtime-assets/wake-model` (about 190 MB, `ggml-small-q5_1.bin`,
also installed only on explicit confirmation and verified by SHA-256) together
with the bundled local ML runtime under `runtime-assets/local-ml-runtime`,
which holds the speech engine and its voice-activity model. With **Open by voice**
enabled and its model installed, Maestrly tries once per session to restore a
runtime that fails verification from the bundled archive. This does not
download models or reinstall a runtime you removed.

Recordings and transcriptions are not stored separately: audio is kept in memory
only until it is transcribed, and a sent transcription is an ordinary user
message. Earlier versions cached a smaller model under
`transformers-cache/Xenova/whisper-base`; the app deletes it the first time
dictation starts.

## Artifacts

Artifacts are hosted on the bot server; see [Server artifacts](#server-artifacts).
The desktop profile holds artifacts only if an earlier version published them on
this computer, until you [move or delete them](artifacts.md#artifacts-from-earlier-versions);
no new ones are created there. Moving the last one, or deleting them, removes
the folder.

Those artifacts live in `artifacts/` in the application profile: `artifacts.sqlite`
holds artifacts, versions, sessions, and which preview image belongs to
each version, and `blobs/` holds file contents and preview images, stored once
by SHA-256. The directory is owner-only (`0700`), and the database
and stored files are created `0600`. Only the artifact host process writes there. Artifacts are independent
of conversations: deleting a conversation keeps its artifacts, and deleting an
artifact removes its versions and any files no other artifact uses.

For shared artifacts, `artifacts.sqlite` also holds the people each one is shared
with (their names, the digests of their personal links, and a coarse label and
the last visit of each device), pending access requests, the scrypt hash of an
access code, up to 500 recent events per artifact, and the comments left on it
(author name, text, the quoted passage, and the version). Revoking a person
deletes their row, link digest, and devices. Deleting an artifact deletes all of
it. The tokens of personal links are kept outside that database, in
the application settings, encrypted with the operating-system keyring; without
it they stay in memory until the app quits. Exports do not include them, so after
restoring an export personal links must be reset.

While that folder exists, export includes a consistent snapshot of its database
(`artifacts/export/artifacts.sqlite`, written for the export and removed after
it) together with `artifacts/blobs/`. If the snapshot cannot be written, the
export reports "Could not export artifacts." Reset stops the host and removes
`artifacts/`. See [Artifacts](artifacts.md).

### Server artifacts

The paired bot server stores its artifacts database, blobs, previews, sharing
state, sessions, activity, and comments in `/data/artifacts/` inside the gateway
volume. These are separate from the desktop profile. The same artifact storage
layout applies; the gateway owns the writes. Server settings and per-bot
publication permissions live in the gateway's state. Artifacts carry a device
or bot owner ID; the desktop center lists them without copying the server's
database into the desktop profile. An artifact moved from this computer keeps
its ID, versions, comments, and previews, but not its sharing state.

Desktop export and reset do not include server artifacts. The server API does not
provide a database snapshot; back up the gateway volume separately while its
writer is stopped, together with the rest of your bot server data. Turning
hosting or a bot's publication permission off preserves pages. Unpairing leaves
the server running; explicit server removal with data deletion removes its
artifact data too. See [bot server management](bot-fleet.md#update-disconnect-and-remove).

## Remote workspaces data

Each [workspaces environment](remote-workspaces.md) keeps a whole Maestrly
profile of its own on the server, not on this computer:

| Data | Where it is kept |
| --- | --- |
| The host's profile: conversations, messages, memory, notes, settings, model accounts and their keys, skills, MCP servers, and the agent's browser profile | The environment's home volume, `maestrly-env-<id>-home`, mounted at `/home/bot`. Secrets are encrypted with the keyring of the environment, as in a bot environment. |
| Files of plain chats and worktrees of conversations | The same home volume, inside the profile |
| Workspaces added from the server's **Workspaces** folder | The environment's own folder of the server (`<MAESTRLY_GATEWAY_WORKSPACES_ROOT>/<id>`; `/srv/maestrly/<id>` on a VPS that Maestrly set up), as ordinary files owned by uid 1000. An environment created before these folders keeps the whole `MAESTRLY_GATEWAY_WORKSPACES_ROOT` until you move it. Deleting an environment never deletes its folder. |
| The environment's record, kind, limits, idle stop, color, and folder mode | The gateway's database (`environments`, schemas 11 and 13) |
| Uploads in progress | A hidden `.maestrly-upload-<id>.part` file next to the destination, and its record under `host-file-uploads/` in the profile. An upload untouched for 7 days is removed with its partial file. |

This computer keeps only what it needs to show the host: its own id for each
paired server (in `fleet.servers`, removed when you disconnect that server) and,
for each conversation of the host you opened, the drawer's width and open
state for as long as the window runs. Conversations and messages of the host
are never stored here. The drawer tabs a conversation has open are kept by the
host, with the conversation.

Files moved with the **Files** tab are the exception, because you ask for them:

| Data | Where it is kept on this computer |
| --- | --- |
| The transfer queue: each transfer, its paths, size, state, checksums, and which of its parts arrived | The `host_transfers` and `host_transfer_ranges` tables of the app database. **Clear finished** in the **Transfers** list removes finished ones. |
| A download in progress | A hidden `.maestrly-<id>.download` file in the Downloads folder, renamed to the file's name once it is verified |
| Files opened from the server | `maestrly-remote-files/<id>/` in the system's temporary folder |
| Downloaded files | The Downloads folder, as ordinary files |

Archiving a workspaces environment removes its container and keeps its home
volume; deleting it forever removes the volume and everything in the host's
profile. Neither touches the files under the server's **Workspaces** folder.
Both remove the environment's Docker network, which holds no data. Back up that
folder and the environment's home volume to keep both.

## Connected computers

The profile's identity among the owner's [connected computers](connect-computers.md) is `peer.identity` in
`app_settings`: its random device id, its name, and its self-signed certificate. Its private key is
`peer.identity.key`, encrypted with the OS keyring through Electron `safeStorage`. Without secure storage, the profile
has no identity: it cannot share itself or pair. When the keyring loses the key, the profile gets a new identity the
next time it needs one, and every computer must pair with it again.

`peer.records` lists the paired computers: device id, name, operating system, certificate and its fingerprint, the
addresses and port it was last reached at, color, when it was paired and last seen, whether it shares itself, and the
SHA-256 hash of the token this computer issued it. The token this computer uses to reach each one is
`peer.token.<deviceId>`, encrypted through the keyring. `peer.hosting` records whether **Let my other computers use
this computer** is on, and `peer.port` the port chosen under **Advanced**, empty for the default. **Remove** deletes a
computer's record and token.

While another computer uploads a file to this one, the partial file is a hidden `.maestrly-upload-<id>.part` next to
the destination, and its record is under `host-file-uploads/` in this computer's profile; an upload untouched for 7
days is removed with its partial file. Folders it downloads are packed under `host-file-archives/` first; an hourly
sweep removes what an interrupted packing left there.

## Runner

**Settings → Runner** keeps its choices in `app_settings` under `runner.*` (`enabled`, `executor`, `slots`,
`jobCpus`, `jobMemoryBytes`, `gpu`, `storageDir`, `storageCapBytes`, `blobRetentionHours`, `cacheRetentionDays`;
`runner.blobCapBytes` is still read as a fallback if `storageCapBytes` was never set). Which bots a computer runs jobs
for is kept on the bot server, not on the computer.

The storage folder, `runner/` in the profile unless you choose another, holds:

| Data | Where it is kept |
| --- | --- |
| Files of past jobs' inputs, by SHA-256, per bot and server | `blobs/<scope>/`, expired after **Keep input files for** (24 h by default) and evicted first under **Maximum storage** |
| Named caches of Native jobs, per bot and server | `caches/<scope>/<name>/`, expired after **Keep named caches for** (7 days by default) and evicted least-recently-used under **Maximum storage** |
| A job's folder, log, and output archive | `jobs/<job>/`, removed when the job ends |
| The jobs this computer holds, to report them after a restart | `state.json` |
| The last 20 jobs that ended here: bot, server, first line of the command, how it ended, its times, peak memory, and CPU time | `history.json` |
| The end of each of those jobs' logs, at most 1 MiB | `history/<job>.log`, removed with its entry |
| Which server and bot each scope belongs to | `scopes/<scope>.json` |

Named caches of Container jobs are Docker volumes named `maestrly-runner-<scope>-<name>`, and each job's container
carries the label `maestrly.runner.job`; at startup the runner removes the containers of jobs it no longer holds.
When a bot's link to this computer ends, the runner deletes that bot's files, caches, volumes, and recent jobs with
their logs.

## Drawer browser history

The drawer browser keeps one history for all conversations, like its shared
session. `browser-history.json` in the application profile (created `0600`)
holds each visited `http`/`https` page without its fragment: its URL, title,
visit and typed-visit counts, last visit time, and favicon address. Favicons are
stored there too, as images of at most 32 KiB, for up to 500 sites. Error pages
and tabs that delegated agents open are not recorded. The history keeps at most
5,000 pages, dropping the least used and least recent first, and is written a
moment after each change and when the app quits.

Remove a page from the address bar suggestions with **Shift+Delete** or the ×
button; removing a search removes every visit of that query. **Clear browsing
data** in the browser toolbar deletes the whole history together with the
browser's cache, cookies, and storage. Exports do not include the history. Reset
deletes the file. A file that cannot be read is kept
as `browser-history.json.corrupt` and the history starts empty.

A conversation of a [workspaces environment](remote-workspaces.md) browses on
the server, so its visits, and the requests for its search suggestions, belong
to the host's profile rather than this computer's.

## Temporary tool output

Large built-in chat tool results are saved under `chat-tool-output` so the agent
can read beyond the shortened chat preview. These files are temporary: the app
retains at most 256 MiB and 2,000 files, removing the oldest first, and expires
files after seven days. Cleanup runs at startup, hourly, and when saving output;
it also applies to files accumulated by older versions. Files above 16 MiB are
not saved, and the preview reports when full output is unavailable.

Images returned by tools (such as browser or desktop screenshots and
`read_media`) are cached on disk under `chat-tool-images` rather than held in
RAM. They survive app restarts while unexpired, expire after 24 hours without
access, and are capped at 256 MiB and 512 files (oldest evicted first). Cleanup
runs at startup, hourly, on deletion of owning messages or conversations, and on
local data reset.

Conversation history and project files are retained, but paths in older tool
messages can stop working after expiration or eviction. Save any output you need
to keep in your project. Cleanup failures do not interrupt tools; if space cannot
be reclaimed, the app stops saving full output until storage is available.

## Processes a conversation leaves running

A conversation's drawer terminals and the agent's `bash` commands can start
programs that keep running, such as a development server sent to the background
or a command started with `nohup` or `disown`. Closing one terminal keeps them.
A `bash` command ends when its shell exits, even if a program it left running
still holds its output: the agent gets what the command printed and a note that
later output is not shown. Its timeout and the stop button also end it then.
When the conversation is archived or deleted, and when Maestrly quits, Maestrly
ends them: SIGTERM first, SIGKILL three seconds later for what is still there.
Deleting a conversation waits for them to exit before its worktree is removed.

Only processes Maestrly can show belong to the conversation are ended: the
shell of each terminal and what it started, its session on Linux, and the
process group of each `bash` command. Nothing is matched by name or working
directory, so a shared or local checkout and processes of other conversations
are never touched. Programs that leave on purpose keep running: `setsid`,
daemons that fork twice, `docker compose up -d`, tmux and screen. On macOS what
a closed terminal left running is no longer followed, and on Windows neither are
the background processes of `bash` commands. Commands that Codex
runs with its own shell, in Agent mode with full access, are not followed
either, because its runtime is shared by every conversation of the account.

## Temporary files of a conversation

Each conversation's terminals, `bash` commands, Claude queries and Codex
commands run with `TMPDIR`, `TMP` and `TEMP` set to a directory of that
conversation, so what its tools and tests write to the temporary folder is
removed when the conversation is deleted. Archiving keeps it. The directories
sit in a private folder of the profile under the system's temporary folder
(`maestrly-<uid>-<id>` on macOS and Linux, `maestrly-<id>` on Windows), or under
`/tmp` when that path would be too long for the sockets programs create there.
At startup Maestrly removes the directories of conversations that no longer
exist. Programs that write to `/tmp` directly, ignoring `TMPDIR`, are not
covered, and the folder is not used when it is not a private directory of the
current user.

## Turn snapshots

To [undo a turn's file changes](chat-context.md#undoing-a-turns-file-changes),
Maestrly snapshots a conversation's folder when each turn starts and ends. The
snapshots are Git objects in `turn-snapshots/` in the application profile, one
store per repository (shared by its worktrees) or per folder without Git, with
folders readable only by the current user. Nothing is written in the project's
`.git`: the snapshots read its index and its objects, so unchanged tracked files
take no extra space. Files above 10 MB are listed without their content.

Snapshots are kept for 7 days and 2 GB in total, removing the oldest first. An
expired turn keeps its list of changed files but can no longer be undone.
Cleanup runs a minute after startup, every hour, and soon after a conversation
is deleted; it removes the snapshots no turn uses and the stores no conversation
uses. **Settings → Chat** shows the space they take, clears them, and turns
snapshots off. Reset removes the folder, and exports do not include it.

## Upgrades and reset

SQLite upgrades are forward-only and transactional. If an upgrade fails, close
the app and investigate a copy of the complete profile. Downgrading can be unsafe;
restore a backup made with the older version instead of opening a newer profile.

Reset previews removal of app-owned state and preserves repositories/worktrees.
It does not securely erase filesystem snapshots, OS backups, provider records,
Git remotes, or credentials owned by CLIs and other tools. Remove those through
their owning systems. See [Privacy](../PRIVACY.md).

## Recovery

1. Stop all Maestrly processes using the affected profile.
2. Copy the complete profile and relevant project directories before changing them.
3. Verify export checksums and preserve the original export.
4. Reproduce and repair with a disposable profile or copied database.
5. Restore profile and project data separately, then verify conversations, notes,
   assets, repositories, and worktrees.

Do not copy individual SQLite files while the app is running. Database sidecars
and app-owned assets must remain consistent with the main database.
