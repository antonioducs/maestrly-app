# Remote bots (bot fleet)

A bot is a Maestrly agent that runs in Docker on this computer or on a Linux server. Bots on a server keep working when your computer is off; bots on this computer stop when it sleeps or shuts down. Bots run in **environments**: an environment is one container with one Maestrly desktop, one home folder, and one set of model accounts, skills, and MCP servers. Up to eight bots can share an environment; each keeps its own conversation, models, memory, routines, screens, and browser with its site logins. You install and update one desktop app to control them all. A bot can also [work in the projects of your computers](#work-in-the-projects-of-your-computers) that give it access, without any of them being reachable from outside.

**Experimental:** The **Bots** tab shows a flask icon titled **Experimental**. Back up your bot data before changing or removing a server.

A bot's conversation header offers **Open chat in new window**. The window stays
open while you view other bots or workspaces, including live messages and pending
questions. The bot's computer stays in the main app and keeps streaming while that
bot is shown there. Closing the window returns the conversation to the main app and
preserves unsent text and attachments. See [separate chat windows](chat-context.md#separate-chat-windows).

## Send and download files

Drag files onto a bot's message composer or choose them with **+**. You can send
attachments without typing a message. Supported inputs are PNG, JPEG, WebP and
GIF images, PDFs, and UTF-8 text or source-code files (including Markdown, JSON,
CSV and YAML). DOCX, XLSX and ZIP are not supported as incoming attachments.

| Limit | Maximum |
| --- | --- |
| Image | 5 MiB |
| PDF | 10 MiB; four PDFs per message |
| Text or code file | 256 KiB |
| One message | Eight files and 20 MiB total |

PDFs use the same processing as desktop chats: supported models receive the
document; other models receive text extracted in the bot's environment. Scanned
PDFs without a text layer need a model that can read the document; automatic OCR
is not included. An unreadable or password-protected PDF is marked **Not sent**.
Its queued copy stays available to download or remove, and later messages can
continue without repeatedly retrying the invalid document.

Ask the bot to share a generated file. It uses `bot_share_file` with a file in
its conversation directory, and a download card appears in the conversation.
Published files can be any format, including PDF, ZIP, DOCX and XLSX, up to
100 MiB each. Clicking **Download** saves to this computer's Downloads folder.
Existing files are preserved with a numbered suffix, and files are never opened
automatically. Download buttons also appear on document attachments you sent.
After downloading, **Show in folder** reveals the saved copy in your file manager,
including its numbered suffix when an older file already existed.
The app remembers downloads across navigation and restarts. It checks that the
saved copy still exists when the card appears or the window regains focus; a
deleted or moved copy is no longer shown as saved. Downloads are tracked separately
for each paired bot server.

Shared videos (MP4, M4V, WebM and MOV) also play in the conversation. When the
card scrolls into view, the app copies the video to a private cache in its data
folder and shows the first frame with its duration. Click it to open the player,
which has play and pause, a seek bar, playback speed from 0.5× to 2×, volume and
full screen. In the player, Space or K plays and pauses, the arrow keys move
5 seconds, J and L move 10 seconds, M mutes, F switches full screen, `<` and `>`
change the speed, and Esc closes it. A cached video still plays while the bot is
offline. The cache keeps up to 1 GiB and drops the least recently watched videos
first. It is cleared when the bot is removed, when this computer disconnects from
the server, and when local app data is reset. A format the app cannot decode
shows a message, and **Download** still saves the file. Bots on versions before
video support publish videos without a video type; the app recognizes them by
their extension.

While a file downloads, its card shows a progress bar with the amount received,
the speed, and the estimated time left; it shows **Waiting for data…** when the
bot stops sending. The transfer continues if you open another conversation or
reload the window, and the card resumes showing it when you come back. Clicking
**Download** again while a file is downloading does not start a second copy.
**Cancel** stops the transfer and removes the incomplete file. When a download
finishes or fails, a system notification appears unless a focused window already
shows the file's card; clicking the notification for a saved file reveals it in
its folder. Cancelling or disconnecting does not show a notification.

Transfers use the paired gateway connection: the same flow works with Docker on
this computer and with the SSH tunnel to a VPS. No public link or artifact-hosting
setting is required. The bot's environment must be running and reachable.
Disconnecting this computer cancels its active transfers and removes incomplete
downloads; click **Download** again after reconnecting.

Files a bot's browser downloads are saved straight to the environment's
`~/Downloads` folder, numbered when a name is taken, without a "Save as" dialog;
the bot shares them with **bot_share_file** like any other file.

Published files are snapshots, so changing the source does not change an existing
download. They survive environment restarts and updates in the bot's persistent
data. Each bot can retain up to 200 published files and 1 GiB total by default
(configurable to 1, 2, 5, 10 or 20 GiB in **Files → Space and cleanup**); a
publication that would exceed a limit is refused with the exact limit that
stopped it. Open **Files** in the conversation header to browse, search, filter,
sort, download, reveal in the conversation, or delete the files a bot shared,
either in **This conversation** or across the **Whole bot**. Deleting a file
frees the bot's space and marks its card in the conversation as deleted while
keeping any copies you already downloaded on this computer. By default, deleting
a routine run's conversation or a conversation with another bot also deletes the
files shared there. Permanently deleting the bot or its environment removes
these snapshots. Include the environment volume in backups. The mobile app has
the same Files sheet; see [Mobile app](mobile.md#what-it-does).

Documents and downloads require the desktop, gateway and running environment
image to support files. If the app asks you to update, update the server and
restart the environment onto the current image. Older versions can continue
exchanging images and text messages.

## Set up the bot server

Open **Settings → Bot servers** and choose where bots will run. The desktop app sets up the gateway, connects this computer, and keeps the server on the app's version. Each environment has a **4 GiB memory limit by default** and 1 GiB of shared memory; budget more for open browsers and other programs. Each bot's Chromium takes roughly 300 to 500 MiB and, once a bot has used it, stays open until the bot pauses or its environment restarts. The included desktop uses CPU rendering; no GPU is required. Downloading the bot runtime requires substantial disk space, and each environment needs its own persistent home volume. An artifact-only setup downloads just the gateway image.

### On this computer

Choose **This computer**. Docker must be installed and running; Maestrly does not install it here. If Docker is missing, use **Download Docker**, install it, then **Check again**. Maestrly checks Docker and the Compose plugin before enabling **Install bot server**:

| Docker check | What to do |
| --- | --- |
| Docker not found | Install Docker, then **Check again**. Docker Desktop, OrbStack, Colima, Rancher Desktop, and Docker Engine are supported. |
| Docker is not running | Start Docker, wait for it to finish starting, then **Check again**. |
| No permission (Linux) | Add your user to the `docker` group, sign in again, then **Check again**. |
| Compose plugin missing | Install the Docker Compose plugin, then **Check again**. |
| Development fleet running | An unpackaged app does not install beside `npm run bot-fleet:dev`, which uses the same local images. Stop its gateway with `docker compose -p maestrly-fleet-dev stop` (or remove the fleet and its data with `npm run bot-fleet:dev -- down`), then **Check again**. |

**Install bot server** writes the bundled Compose project under the app's data directory, downloads the required images of the app's version from GHCR, starts the gateway on a loopback port, and pairs this computer automatically. An unpackaged development build instead uses local images and builds missing ones with `scripts/bot-fleet-images.mjs`. Progress continues if you leave Settings; use **Cancel** while it runs, **Try again** after a failure, or **Back** to change your choice. A failed or cancelled attempt may leave files, images, or a running gateway; **Try again** reuses them. Bots stop when this computer sleeps or shuts down. The **Server** page says **Bots run here** and warns about that limit.

### On a VPS

Choose **A server (VPS)**. Get a Linux VPS from a provider that gives you SSH access. Use Ubuntu 22.04 or later or Debian 12 or later on x86_64 or arm64, with a root login or a user with passwordless `sudo`. Plan for at least 4 GB of memory and 20 GB free disk space; allow outbound access to your model providers and GHCR. Enter **Server address**, **User**, and **Password**. Under **Advanced options**, change **SSH port** or choose **Use a private key instead** and provide **Private key** and, if needed, **Key passphrase**. Maestrly uses these credentials for setup only.

Choose **Install on the server**. Maestrly checks the server, installs Docker Engine and Compose from Docker's installer when needed, writes Compose files under `/opt/maestrly-bots/`, pulls the required images of the app's version from GHCR, starts the gateway, and pairs this computer. It generates a separate ed25519 administrator key, authorizes it on the server, and stores the private key with the OS keyring when available. The app pins the server's SSH host key fingerprint on first use. If secure storage is unavailable, the key lasts only until the app closes; after restarting, the panel asks you to sign in again: use **Set up again** with the server's password or key. The setup progress shows the host key fingerprint and can be cancelled or retried like an install on this computer.

The gateway stays on the server's loopback port `7443`. The desktop app reaches it through an SSH tunnel from `127.0.0.1` on this computer and shows **Reconnecting to the server…** when SSH drops. Installer setups need no Tailscale or HTTPS certificate. On a second computer, installing against an existing `/opt/maestrly-bots/` starts the gateway if needed and only pairs that computer; it does not replace the server's images or network setting.

### Several servers

This computer can be paired with several bot servers at once: the one Maestrly installed, on this computer or on a
VPS, and any number of servers that already run elsewhere, such as another computer or another VPS. Maestrly installs
one server; the others are paired with their address and a pairing code. All of them stay connected at the same time.

- **Add a server** in **Settings → Bot servers → Add server**. While Maestrly has installed no server, it offers the
  same choice as the first setup; otherwise it pairs a running server. **Settings → Bot servers** shows one server at a
  time, chosen at its top, with its devices, **Pair a phone**, and **Disconnect**. The installer's controls (update,
  network access, **Set up again**, and **Remove bot server**) show on the installed server only. Disconnecting one
  server leaves the others connected.
- **One server is paired once.** A current gateway announces an installation id that stays the same whatever address
  reaches it, so pairing a server already paired at another address, such as its Tailscale name and its IP address, is
  refused before its pairing code is used. Pairing a server again at a new address after it refused this computer keeps
  it as the same server. A gateway from before this id cannot be told apart this way.
- **The Bots tab shows one server at a time**, chosen in the switcher at its top, which appears with two or more
  servers. Each server shows its address, its connection, and how many inbox items wait for you there; the tab's badge
  counts them on every server. This computer remembers the choice. Switching closes a bot or environment open from the
  previous server; a bot open in its own window stays open.
- **The machine switcher** of the **Chats** and **Workspaces** tabs lists the workspaces environments of every server,
  each under its server's name, and shows the chosen environment's server beside its name.
- **Phone dictation**: the dictation settings show the key each server keeps for its phones, one row per server.
- **Artifacts**: each server hosts its own. See [Several servers](artifacts.md#several-servers).

Bots, environments, owner memory, and devices belong to their server; they do not move between servers. The mobile app
pairs with each server itself.

### Artifact hosting

The installer offers hosting bots and artifacts together, or artifacts only.
The latter installs just the gateway image and creates no bot environment.
Creating the first bot then downloads the bot image recorded in the server's
`installed.env`, preserving compatibility with the installed gateway. Existing
artifacts stay available during that download.

New installations enable artifact hosting and copy only the desktop's sharing
name and default link expiry. Joining an existing installation leaves those
settings alone. Upgraded servers keep hosting off until you enable it in
**Settings → Artifacts → Bot server**. The installer update adds the artifact
port mapping to older installations; reconnect after updating if needed.

The gateway embeds the artifact host and stores its pages in `/data/artifacts`
in its persistent volume. The gateway image also ships the whiteboard canvas
(about 18 MB) in `/app/whiteboard-viewer`, which the host serves for every
[whiteboard](artifacts.md#whiteboards). The device API port (7443) also serves the artifact
viewer under `/a/`, `/c/`, `/_maestrly/shell/` and `/robots.txt`, so the
desktop, and any route you expose to the gateway, reach bots and artifacts at one
address. The desktop opens server pages through its gateway connection whenever
the gateway serves the viewer.

The artifact host keeps its own listener, port 4010 inside Docker, separate from
the device API (7443) and bot API (7444), for older desktops. The container
listens on `0.0.0.0`, but installer setups publish it only on the Docker host's
loopback. For Docker on this computer, the installer chooses a free port starting at
4011, leaving port 4010 to what earlier desktop versions used.

For a VPS, a second, independent SSH tunnel forwards a local loopback port
(normally 4011, or another free port) to server port 4010, or the port recorded
in `MAESTRLY_ARTIFACTS_PORT`. An artifact tunnel failure does not take down the
gateway tunnel, and a current gateway does not need it: the desktop opens pages
through the gateway tunnel. Visitor links need external access and a manually
configured public address. See [server artifact setup](artifacts.md#hosting)
and the [Tailscale example](artifacts.md#reach-the-server-from-another-device).

Each bot has a **Publish artifacts** setting. New bots default to whether the
server has artifact hosting enabled; migrated bots start with it off. Enabled
bots receive seven artifact tools, excluding `artifact_open` (plus the
whiteboard tools except `whiteboard_snapshot`), stamp their own name on new
artifacts, and can read, update, and collaborate on any artifact on the server,
while deletion and sharing stay owner-only. The desktop's bot publication card
opens the external viewer. Desktop conversations publish on the same server,
which is the only place artifacts are hosted, and so do the chats of a
[workspaces environment](remote-workspaces.md), with a token the gateway gives
that environment for the agent tools only; **Settings → Artifacts** offers an artifact-only setup when
no server is paired.

Turning hosting off keeps its data. Disconnecting or unpairing this computer
leaves server hosting running. Explicit server removal with data deletion also
removes the artifacts; desktop export and reset do not back up or erase them.

### Update, disconnect, and remove

When bots can be updated, the **Bots** tab shows an arrow icon, and the bots sidebar and the **Server** page show **Update available** with an **Update bots** button (**Settings → Bot servers** offers the same button). One click does everything:

1. When Maestrly installed the server and it is older than the desktop app, it updates the server. A packaged app pulls the required images of its version from GHCR and recreates the gateway; an unpackaged app uses local images.
2. It then schedules every running environment whose container runs an older image than the server offers. Each environment restarts on the new image as soon as none of its bots is working, waiting for your answer, or under your control. Its home volume keeps accounts, site logins, files, and every bot's conversation.

While an environment waits, the Bots tab and its sidebar entry show a clock, and its environment view shows **Update scheduled** with the bots it waits for and since when. Messages you send still arrive and start turns. Scheduled routine runs are skipped as busy, and messages between bots wait on the server until the environment has restarted. **Update now** restarts the environment at once and interrupts what its bots are doing; **Cancel update** keeps it on its current image. The server finishes a scheduled update on its own, even while your computer is off. A stopped or failed environment moves to the new image the next time it starts. An environment on a server that cannot schedule updates keeps **Update environment**, which restarts it at once after you confirm.

#### Model runtime updates

Bots keep Claude Code and Codex current on their own, without waiting for a Maestrly release, so new models such as a new Claude Opus work as soon as their provider publishes the runtime they need. About a minute after an environment starts, and every six hours after that, it checks the latest stable release of each runtime on npm. A newer release is downloaded into the environment's home volume, checked against its published SHA-512 hash, and tested before it is used: the binary must report its version and, for Claude Code, start a session that lists models, without any account. Nothing is interrupted: a turn in progress finishes on the version it started with. Claude Code switches for the next turn; Codex switches once none of the environment's bots is working, waiting for you, or compacting.

A bot never runs an older version than its image ships. After **Update bots** moves an environment to a newer image, the image's version is used again when it is not older, and the downloaded one is removed once nothing uses it. The bot's own settings window (**Settings → Components**) shows each runtime's version, "Included in the bot image" while the image's is in use, and offers **Check for updates**, **Update automatically**, and **Go back** to the previous downloaded version. A release that fails its checks or that you go back from is skipped by automatic updates until a newer one appears. On your computer, the **Components** tab of the environment's settings (or **Model runtimes** in its overview on older environments) shows the version of each runtime the bots run, whether it comes from the bot image or was updated, the installed version they switch to when work in progress still keeps the previous one, its last check, and per-runtime **Check for updates**, **Update**, installation when missing, cancellable operations, and the available rollback. A per-runtime check discovers releases; **Update** installs the selected release. The automatic-update preference controls scheduled installation. The older Overview check still asks the environment to check and install when automatic updates are enabled. The section needs a server and a bot image that report runtimes; update both, and restart the environment onto the new image, to see it. On a server you manage, `MAESTRLY_GATEWAY_BOT_RUNTIME_UPDATES=off` stops automatic checks in every environment; manual checks in a bot's settings still work.

Google Antigravity ACP uses the same update controls and schedule after it is
installed by a Google AI sign-in. It is downloaded on demand rather than included
in the image. New versions come from the ACP registry and canonical Google HTTPS
archives, which have no published checksums; Maestrly records their digest only
after download and compatibility validation. Future verification and repair use
that recorded digest. Existing account sessions survive updates, and ACP
processes switch only when every bot is idle. See [Google AI runtime
updates](antigravity.md#runtime) for the trust boundary and Desktop controls.


Maestrly never downgrades a server. It compares the app with the version the connected gateway reports and with the gateway image named in the server's files, so a server another computer already moved to a newer version is left alone: update the desktop app instead. **Set up again** lets you repeat setup if access needs repair.

**Disconnect this computer** unpairs this device and leaves the gateway, environments, and their data running. On a VPS, Maestrly also tries to revoke this computer's SSH key; if the server is unreachable, check its `authorized_keys` yourself. The local install record and stored key are cleared. **Remove bot server** requires a connected server and a typed `remove` confirmation. It deletes every bot and environment, their home volumes, the gateway and its data volume, the installed images when Docker can remove them, and Maestrly's Compose files; on a VPS it also revokes this computer's key. Remove keys belonging to other computers from the VPS's `authorized_keys` separately. Back up anything you need first. If removal fails partway through, inspect what remains before retrying.

### Network access for bots

Installer setups start with the private-network switch off: **Let bots reach this computer and its local network** for Docker here, or **Let bots reach the server's private network** for a VPS. This sets `MAESTRLY_GATEWAY_BOT_EGRESS=public`. Each environment can reach the public internet and the fleet Docker network, but its network guard rejects the Docker host, private and link-local networks, loopback addresses outside its own container, CGNAT, and cloud metadata addresses. Turn the switch on to set `open` when a bot needs a service on your computer or server, such as Ollama or another local model endpoint. The change reaches each environment when it next starts or restarts; running environments keep their current access until then. A server you manage defaults to `open` unless you set `public` in its `.env`.

### With a server you manage

1. On the Linux server, install Docker Engine and the Compose plugin. Obtain this repository at the same Maestrly version as the desktop app. Pull the published images for that version (`<version>` has no `v` prefix):

   ```sh
   VERSION=0.9.4 # the desktop app's version, shown on its Server page
   docker pull "ghcr.io/antonioducs/maestrly-bot-gateway:$VERSION"
   docker pull "ghcr.io/antonioducs/maestrly-bot-instance:$VERSION"
   ```

   Published images support linux/amd64 and linux/arm64. To build from source instead, run `node scripts/bot-fleet-images.mjs --platform linux/amd64` from the repository root, or use `linux/arm64` on an ARM server. Without `--platform`, it builds for the machine running it. The builder tags `maestrly/bot-gateway` and `maestrly/bot-instance` with the repository version and `:local`; it installs build dependencies inside Docker. If building elsewhere, transfer both images with `docker save` and `docker load`.

2. Copy `deploy/bot-fleet/.env.example` to `deploy/bot-fleet/.env`. Set `MAESTRLY_GATEWAY_IMAGE` and `MAESTRLY_GATEWAY_BOT_IMAGE` to the matching GHCR tags, or to the versioned tags you built; adjust `TZ`, the default environment memory limit, shared memory, and `MAESTRLY_GATEWAY_BOT_EGRESS` if needed. Set `MAESTRLY_GATEWAY_DISPLAY_NAME` to the VPS name shown on the app's **Server** page. Start Compose:

   ```sh
   docker compose --env-file deploy/bot-fleet/.env -f deploy/bot-fleet/compose.yml up -d
   ```

   | `.env` setting | Purpose | Default |
   | --- | --- | --- |
   | `MAESTRLY_GATEWAY_DISPLAY_NAME` | Name shown on the app's **Server** page (up to 64 characters) | Gateway container hostname |
   | `MAESTRLY_GATEWAY_BOT_MEMORY` | Memory limit of each environment that has no limit of its own | `4g` |
   | `MAESTRLY_GATEWAY_BOT_SHM` | Shared memory per environment | `1g` |
   | `MAESTRLY_GATEWAY_BOT_EGRESS` | `open` permits private network access; `public` guards it | `open` |
   | `MAESTRLY_GATEWAY_WORKSPACES_ROOT` | Absolute path of a host directory, owned by uid 1000, under which each workspaces environment gets a folder of its own (`<path>/<environment id>`), mounted at the same path | Empty: files stay in each environment's home volume |
   | `MAESTRLY_GATEWAY_CONTAINER` | Name or id of the gateway's own container, which joins the network of each workspaces environment | Empty: the gateway finds its container on the fleet network |
   | `MAESTRLY_GATEWAY_PUSH` | `expo` sends [notifications](mobile.md#notifications) to paired phones through Expo's push service; `off` sends none | `expo` |
   | `MAESTRLY_GATEWAY_EXPO_ACCESS_TOKEN` | Expo access token for push, needed only when the app's Expo project requires one | Empty |

3. Make the loopback listener available to your tailnet over HTTPS. For example, with a Tailscale version supporting this syntax:

   ```sh
   tailscale serve --bg https / http://127.0.0.1:7443
   ```

   Check the resulting Tailscale HTTPS address and current `tailscale serve` syntax. Keep host port 7443 on loopback; do not publish 7444 or 7680.

4. Run diagnostics, then create a one-use pairing code (valid for ten minutes):

   ```sh
   docker compose --env-file deploy/bot-fleet/.env -f deploy/bot-fleet/compose.yml exec maestrly-bot-gateway maestrly-bot-gateway doctor
   docker compose --env-file deploy/bot-fleet/.env -f deploy/bot-fleet/compose.yml exec maestrly-bot-gateway maestrly-bot-gateway pair
   ```

5. In the desktop app, open **Settings → Bot servers** and choose **I already have a server**. Enter the tailnet HTTPS **Server address**, **Pairing code**, and a **Device name**, then **Connect**. Once paired, a computer can also create codes for other devices: **Settings → Bot servers → Pair a phone** shows one as a QR code for the mobile app. A paired device can control every environment and bot on this gateway. **Settings → Bot servers → Paired devices** lists every phone and computer paired with the server, and removes one you lost. Use `devices list` and `devices revoke <id>` with the same `docker compose ... exec maestrly-bot-gateway maestrly-bot-gateway` prefix to do the same on the server.

### Updates, backups, and removal

Maestrly cannot replace the images of a server it did not install. When the gateway reports a version older than the desktop app, the bots sidebar and the **Server** page say so. Pull both images of the target release, or build them from its source, and set both image tags in `.env`. Recreate the gateway with `docker compose --env-file deploy/bot-fleet/.env -f deploy/bot-fleet/compose.yml up -d --force-recreate` (`--force-recreate` also covers rebuilding the same `:local` tag). Then use **Update bots** to schedule every running environment on an older image: each restarts on the new image once its bots are idle, as described in [Update, disconnect, and remove](#update-disconnect-and-remove). **Restart environment** in an environment view, or on the **Server** page, moves it at once. A restart acts on every bot in the environment, and the app names them before you confirm. When the configured image changed, the restart replaces the container; otherwise it restarts the same one. Either way the home volume keeps accounts, site logins, files, and every bot's conversation. If an update fails after removing the old container, the environment shows as failed, and **Start environment** or **Restart environment** creates a new container on the same home volume. Running environments stay on their current image until they are updated or restarted. The **Server** page compares the version each bot reports with the desktop app version; a mismatch is a compatibility warning, not proof of the bot image version. A separate protocol incompatibility prevents the client from connecting.

A gateway that schedules updates compares each environment's container with the configured image itself, so a rebuilt image with the same version, such as `:local`, also counts as an update. With an older gateway, the environment view offers **Update environment** when the configured image's `org.opencontainers.image.version` label differs from the version the environment reports; unlabeled images and builds with the same version still update through **Restart environment**.

To back up environments from the app, with a schedule, encryption, and restores on a new server, see [Back up environments](#back-up-environments). Those backups leave out the gateway's own records (paired devices, the dictation key, and the backup settings), so to back up a whole server you manage, copy its volumes as below.

Back up the Compose `gateway-data` volume and **every** environment home volume: `maestrly-env-<environment-id>-home`, and `maestrly-bot-<bot-id>-home` for environments that were single bots before the update. The former contains pairing records, environment and bot configuration, schedules, activity, messages, and the secrets required to reach existing containers. The latter contains the environment's desktop profile, accounts, site logins, browser profiles, files, and each of its bots' conversation, queue, and memory. Preserve volume contents and permissions, and restore the gateway data and matching home volumes together before starting the service. Keep backups private. Archived environments keep their home volume and server history; a bot archived on its own keeps its data in its environment's home volume.

Stop the gateway and environment containers before making a file-level copy of these volumes. SQLite uses WAL files, so copying only a live `.sqlite` file can omit committed data. SQLite's backup API can take a consistent database snapshot while it is open; a complete environment backup must also keep the other profile files and queued attachments consistent with that snapshot.

To remove a computer's access, revoke its device or **Disconnect** it in Settings.

**Archive a bot** from its **Settings** tab. This archives only that bot: its environment's Maestrly uninstalls it and stops its screens, and its slot becomes free. Its conversation, memory, and files stay in the environment's home volume. Its routines, background compaction, and memory extraction stop until it is restored. Late replies cannot add memories or activate summaries; model usage already incurred can still be recorded. The environment and its other bots keep running. An environment keeps running, and using memory, even after its last bot is archived; stop or archive the environment to free that memory.

After an environment restarts, its bots wait for the gateway to confirm membership, pause and any active takeover before processing queued work. The gateway also repeats this installation automatically when Maestrly restarts inside the same container. A bot archived or paused while the environment was stopped cannot resume its old queue during startup.

**Archive an environment** from the **Archive** tab of its settings. This stops and removes its container, keeps its home volume, and archives every bot in it. An archived environment uses no memory, and its bots' routines do not run.

**Bot server → Archived environments** lists archived environments with their bots:

- **Restore** recreates the container on the kept home volume and brings back the bots archived with it, in their slots. Bots that had been archived on their own before stay archived. Restored bots reconnect to peers that are still active, and their routines resume from the next scheduled time; runs missed while archived are not replayed.
- **Delete forever** asks you to type the environment's name. It then removes the container, if any, the home volume, and every gateway record of the environment and its bots: routines, routine runs, peer messages, activity, secrets, and owner memory entries scoped to that environment. Global owner memory survives. This cannot be undone.

**Bot server → Archived bots** lists bots archived on their own from an active environment:

- **Restore** puts the bot back in its environment, in its previous slot when free, otherwise in the lowest free slot. Its environment must not be archived (restore the environment first) and must have a free slot. The bot is installed at once when the environment runs; in a stopped environment it is installed when the environment starts, and a bot that is the only one in its stopped environment starts that environment. It reconnects to peers that are still active.
- **Delete forever** asks you to type the bot's name and needs its environment running. The environment's Maestrly deletes the bot's conversation, memory, own folders, Chromium profile with its site logins, and settings; the gateway then deletes its routines, routine runs, peer messages, activity, and gateway token. Files the bot left in the shared home folder, the environment's accounts, skills, and MCP servers, and owner memory stay. A new bot with the same name can reuse its id. When the environment still runs an image from before environments and holds no other bot, deletion removes the whole environment and its home volume, as it did for single-bot containers.

If a home volume was removed outside Maestrly, the lists say so, and a restored environment or bot starts without those files.

To remove the installation, stop Compose and explicitly delete the gateway and environment home volumes only after exporting anything you need.

### Compatibility

The fleet protocol stays at version 1; environments add fields and routes with defaults. The desktop app shows environments only when the gateway advertises the `environments` feature.

| Combination | Behavior |
| --- | --- |
| Current desktop app and gateway, environment on an image from before environments | The environment runs its single bot through its original routes. Adding a bot, the **Apps** screen, and the environment screen ask you to restart the environment first. Archiving that bot stops the environment and keeps its data. A later start on the old image holds the archived bot before reporting the environment as running. Restart onto the current image for the full environment lifecycle. |
| Desktop app from before environments, current gateway | Bots list, chat, and configure as before; configuring a bot changes its environment, which its other bots share. **Start**, **Stop**, and **Restart** of a bot act on its environment when the bot is alone in it. Otherwise **Start** and **Stop** are refused with "This bot shares its environment. Restart the environment instead.", and **Restart** restarts only that bot on a gateway with the `bot-restart` feature (an older gateway refuses it too). **Screen** shows the bot's browser area only. In an environment on the current bot image, **Log in on the bot's screen** opens Maestrly's settings on the environment screen, which that app cannot show; add an API key or bring accounts from your computer instead. Activity history omits environment entries, and memory figures appear only for bots alone in their environment. That app cannot stop or archive environments; on current bot images, an environment whose bots it archived keeps running. |
| Current desktop app, gateway from before environments | The app keeps the interface from before environments: one container per bot, with accounts, skills, and MCP servers in each bot's **Settings**. |
| Desktop app from before the unified desktop, environment on the current image | The **Browser** \| **Apps** switch still works. **Apps** shows the whole desktop, browser window included; **Browser** shows the browser at the top left of its area, at the size of its window on the desktop. |

Desktop apps from before environments can list, restore and delete an archived environment containing exactly one bot through their archived-bot controls. This includes bots archived before the gateway upgrade. An archived environment containing several bots requires an environment-aware desktop app, so a bot shortcut cannot restore or delete its neighbours. Current desktop apps request `separateEnvironments=1` on the archived-bot collection and show archived environments separately.

**Start** can also retry a failed bot in an already running shared environment without restarting its neighbours. Starting an environment that already runs does the same for each of its bots that is not running, which is how the current app's **Start** on such a bot reaches it; its container and running bots are left alone. Other start and stop aliases retain the restrictions above; see [Restart one bot](#restart-one-bot) for restart. A stopped or failed environment must be started before the app offers it for a new bot to join.

The gateway migrates schemas 5 to 23 to schema 24 in place and refuses databases with a newer schema. Schema 8 records when an environment update was scheduled; schema 9 whether a bot may publish artifacts; schema 10 which computers linked which bot for the desktop bridge; schema 11 whether an environment runs bots or hosts workspaces; schema 12 the token a workspaces environment publishes artifacts with; schema 13 each environment's CPU limit, idle stop, color, and (for workspaces) which server folder it mounts, keeping the whole folder for workspaces environments created before; schema 14 the push token and notification choices of each phone; schema 15 whether each device is a phone or a computer, and its platform, as it says when it pairs (unknown for devices paired before); schema 16 which workspaces environments linked which bot for the desktop bridge; schema 17 the moves of bots between environments; schema 18 the conversation of each routine run and each bot's run settings; schema 19 the conversations between bots, the conversation each message between bots belongs to (none for messages from before), and each bot's settings for them; schema 20 the server's dictation key; schema 21 how each bot splits its work into tasks; schema 22 which routine runs and conversations between bots you have seen, counting those from before as seen; schema 23 the computers that run jobs for bots, what each last reported about itself, and the jobs, keeping a job's command and environment variables only until it ends; and schema 24 the backup destination and its recovery key, when and which environments are backed up, and the last backup and restore runs of each environment. Older gateways cannot open a newer schema; back up the gateway volume before upgrading and restore a matching backup to downgrade.

Workspaces environments need the gateway's `workspaces-host` feature and a bot image that can host workspaces. The desktop app offers **Set up workspaces on this server** only with that feature. A desktop app from before it shows a workspaces environment as an environment with no bots; the gateway refuses to add a bot to it. On an image from before it, a workspaces environment fails to start with "This bot image cannot host workspaces. Update the server."

Several workspaces environments on one server, CPU limits, idle stops, colors, and a Docker network and server folder per workspaces environment need the gateway's `workspaces-environments` feature. Without it the desktop app offers one workspaces environment and hides those settings. A desktop app from before it lists the server's first workspaces environment on the server page and still connects to all of them. Each workspaces environment runs on the network `<MAESTRLY_GATEWAY_NETWORK>-env-<environment id>`, which the gateway's container joins under the host name of `MAESTRLY_GATEWAY_INTERNAL_URL`; the gateway finds its container on the fleet network by its own address, or by `MAESTRLY_GATEWAY_CONTAINER`. Bot environments stay on the fleet network. A container created on the fleet network is moved to its own network the next time its environment restarts or updates.

Chats of a workspaces environment publish artifacts with a token the gateway passes to its container in `MAESTRLY_HOST_GATEWAY_TOKEN`; the host removes it from its own environment at startup, so the shells and agents it runs do not inherit it. A container created by an earlier gateway is created again with its token the next time it starts, restarts, or updates. Until then, and on a gateway from before this token, its agents are told that the server is too old to host artifacts.

Environment default compaction models need the gateway's `environment-compaction` feature. Desktop apps without it keep choosing a model in each bot's **Settings**; they show a bot that uses its environment's default as that model, and saving it there makes it the bot's own. An environment on an image without the capability keeps working with its default, but choosing the default from the desktop app asks you to restart the environment first. The maximum context window needs the gateway's `context-limit` feature; desktop apps hide the field without it. An environment running an image without the capability keeps its models' windows, and its settings ask you to restart it.

The unified desktop needs the environment's image to advertise the `unified-desktop` capability. An environment on an
older image keeps its separate **Browser** and **Apps** areas until it restarts onto the current image.

A bot reaches the projects of your computers when the gateway has the `desktop-bridge` feature, the environment's image has the matching capability, and the computer runs a desktop app that answers desktop calls; until all three are updated, the bot's **Projects** settings say what is missing and the bot has no `desktop_*` tools. A computer on an older desktop app never asks for desktop calls, so it is offline for every bot. This adds schema 10 (`desktop_links`) to the gateway database: back up the gateway volume before upgrading, since an older gateway refuses a newer schema.

A bot reaches the projects of a workspaces environment when the gateway has the `host-desktop-calls` feature (announced in `moreFeatures` of `/v1/meta`), the bot's environment has the `desktop-bridge` capability, and the workspaces environment runs an image that advertises `host-desktop-calls`, which it does only with its host token. Until all three are updated, **Workspaces on the server** in the bot's **Projects** settings says what is missing. A desktop app from before it lists a workspaces environment's link among the computers with access, and can remove it. This adds schema 16 (`environment_desktop_links`) to the gateway database.

A bot sends jobs to [runners](#run-heavy-jobs-on-your-computers) when the gateway announces `runners` in
`moreFeatures` of `/v1/meta`, the environment's image has the `runner-jobs` capability, and the computer runs a
desktop app with **Settings → Runner**. Until the gateway and the image are updated, the bot has no `runner_*` tools
and its **Runners** settings say what is missing. A runner reports the job protocol version it speaks when it
connects, and the gateway sends jobs only to runners that speak its own. This adds schema 23 (`runner_links`, `runner_jobs`) to
the gateway database.

[Backups](#back-up-environments) need the gateway's `backups` feature (announced in `moreFeatures` of `/v1/meta`), and its readers of events get `backup.updated` and `backup_run.updated` only when they ask with `backups=1`. Until the gateway is updated, the **Backups** section asks you to update the bot server. A running environment is backed up only when its image has the `environment-backup` capability, with which it writes a consistent copy of its database: on an older image its backups fail with "Update this environment to back it up while it runs", while a stopped environment is backed up anyway. Backups made by a newer gateway's format are listed but not restored until the gateway is updated. This adds schema 24 (`backup_settings`, `backup_environments`, `backup_runs`) to the gateway database.

Restarting one bot of a shared environment needs the gateway's `bot-restart` feature (announced in `moreFeatures` of `/v1/meta`) and an environment on an image from after environments. With an older gateway the desktop app offers only the environment's **Restart**; with an older image it asks you to restart the environment first.

A bot's **Tasks** settings need the gateway's `bot-delegation` feature (announced in `moreFeatures` of `/v1/meta`) and the matching capability in the environment's image. With an older gateway the tab does not appear; with an older image it asks you to restart the environment first. The gateway sends the settings in the bot's profile, and an older image ignores them, so its bot keeps working in the normal mode. Task rows in the conversation need the environment's image from this release; an older image sends a task as an ordinary tool step. This adds schema 21 (`bots.delegation_json`) to the gateway database.

Your computers and phones share which routine runs and conversations between bots you have seen when the gateway announces `owner-seen` in `moreFeatures` of `/v1/meta`. Runs then carry `seenAt` and conversations between bots `seenActivityAt` (the last activity you saw, on that bot's side); `PATCH /v1/bots/:id/routine-runs/:runId` and `PATCH /v1/bots/:id/peer-threads/:threadId` accept `seen: true`, and writing in a conversation between bots also marks it seen. Their `routine_run.updated` and `peer_thread.updated` events tell every device. Older gateways send neither field, and the desktop app and the phone then keep what you have seen on each device. This adds schema 22 (`routine_runs.seen_at`, `peer_thread_sides.seen_activity_at`) to the gateway database.

Editing your last message to a bot needs the gateway's `message-edit` feature and the matching capability in the environment's image. Until both are updated, **Edit and resend** does not appear.

Phones dictate through the server when the gateway announces `dictation` in `moreFeatures` of `/v1/meta`. Paired devices read, set, and remove the server's dictation key with `GET`, `PUT`, and `DELETE /v1/dictation`, and phones send recordings to `POST /v1/dictation/transcriptions`, which answers with the text or a dictation error code. The gateway checks a key with its provider before keeping it, runs at most four transcriptions at once, and writes who set or removed the key to its log. Until the gateway is updated, the phone's **Settings → Dictation** offers only the phone's recognizer and the desktop's dictation settings do not show the server. This adds schema 20 (`dictation_settings`) to the gateway database.

Phones open a bot's screen, to [help it past a sign-in](mobile.md#what-it-does), when the gateway announces `phone-screens` in `moreFeatures` of `/v1/meta` and the bot's environment runs an image with video screens. The phone asks for a screen ticket with the same `POST /v1/bots/:id/screen-tickets` as a computer, adding the `origin` its WebSocket sends, and `/v1/screen` then accepts that one `Origin`. Control takes the phone's takeover, and giving the screen back resolves the bot's open requests for help with the note. Until the gateway is updated, the phone's help card offers only **Mark as resolved**. No schema change.

A bot's reasoning appears in its conversation when the gateway has the `transcript-reasoning` feature and the environment's image has the matching capability. Transcripts carry it as `reasoning` items, which the bot and the gateway send only to a reader that asks for them with `reasoning=1` on the transcript and event routes; an older gateway or desktop app never receives them and keeps working as before. Until the gateway and the environment are updated, a conversation shows the bot's tool steps and text without its reasoning.

## How it connects

```mermaid
flowchart LR
  Desktop[Desktop app] <-->|loopback or SSH tunnel, or private HTTPS for a manual server| Gateway[Bot gateway]
  Gateway <-->|internal API :7444| Environments[Environment containers on private Docker network]
  Environments <-->|authenticated screen and control :7680| Gateway
```

Compose publishes only the gateway's public listener on the Docker host's loopback. An install on a VPS uses an SSH tunnel to that listener; a server you manage can use private HTTPS through Tailscale Serve. The internal listener and each environment's control port stay on the Docker network. Screens have no port of their own: the gateway brokers short-lived screen tickets and streams each screen through an authenticated tunnel on the environment's control server, where a screen encoder runs only while the screen is open.

### Listeners and screens

| Listener or display | Where | Reachable from |
| --- | --- | --- |
| Public API and screen proxy, port `7443` | Gateway container | Published by Compose on the Docker host's loopback (`MAESTRLY_GATEWAY_BIND`); the desktop app uses a local port or an SSH tunnel. For a server you manage, expose it privately, for example with Tailscale Serve. Clients on the fleet network are refused. |
| Internal API, port `7444` | Gateway container | Fleet Docker network and loopback only. Each bot authenticates with its own gateway token; a workspaces environment, with its own token, reaches only the artifact routes. |
| Control server, port `7680` | Each environment container | Fleet Docker network. Every request needs that environment's control token, which only the gateway holds. |
| Environment display `:0`, 3840×2400 | Each environment container | Inside the container. A 3×3 grid of 1280×800 tiles: tile 0 shows the environment screen (Maestrly's settings) and tile *k* the browser of the bot in slot *k*. |
| Apps displays `:1` to `:8`, 1280×800 | Each environment container, one per bot slot | Inside the container. Each has its own window manager, taskbar, and session bus. |
| Desktop socket `~/.cache/maestrly-bots/<bot-id>/desktop.sock` | Each environment container, one per bot | Inside the container. A Unix socket readable only by its owner, used by the bot's dock, link opener, terminal windows, and browser window. |
| Screen encoders, one per open screen | Each environment container | No network access: each talks to the environment's Maestrly over pipes. |

Each screen, the environment screen, a bot's browser area or its apps display, streams through a screen encoder that captures its display with X shared memory and encodes H.264 in software (x264). The encoder starts when the gateway opens a screen tunnel for that screen, is shared by its viewers and its controller, and stops 60 seconds after its last client leaves. Images from before video screens ran VNC servers on loopback ports 5900 to 5967 instead; current images listen on none of them.

## Environments

A server can also run your own chats and workspaces, in **workspaces environments** that hold no bots, one per scope
of your work: see [Remote workspaces and chats](remote-workspaces.md). They appear under **Workspaces** on the server
page and never in bot lists; the rest of this section is about the environments bots run in.

An environment is the unit of sharing, isolation, and resources. When you create a bot, choose **New environment** to give it its own container, accounts, and files, or **Existing environment** to add it to one that is already set up and signed in. A bot joining an existing environment needs no new container and no new model sign-ins; it signs in to websites in its own browser.

| Shared by the bots of an environment | Each bot's own |
| --- | --- |
| The container, its one Maestrly process, and its memory limit | Name, role, instructions, tint, approval ceiling, and the peers in **Conversations with other bots** |
| The home folder (`/home/bot`), its files, and the tools installed there | Conversation, queue, pause, and screen takeover |
| Model accounts: API keys and subscription sign-ins | Model selection and compaction model |
| Skills and MCP servers | Bot memory, routines, and requests in **Awaiting you** |
| The built-in browser and its site logins, only on a server that keeps bots on it (`MAESTRLY_GATEWAY_BOT_BROWSER=electron`) | A desktop with its own Chromium as a window, with its profile, tabs, and site logins (a **Browser** area and an **Apps** screen on older images) |
| The environment screen (Maestrly's settings) | Its gateway token and peer message budget |
| Start, stop, restart, update, archive, and delete forever | Archive, restore, and delete forever of the bot alone |

An environment holds at most **8 active bots**, one in each display slot from 1 to 8; archiving a bot frees its slot. Its memory limit applies to the whole container. It is the server default (`MAESTRLY_GATEWAY_BOT_MEMORY`, 4 GiB in the supplied Compose file) unless you choose another limit in the environment view. The app offers the server default and 2, 4, 8, 12, or 16 GB, which are binary gigabytes (GiB); the gateway API accepts any whole number of bytes from 2 GiB to 64 GiB. A new limit applies to the running container at once, with a swap limit of twice the memory limit. If Docker refuses the change, the container and the setting both keep the previous limit.

**Bots in one environment trust each other.** They run as the same Linux user in the same container, so a bot that can run commands can read the other bots' files and conversations, operate their screens, and act as them toward the gateway. Use separate environments for work that must stay apart, for example one per company or client. See [Security and data](#security-and-data).

Each bot is told which other bots share its environment and that its home folder, files, accounts, skills, and MCP servers are shared with them, while its conversation, memory, screens, and site logins stay its own (with the built-in browser, site logins are shared too).

### Screens of a bot

Choose **Computer** in a bot's conversation header to watch its computer beside the chat. Each panel has its own
header; a thin divider separates them. Drag the divider, or focus it and use the arrow keys, to adjust their
widths; Home and End move it to either limit. The app remembers the preferred split for each server and bot.
**Maximize computer** fills the bot view with the screen; **Restore conversation** brings back the chat. Drafts,
image attachments, the reading position, and the screen connection survive this change. Messages continue arriving
while the conversation is hidden.

When the available area is narrower than 841 pixels, a **Conversation | Computer** switch in each panel's header
shows one panel at a time. Widening the window restores the split. The × on the **Computer · name** chip is
**Close computer**: it stops the viewing stream and returns to the chat. If you control the computer, closing it
first asks you to give it back, with the usual optional note; a failed release leaves the computer open. Watching
allows conversation as usual; takeover keeps the bot paused and retains the existing message restrictions, and the
locked composer offers **Give back**, which brings the computer into view and asks for the note. Reconnecting the
bot screen does not take focus from the composer.

Screens stream as H.264 video. The app acknowledges each frame it draws, and the bot server sends a viewer no more than
its link carries: on a slow or distant link, such as Tailscale Funnel, it drops frames for that viewer rather than
letting delay build up, lowers the screen's quality and frame rate while frames keep being dropped, and raises them
again once the link keeps up. On a fast link, a still screen is then refined to full quality; on a slow one it stays at
the stream's quality, so your clicks never wait behind the refinement. Text is sharpest when the screen is shown at its
own size, or a whole multiple of it, on your display. While you control a screen, your pointer takes the shape of
the bot's pointer and moves without waiting for the server; while you watch, the bot's pointer shows where it is.

Under the screen, a bar says who is in control: **name in control** with **Take control** while you watch,
**You in control** with the time and **Give back to name** while you control it, or the name of another device that
has taken it over. The screen's frame turns green while you control it. A tool row for the bot's browser, computer, or
terminal shows **Show on computer** when you hover over or focus it, which opens the computer.

An environment whose image advertises the unified desktop shows one screen, the bot's **Apps** desktop with its
browser as a window. An environment on an older image keeps its **Browser** and **Apps** areas, chosen with a switch
in the computer's header; an image from before environments only has the browser, so **Apps** stays disabled until the
environment restarts. An environment whose image predates video screens opens no screen until it restarts onto a
current image, and says so; a bot server from before video screens asks you to update it first.

A bot's desktop is its own 1280×800 Linux desktop, with a wallpaper in the bot's tint, a dock with **Browser**,
**Terminal**, and **Files**, and the windows of its programs:

- **Browser** shows the bot's own Chromium, the one it drives with `browser_*`, as a window of the desktop; see
  [A bot's browser](#a-bots-browser). Use it as any browser: its tabs, address bar, pages, and sign-in popups are the
  bot's. Copy and paste work between the browser and the other programs of the desktop.
- **Terminal** opens a window on the bot's terminal, the one its terminal tools use: one window per terminal, up to
  eight. Closing a window keeps its shell running, and the dock opens the same shell again.
- **Files** opens the bot's home folder; text files open in a text editor. Links opened by programs on the desktop,
  and the bot's `BROWSER`, open in a new tab of its browser.

When the bot's tools act on its browser or a terminal, that window comes to the front; a terminal it creates opens
without taking the keyboard from the window you are typing in. Nothing comes forward while you control the computer.

#### A bot's browser

Each bot drives a Chromium of its own on its desktop, with its own profile in
`~/.config/maestrly-bots/<bot-id>/chromium`: its cookies, site logins, and history are that bot's only. Maestrly drives
it through a DevTools pipe, never a network port, so no other program of the environment can control it.

- Each of the bot's conversations sees and drives only its own tabs: `browser_tabs` in a routine run or a conversation
  with another bot never lists the main conversation's tabs. A tab a page opens belongs to the conversation of that
  page; a tab you open by hand belongs to the conversation the desktop shows.
- The browser starts when a tool, a link, or the dock needs it and stays open, as the built-in browser does: a restart
  is where sites such as Google sign the bot out. It closes when you pause the bot, unless someone watches or controls
  its screen. Signing in to the browser itself is turned off, so a Google login is a site's login: Debian builds
  Chromium with Google API keys, and with browser sign-in on, Chromium reconciles the web's Google accounts with its
  own at each start. It closes cleanly, saving the cookies sites just
  changed, so the bot stays signed in; only a browser still open 10 seconds later is ended. When Maestrly quits (an
  environment restart, update or stop), it closes the bots' browsers before anything else, and the environment waits
  for them before stopping the bots' screens: a browser whose screen stops first exits without saving. Its tabs reopen
  the next time it starts, with its session cookies (those without an expiry date, which some sites keep a login in),
  as Chrome's **Continue where you left off** does; Chromium would otherwise delete them at each start. If it crashes,
  it starts again with them, at most five times a minute; if you close its window, it stays closed until it is needed.
- Downloads go to the environment's `~/Downloads` folder without a dialog.
- The first time a bot's browser starts, it copies the site logins of the environment's built-in browser, which bots
  shared before this browser existed. Later sign-ins stay with that bot: sign in once in each bot that needs a site.

A server can keep its bots on the built-in browser instead: set `MAESTRLY_GATEWAY_BOT_BROWSER=electron` (see
[the deploy README](../deploy/bot-fleet/README.md)). That browser runs in the environment's one Maestrly process and
shares its cookies with all of its bots; its window on each desktop shows the bot's tabs, opens popups inside it, and
can be moved and resized from 480×320 up to 1280×800. The change applies when each environment restarts.

An environment on an older image has two screen areas instead, shown in the app with a **Browser** | **Apps** switch:

- **Browser** is the bot's own browser window, which it drives with `browser_*`. All browser windows of an environment run in its one Maestrly process and share its cookies, so a site login made in one bot's browser is available to the other bots. Browser popups, such as sign-in windows, open inside the bot's area. The main page answers JavaScript dialogs using the bot’s automatic dialog policy, without opening native windows. Native dialogs in popups are suppressed so they cannot interrupt another screen; popup confirmations are canceled.
- **Apps** is the bot's own Linux desktop. Its `computer_*` tools, its shells, and the programs it starts use this display. Its `BROWSER` opens Chromium with a separate profile for that bot, so these windows open on the right screen; that Chromium profile does not share the cookies of the **Browser** area.

While controlling a screen, click inside it to copy and paste plain text between your computer and the bot. Use **Command+C / Command+V** on macOS, **Ctrl+C / Ctrl+V** on Windows and Linux, or the desktop app's **Edit** menu. Cut also works. For Linux terminals, use **Command+Shift+C / V** on macOS or **Ctrl+Shift+C / V** on Windows and Linux. Clipboard exchange starts only while the controlled screen has focus; a requested copy can finish after you switch to another app. Selecting text in the bot does not update your computer's clipboard, including after copying the same text again or copying with nothing selected; use Copy or Cut explicitly. The screen exchanges CLIPBOARD text only; X11 PRIMARY selections never reach your computer. Pasting from your computer also updates the cached bot clipboard, so a later Copy with unchanged text or nothing selected keeps the pasted text even when the bot reports no change. Watching a screen does not share your clipboard. The environment screen works the same way.

Clipboard text crosses as UTF-8, so accents, emoji, and other scripts copy both ways, up to 1 MB of UTF-8 per transfer. A larger copy or paste shows a warning instead of sending part of it. Files, images, and rich text are not transferred. Your computer's clipboard is read only when you paste; it is not continuously synchronized.

Caps Lock follows your computer's keyboard: letters reach the bot in the case your keyboard types them, including with Shift. The screen does not forward the Caps Lock key itself, so the bot's own Caps Lock stays off, and apps in the bot do not show a Caps Lock indicator.

MCP `stdio` servers belong to the environment and do not receive a bot's display, session bus, or `BROWSER`; neither do GitHub Copilot and Cursor runtimes.

### Existing bots

When the gateway is updated, it moves its database to schema 8 and turns every existing bot into an environment of one, with the bot's id and name. That environment keeps the bot's container (`maestrly-bot-<id>`), home volume (`maestrly-bot-<id>-home`), secrets, conversation, and data; the bot takes slot 1, and existing owner memory stays visible to every bot. An archived bot becomes an archived environment with that bot. Environments created afterwards use `maestrly-env-<id>` and `maestrly-env-<id>-home`. Each environment's default compaction model becomes the model of its migrated bot, or else of its oldest bot with one (active bots first); its bots with that same model then use the default instead of their own copy.

Until you restart an environment onto the updated bot image, its one bot keeps running as before. Adding a bot, the **Apps** screen, and the environment screen ask you to restart (update) the environment first. On its first start with the updated image, Maestrly adopts the existing bot's data as the bot in slot 1; see [bot environment data](local-data.md#bot-environment-data).

### Move a bot to another environment

A bot can move to another environment of its server, or to a new one created for it, for example to group bots by
company. Open the bot's settings, choose **Environment**, then **Move to…**; or drag the bot in the sidebar onto
another environment. Either way a dialog asks where it goes and says what goes with it and what stays; nothing moves
until you choose **Move**.

| Goes with the bot | Stays in its former environment |
| --- | --- |
| Its conversation and history, with its whole working folder (Git repositories and installed packages included), attachments, and generated images | Model accounts: API keys and subscription sign-ins |
| Its queue, transcript extras, published files, and images | Skills and MCP servers |
| Its bot memory | The home folder and the files the bots there share |
| Its settings, pause, routines, peers, links to computers and workspaces environments, and activity, which keep its id | The site logins of the built-in browser, on a server that keeps bots on it |
| Its Chromium profile, with its site logins and the tabs it reopens; caches are left behind | |

The bot keeps its id, so everything that names it (routines, peers, desktop links, activity) follows without change.
Symbolic links in its working folder move when they lead inside that folder; one that leads elsewhere (another
conversation's folder, a file of the environment) stays behind, since what it leads to does not move. Files that other
bots of its former environment could change move as they are.
The owner memories it wrote in its former environment move to the new one. In its new environment it uses that
environment's accounts, skills, MCP servers, and default compaction model; set them up there if they differ.

The move runs on the server and continues if you close the dialog or this computer goes offline; the bot shows
**Moving…** meanwhile, and its conversation is read-only. The gateway pauses the bot (its turn stops, its windows
close, it is uninstalled from its environment), streams a package of its data from one environment to the other,
checking its size and SHA-256 on the way, and installs it in the new environment once that environment holds the same
conversation, memories, and files. Until then any failure puts everything back: the new environment deletes what it
received, a new environment created for the move is removed, and the bot is installed again where it was. Pausing a
bot reads all its files, and the gateway waits up to 10 minutes for it; if its former environment is still busy and
does not answer the install, the bot shows as starting and is installed again once that environment answers. The dialog
then says why it failed, and **Try again** starts over. If the gateway restarts during a move, a move that had not
reached its new environment fails the same way when the gateway starts again; one that had is completed.

Once the bot runs in its new environment, its former environment deletes its copy. If that environment is stopped or
does not answer, the copy waits and is deleted when the environment next starts; the bot is not held back meanwhile.

Both environments must be running, run the same version of the bot image with move support, and the new one must have
a free slot. A bot cannot move while you control its screen, nor when its files, its working folder included, take more
than 32 GB: that move is refused before the bot is paused. Delete what it no longer needs, such as installed packages it
can install again, and try again. The gateway API is `POST /v1/bots/:id/move` with
`environmentId` or `newEnvironment` (feature `bot-move`), and `GET /v1/bots/:id/move` reads the bot's last move; see
[bot environment data](local-data.md#bot-environment-data) for what an environment keeps of each bot.

### Restart one bot

When one bot is stuck, for example its browser stopped responding, you can restart it without interrupting the other
bots of its environment. Open the bot's settings, choose **Environment**, then **Restart bot**; or use **Restart** on
the bot's row of the **Server** page. The confirmation names the bots that keep working.

The environment's Maestrly uninstalls the bot and installs it again, as it does when a bot is archived and restored. Its
turns stop, and so do the terminals and programs of its conversations, its browser (killed if it does not close),
its desktop services, and its display. Then they start again. The bot keeps its conversation, queue, files, memory,
settings, and pause; a turn that was running is not resumed, and the conversation records the restart. A takeover of
its screen ends, and anyone watching its screens is disconnected. While it restarts, the bot shows as **restarting**,
and messages sent to it are refused. Its activity records **Bot restarted**.

What the environment's bots share does not restart: the environment's Maestrly, its MCP servers, its model
connections, and the environment screen. If the problem is there, restart the environment instead. A bot alone in its
environment has no separate action: its environment's **Restart** restarts it, and also moves it onto the current
image.

A restart waits up to a minute for the bot to leave its environment. If it does not, the restart fails, and the
gateway installs the bot again as it is shortly after. The gateway API is `POST /v1/bots/:id/restart` (feature
`bot-restart`); for a bot alone in its environment it restarts the environment.

## Back up environments

The server can back up its environments, on a schedule, to storage you own: your Google Drive, Amazon S3 or an
S3-compatible service (Cloudflare R2, Backblaze B2, MinIO), or Google Cloud Storage. Set it up in **Settings → Bot
servers**, under **Backups**. Each backup is a [restic](https://restic.net/) snapshot: encrypted with a recovery key
that only you and the server hold, and deduplicated, so after the first one a backup uploads only what changed. One
backup holds one whole environment, with every bot in it.

### What a backup holds

- The environment's desktop profile: each bot's conversation, queue, memory, settings, and the conversations of its
  routine runs and of its threads with other bots.
- Model accounts and subscription sign-ins, skills, and MCP servers.
- Each bot's browser profile, with its tabs and site logins.
- The files of the home folder, and the tools the bots installed there (`~/.local`).
- For a workspaces environment, its own folder of projects on the server (`<MAESTRLY_GATEWAY_WORKSPACES_ROOT>/<environment id>`).
- The gateway's records of the environment: its settings, its bots in their slots, their routines, the owner memory
  entries its bots see (its own and the global ones), and the password its keyring is encrypted with. Device tokens
  are not in it: a restored environment gets new ones.

Left out, because they come back by themselves or do not belong to the environment:

- Caches: `~/.cache`, Chromium's caches, and any folder marked with a `CACHEDIR.TAG`.
- What Maestrly downloads or indexes again: Claude Code and Codex runtimes, search indexes, and media caches.
- Dependencies inside projects and chat folders: `node_modules`, `.venv`, `__pycache__`, `.next`, `.nuxt`, `.turbo`,
  `.gradle`, `.pytest_cache`, and `.mypy_cache`. Skills and MCP servers in the home folder keep theirs.
- The list of routine runs (their conversations stay), and bots archived on their own.
- Archived environments, and workspaces environments that still mount the server's shared workspaces folder: give
  such an environment a folder of its own under **Isolation** to back it up, since the shared folder also holds other
  environments' projects.
- The gateway's own records: paired devices, the dictation key, and the backup settings. See [Updates, backups, and
  removal](#updates-backups-and-removal) to back up the whole server.

A running environment writes a consistent copy of its database for each backup, so it keeps working meanwhile. The
rest of its files are read as they are at that moment: a site session that a browser changes during the backup may ask
you to sign in again after a restore. A stopped environment is read as it is, without a lock, so starting it during its
backup can copy its database in the middle of a write.

### Where to keep them

**Google Drive** is the easiest: choose it, select **Sign in with Google**, and pick a folder name (`Maestrly backups`
by default). Maestrly asks only for access to the files it creates (`drive.file`), so it never sees the rest of your
Drive. Backups use your Drive's storage.

**Amazon S3 or compatible** needs a bucket, a folder in it, and an access key. Leave the endpoint empty for Amazon S3,
or enter the service's endpoint (for example `https://<account>.r2.cloudflarestorage.com`). Give the key only what
restic needs, as **Minimum permissions** in the app shows:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["s3:GetBucketLocation"], "Resource": "arn:aws:s3:::my-bucket" },
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": "arn:aws:s3:::my-bucket",
      "Condition": { "StringLike": { "s3:prefix": ["maestrly-backups", "maestrly-backups/*"] } }
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::my-bucket/maestrly-backups/*"
    }
  ]
}
```

**Google Cloud Storage** needs a bucket, a folder in it, and the JSON key of a service account with the **Storage
Object Admin** role on that bucket only.

**Check connection** has the server reach the storage. An empty folder gets a new backup; a folder that already holds a
Maestrly backup asks for its recovery key.

### The recovery key

Setting up a new backup creates a recovery key and shows it once. Copy it or save it as a file, and keep it somewhere
safe, away from the server: it is what restores the backups on a new server, and Maestrly cannot recover it for you.
This computer also keeps a copy in its secure storage, by destination, and never removes it on its own, not even when
you disconnect backups or remove the server; **Show recovery key** reads it from there, or else from the server.
Connecting another server to the same destination offers the copy this computer kept.

### When, and how many

Choose every day at a time, every week on a day at a time, or every 1 to 24 hours; times follow this computer's time
zone. Choose **Every environment, new ones too**, or only some of them. The server backs up one environment at a time
and waits, up to six hours, for one that is updating or changing its bots. Each environment keeps 7 daily, 4 weekly,
and 6 monthly backups by default (**Advanced** changes this); older ones are forgotten after each backup, and once a
week the server reclaims their space and checks the repository. **Back up now** runs one at once.

The **Backups** section shows each environment's last backup, its next one, and a backup in progress, which you can
cancel. A scheduled backup that fails shows a system notification on this computer. **Pause backups** stops the
schedule; **Disconnect** stops it and forgets the destination, while the backups stay there.

### Restore

**Restore from a backup** lists the environments backed up at the destination, from this server and others, with the
date of each backup. A restore brings the environment back as a new one, with its ids, bots, conversations, accounts,
files, routines (rescheduled from now), and owner memory, then starts it. Its bots reconnect to the peers still on the
server.

- **On the same server**, delete the environment first (archive it, then **Delete forever**): a restore never replaces
  an environment, active or archived, nor a bot with the same id elsewhere on the server, and it says which ones are in
  the way.
- **On a new server**, set up backups with the same destination and the recovery key, then restore.
- A workspaces environment's projects come back into its own folder under the server's workspaces folder, which must
  be the same path as on the server it was backed up on. If that folder already has files, choose **Keep the files
  already in** it: they stay, and the projects do not come back.

A restore that fails removes the home volume it created and nothing else; a projects folder keeps whatever it holds.
Restoring one bot alone, or an environment as a copy with new ids, is not available.

## Bot conversation controls

The bot Conversation tab uses the same chat composer as desktop chats. Its model and permission controls change the bot's own conversation. The tools menu controls image generation and per-conversation MCP server availability; Maestrly tools always stay on for bots because their browser, screen, and help tools depend on them. The Skills menu controls per-conversation skill selection and overrides. Slash skill commands use the skills installed in the bot's environment and expand when the bot sends the turn.

Type **@** in the composer to mention another bot. The list shows every other bot, filtered by name or role as you type, each with a tag that says whether its conversation with this bot is enabled. Arrow keys, Enter or Tab, and the mouse pick one, and Esc closes the list. The pick becomes a chip that goes out as `@Name` in the message, which the bot resolves among the bots it may talk to. Picking a bot whose conversation is disabled asks whether to enable it. **Yes, enable** adds it to the bot's **Conversations with other bots** in the settings, which allows the pair on both sides, and then inserts the chip; **No** inserts nothing and leaves what you typed. Names are not unique, so two bots with the same name make `@Name` ambiguous. In a desktop chat, **@** still lists files.

When a bot tracks multi-step work with `todo_write`, the Conversation tab shows its latest to-do list as a checklist, as desktop chats do. The checklist keeps up to 50 items of up to 500 characters. It needs the desktop app, the gateway, and the environment image from the same release; with an older gateway or image, `todo_write` appears as a plain tool row.

A routine run appears as one line with the routine's title, how it runs, and when it ran. With a bot server and environment image that keep [routine runs in conversations of their own](#routine-runs), runs no longer appear here: the conversation shows a notice where a run ended instead. A run whose instructions match the previous run of the same routine says so. Choose **Instructions** to unfold what the routine asked, shown as Markdown that keeps the lines as you typed them. A message between bots, sent or received, names both bots and shows its text as Markdown, with **Open bot** for the other bot. With a bot server and environment image that keep [conversations with other bots](#conversations-with-other-bots) apart, a message the bot sends from your conversation opens one of its own instead: your conversation shows a card for it, with how it stands, **Open conversation**, and the answer the bot brought back. A long message is folded with **Show all**, and one with headings lists its sections as shortcuts. Bots are asked to structure longer messages to each other with headings, lists, or tables; a bot on an older environment image may still send one long paragraph.

Press **Command+F** (**Ctrl+F** on Windows and Linux) in the Conversation tab to search the conversation, as in desktop chats. Enter and Shift+Enter move to the next and previous match, and Esc closes the bar. Matches are highlighted in your messages, the bot's replies and reasoning, compaction summaries, routine instructions, and messages between bots; a folded activity, routine, or long message that contains a match opens by itself. Tool commands and output are not searched. The gateway sends the transcript in pages, so a search first loads the older pages it has not shown yet; on a very long conversation this can take a moment.

To change your last message, hover over it and choose **Edit and resend**, as in desktop chats. Enter sends the edit and Esc cancels it. The bot's reply to that message is removed, along with its tool activity and the notes and requests that followed. The edited text then runs as a new turn and keeps the message's attachments. You can edit only while the bot is idle with nothing queued, and only while your message is the last one the bot received. A routine, a message from another bot, or the continuation after a takeover ends that. You cannot edit messages you typed directly on the bot's computer from here. An edit removes the turn from the conversation only. It does not undo what the turn did elsewhere, such as files it changed, sites it used, or messages it sent to other bots.

Skills and MCP servers belong to the environment. Manage them in **Environment → Settings → Skills** or **Tools**. The composer's manage actions open the corresponding environment section. Changes affect every bot in the environment; your computer's local configuration remains separate. An older gateway or environment keeps the previous provisioning controls and screen-based management until updated.

The environment screen shows only Maestrly's **Chat** settings: accounts, models and agents, tools and MCP servers, skills, prompts, and components. It has no chats, workspaces, or fleet views, so every conversation with a bot goes through Maestrly on your computer. It stays within tile 0 of the environment display, so it never covers a bot's browser area. Closing the window hides it; the bots keep working in their browser windows.

## Trying it locally

For development, with Docker running and the local gateway and bot images built, start an isolated loopback fleet from the repository root:

```sh
npm run bot-fleet:dev -- up
npm run bot-fleet:dev -- pair
npm run bot-fleet:dev -- seed
```

`up` prints the local URL. Enter that URL and the fresh one-use code from `pair` in **Settings → Bot servers**. `seed` creates Dev, Scout, and Ads, each in a new environment named after it, starts a fake model sidecar, and gives Scout a sample tool transcript and pending help request. It uses only synthetic credentials and data. The helper keeps its private connection state in the Git-ignored `.bot-fleet-local/dev-fleet.json` file.

When finished, run `npm run bot-fleet:dev -- down`. It stops the dev gateway, reads a copy of its database, and removes this fleet's environment containers and home volumes, including archived environments and the legacy `maestrly-bot-<id>` names. It removes the fake model, gateway data, network and helper state last. Resources whose ownership is ambiguous stay in place. If records cannot be read or resources remain, it reports them and exits with an error, keeping the gateway data and helper state for another attempt; the gateway stays stopped.

## Use bots from your computer

The sidebar's icon rail has **Chats**, **Workspaces**, and **Bots** tabs. **Bots** shows the server, **Memory about you**, **Awaiting you** requests, and your environments, each with its bots listed under it. An environment header shows its name, status, memory, and bot count; select it to open the environment view. Search matches environment names as well as bot names and roles.

Create a bot with **+**. Give it a **Name** and **What it does**, then choose **Where it runs**:

- **New environment** creates a container for this bot. The environment's name follows the bot's name until you edit it. Progress shows **Creating container**, **Starting desktop**, **Setting up profile**, and **Ready**. Only a new environment offers **Accounts, skills, and MCP** from your computer (see [Bring from your computer](#bring-from-your-computer)).
- **Existing environment** adds the bot to an environment you pick from a searchable list. The bot uses that environment's accounts, skills, and MCP servers, and the dialog shows how many of each it already has. Full, stopped, and older-image environments cannot be picked; the list says why.

Then choose how far it goes without asking, which lists what the bot does on its own and what it asks you about, and the bots it can talk to: search by bot or environment name, check the ones to allow, and remove any from the chips under the field. The footer sums up what will be created.

**New bot in this environment** in an environment view opens the same dialog with that environment chosen. Creation continues on the server if you close the dialog. Set the bot's **Role** later in its **Settings**. The [mobile app](mobile.md#what-it-does) also creates bots, in existing environments only.

The environment view is laid out like a bot's: its overview and, beside it, its screen, with its settings in a panel over both. Its header shows the environment's state and server, **Restart** and **Stop** (or **Start environment** when it is stopped), **Environment settings** (the gear), and **Screen** while the screen is closed. In a window narrower than about 840 pixels, an **Overview | Screen** switch shows one at a time. **Restart**, **Stop**, and archiving each ask for confirmation and name every bot they affect.

- The overview shows an update the server offers at the top, then its bots as up to eight bays, each lit in the bot's color with its status and what it is doing; select a bay to open the bot. The next bay is **New bot in this environment**, or says why no bot can join yet. **Shared by its bots** sums up the environment's accounts, models, skills, MCP servers, default compaction model, and where site logins live (each bot's own browser, or the built-in browser all its bots share); each opens its tab of the settings, and site logins open the screen. **Resources** shows the memory in use against the environment's limit, CPU, uptime, and version, with **Memory limit**. **Disk** shows what the environment takes on the server's disk, split into each bot's own files (with the part its browser profile takes), **Downloads**, a workspaces environment's **Server folder**, and **Shared and system**: the rest of its home folder, with the database that holds every conversation and memory, accounts, runtimes and settings. Environments on an older image or server keep their existing account, skill, MCP, compaction, and runtime controls under **Shared by its bots**.
- The screen shows the environment screen, with **Maximize screen** and **Close screen**. **Take control** operates it without holding or pausing any bot; **Stop controlling**, or closing the screen, returns to watching.
- **Environment settings** opens on **Accounts** and has one tab per section: **Accounts**, **Models**, **Skills**, **Tools**, **Plugins**, **Components**, **Preferences**, and **Archive**, with the same controls as desktop settings. Its heading names the bots sharing these settings. Changes to models, skills, tools, and preferences wait, across tabs, in one bar until you **Save changes** (⌘S, or Ctrl+S on Windows and Linux) or **Discard** them; a dot marks each tab with unsaved changes. Editors that open in a dialog of their own, such as an account or an MCP server, save from that dialog. Closing the panel, an editor, or the view with unsaved changes asks first.

A bot's view shows its **Conversation** and, beside it, its **Computer**. **Bot settings**, the gear in the conversation header, opens the bot's settings in a panel over both; the screen keeps streaming behind it. The settings keep what belongs to the bot, one section per tab: **Identity** (name, role, and what it does), **Autonomy**, **Model** (its **Main model** and **Compaction**), **Conversations**, **Routines**, **Memory**, **Environment**, and **Archive**. The panel opens on **Identity**, or on **Model** when the bot waits for a compaction model; use the arrow keys, Home, and End to move between tabs. **Autonomy** shows, for each ceiling, what the bot does on its own and what it asks you about. Changes to the identity, autonomy, models, and peers wait, across tabs, in a bar that names each changed field until you **Save changes** (⌘S, or Ctrl+S on Windows and Linux) or **Discard** them; a dot marks each tab with unsaved changes, and a field in the bar opens its tab. Closing the panel (**Close settings**, Esc, or the dark area) with unsaved changes asks first. Routines and bot memory are saved as you change them. The **Environment** section links to the environment that holds its accounts, skills, MCP servers, and resources.

Model accounts belong to the environment. Add them in the **Accounts** tab of the environment's settings (or under **Environment accounts** on older environments): use **Add an API key** for **OpenAI compatible (Chat Completions)**, **OpenAI Responses**, or **Anthropic**, with an optional base URL for a compatible endpoint; **Log in on the environment screen** to authenticate in the environment's Maestrly window; **Bring from this computer…**; or sign in to subscriptions as described below. Adding an API key requires secure credential storage in the environment; otherwise the request is refused. Each bot then chooses its own **Main model** among the environment's accounts in its **Settings**.

Each environment has a **Default compaction model**, chosen in the **Preferences** tab of its settings (in its overview on older environments), which lists the bots that use it. A bot without a model of its own uses that default: its **Compaction** settings show **Environment default** with the model, a link to edit the default, and new bots start with it. Changing the default applies at once to the running bots that use it, and to the others when they start. A bot can choose its own **Compaction model** instead, and choose **Environment default** again to go back. In an environment without a default, the first model chosen for one of its bots becomes the default for that bot and its siblings without one. A bot remains in setup and queues messages until its model and account are available. The chosen model prepares conversation summaries in the background at the configured token interval. **Maximum context window** (optional, in thousand tokens, 100 to 10,000) caps the bot's conversation below its model's window, whatever model it uses; a model with a smaller window keeps its own. The bot then compacts at 90% of the smaller of the two, which bounds what each turn sends to the model and its cost. Leave it empty to use the model's window. It is part of the compaction settings: a bot that follows its environment default follows the default's window too. The bot's context meter shows the capped window with a lock. At 90% context use, if no prepared summary fits, the same model summarizes immediately. Its account pays for each summary; the bot's conversation model is not used for portable compaction. The Conversation transcript marks prepared, immediate, and manual compactions and shows their summaries. Use `/compact` in the bot composer to request a manual summary. Compaction settings apply to that bot's conversation only; background compaction settings on the environment screen are locked and managed from your computer. A runtime's own native in-turn compaction can still use the conversation model and appears as a runtime checkpoint in the transcript.

| View or action | What happens |
| --- | --- |
| **Conversation** | Send text or up to eight images, follow the transcript and tool activity, view generated images and the screenshots the bot chooses to share (the ones it takes only to look stay in the tool's details in the activity), answer questions, and handle approval requests. Browser, computer, and terminal tool rows link to the computer with **Show on computer**. Messages sent while paused wait. |
| **Awaiting you** | Collects permission requests, questions, and help requests across bots. You decide; the bot cannot approve for you. |
| **Computer** | Watch the bot's computer without sending input: its desktop on the unified desktop, or its **Browser** area or **Apps** screen on an older image. **Take control** pauses the bot at the next safe step; its active turns, in every conversation, may be interrupted. Your keyboard and mouse then operate the screen you watch. Only one control session at a time can use an environment's browser areas and environment screen, which share one display; a second one shows "Another screen in this environment is being controlled." **Apps** screens have their own pointer and keyboard. **Give back** accepts an optional note; the bot is told how long you controlled it, reads the note, takes a fresh screenshot, and continues. If the controller disconnects, control releases automatically after five minutes without a control connection. |
| **Pause / Resume** | Pause holds the bot and its queued work; resume permits it to continue. Paused routines are skipped. Other bots in the environment are not affected. |
| **Start / Stop / Restart** | Act on the whole environment and every bot in it, from the environment view or the **Server** page. The home volume remains. |
| **Archive** | In a bot's **Settings**, archives that bot only. In an environment's settings, removes the environment's container and archives every bot in it. Records and the home volume are kept. |

In **Settings → Routines**, give a routine a title and self-contained prompt. Choose a fixed local time, days, and **Time zone** (no selected days means every day), or an interval of 15 minutes to 24 hours. Runs are scheduled by the gateway: they continue while your computer is off when the gateway runs on a VPS, and stop while this computer is asleep or off when it runs here. A run is skipped if the bot is paused or offline, if the scheduled time was missed by more than 15 minutes, or while the previous run of that routine is still queued or running. Only the first skip of a streak is logged; skipped runs are not replayed later. You can disable, edit, delete, or **Run now**.

Bots can create up to 10 of their own routines through tools, subject to their access ceiling and owner approval. Settings marks routines created by a bot. The owner can edit or delete any routine; a bot can change or delete only routines it created. Each run uses a full model turn and the owner's model quota, so choose the longest useful interval.

**Conversations with other bots** grants a bot access to named peers, in its own or another environment. With a bot server and both bots' environment images from this release, each conversation between two bots works [apart from your conversations with them](#conversations-with-other-bots); with an older one, messages appear in both bots' conversations with you. An offline recipient gets a pending delivery. The gateway allows at most 30 messages per bot per hour. After 20 messages between a pair within 30 minutes without an owner message, it blocks the pair for 30 minutes and raises an attention item to break loops.

The **Server** page shows versions, CPU, memory, swap, and disk. With environments, it lists one row per environment, with memory, CPU, disk, uptime, **Restart**, **Stop**, and **Start**, and its bots under it, each bot of a shared environment with a **Restart** of its own (see [Restart one bot](#restart-one-bot)); memory and CPU are measured for the whole environment, and the memory bar has one segment per environment, with its size in the legend. Disk is measured inside each environment with `du`, at low priority, every few minutes while the app shows the server; each bot's row shows the disk its own files take, while memory and CPU stay measured for the whole environment. Before the first measurement, or on an older server or environment image, disk shows **—**. Memory an environment moved out to swap is not counted in its memory; its row shows it as **+N GB in swap**. A server that swaps to memory compressed by zram, such as an OrbStack VM, keeps those pages in memory that belongs to no container: the bar shows it as a striped **Compressed swap** segment instead of counting it as **System**. **System** is the rest: the operating system, Docker, the gateway, and containers outside the fleet. A warning sign by an environment, in its row and in the sidebar, means the kernel ended processes in it for lack of memory since it started; its view says how many, and whether its own memory limit or the whole server ran out. Raise the environment's limit in the first case; give the server more memory or lower the environments' limits in the second. Swap and these counts need a server with cgroup v2 and a gateway that reports them; otherwise they are not shown. **Restart** and **Stop** ask for confirmation and name the environment's bots. Bots on a VPS keep working while your computer is off; when it reconnects, open a bot to see what it did in its conversation and routine runs, and check **Awaiting you** for anything that waits for you.

While your computer is connected, bots alert you with sounds, system notifications, and a mark in the **Bots** tab; see [Alerts, notifications, and marks](#alerts-notifications-and-marks).

The conversation composer offers the bot's available models, reasoning effort and Fast mode when supported, an access ceiling, and context and estimated cost when available. The model list follows visibility filters in **Environment → Settings → Models**. Hiding a model removes it from new choices, while a bot's existing main model and compacting model keep working. Hiding every model of a provider does not sign its account out. Attach PNG, JPEG, WebP, or GIF images (up to 5 MiB each, eight per message, 20 MiB total). Images you send and images returned by tools appear in the conversation. As in chats, each answer shows the bot's reasoning and tool steps as one activity line that follows the current step while the bot works and summarizes them afterwards; open it to see every step, or choose **Expanded** in **Settings → Appearance & sound → Agent activity**. Tool images stay visible under the line. Tool images are copied into the bot's folder in the environment's persistent home when captured; older images may become unavailable as its 400 MiB or 1,000-image budget evicts them.

## Configure an environment from the app

The desktop app, gateway, and running environment must all support
`environment-settings-v1`. Update the server and restart the environment on its
new image when the settings page requests it. The environment must be running;
when the connection drops, any displayed settings become read-only. The Screen
tab remains available for application interaction and browser sign-ins.

- **Accounts:** connect API keys and subscriptions, reconnect signed-out
  accounts, rename default or additional accounts, replace an API key, and
  remove an account after reviewing its use. Google AI uses its own remote
  sign-in with a pasted code or a callback relay. It never copies Google credentials
  from this computer. Leaving a replacement key or protected endpoint unchanged
  preserves the stored value. With two or more Claude or Codex accounts,
  **Account rotation** keeps one ordered list per provider. Bots that choose the
  provider's **Active account** run on the account in use and continue on the
  next one in the list when it reaches its usage limit; a bot that chooses a
  specific account stays on it, and the section lists those bots. The owner can
  turn each rotation off, reorder or remove its accounts, and choose whether the
  rotation stays on the next account (**Use them in sequence**) or returns to a
  preferred one once it resets. Each change is saved at once. Rotation needs a
  server and an environment image that support `account-pools`; otherwise the
  section says to update the server or to restart the environment. Routes saved
  by older images become the provider's rotation when the environment updates;
  bots keep the account they chose. The [model fallback](model-failover.md) list
  of a desktop is not synced to bots, and a bot command keeps its model.
- **Models:** search the complete catalog, including hidden models, and save or
  discard visibility filters per account. Models already chosen by bots remain
  usable, including an inherited compacting model.
- **Skills:** manage global skills and groups, search/install from the library,
  create skills, read their manifests, edit instructions, enable/disable or
  remove them. Editing replaces only `SKILL.md` and preserves bundled files and
  frontmatter. Skills outside the managed directory or behind unsafe symlinks
  are read-only. Replacing an installed library skill requires confirmation
  against its current revision. With `environment-plugins-v1`, the skills of
  the environment's plugins are listed under their plugin: switch them on and
  off or add them to groups here, and remove them with their plugin.
- **Tools:** create or edit HTTP and stdio MCP servers, switch transports,
  enable/disable, remove, and test connections inside the environment. Existing
  URL, command, arguments, headers and environment values are protected;
  omitted replacements preserve them. Header/environment keys have explicit
  removal controls. A test lists tools without invoking them and closes its
  separate connection. Tests are bounded and shared when the same server is
  tested concurrently. When a stdio server stops at once, usually for a missing
  token, the test shows what it said, with its environment values masked; this
  needs a server and an image with `mcp-test-detail`. A server started with
  `npx` or `uvx` downloads itself on its first start, so its first test may time
  out. Configuration changes let active tool calls finish
  before retiring their old connection. A remote server that needs an OAuth
  sign-in shows **Needs sign-in**: **Sign in** opens the consent page in this
  computer's browser, and the environment keeps the sign-in and renews it. A
  server can keep several accounts (**Add account**, **Rename**, **Sign in
  again**, **Remove**), all serving every conversation of the environment, and
  an own OAuth client for servers that do not register apps; its secret is
  never shown again. This needs `environment-plugins-v1`.
- **Plugins:** the same plugin center as this computer's, for the environment:
  add Git sources, browse their plugins with compatibility, install with
  approval, switch plugins and their servers on and off, update, edit settings,
  and uninstall. The environment downloads and runs plugins itself; its plugins
  serve all of its conversations. **Bring from this computer** lists this
  computer's plugins: the environment downloads each one from its source at the
  same commit, checks it against the approvals given on this computer, and
  stores the settings entered here, encrypted. If it cannot match the approval,
  install the plugin from the environment's sources instead. Plugins need the
  server and the environment to support `environment-plugins-v1`. See
  [Plugins](plugins.md).
- **Components:** see Claude Code, Codex, and Google Antigravity ACP even in an
  environment without bots. Check/install/update a runtime, set its automatic
  update preference, cancel a cancellable operation, or roll back when a previous
  version is available. Installed versions wait for safe activation; the page
  shows the version in use and any pending version. Leaving the page does not
  cancel an operation.
- **Preferences:** rename the environment, choose its default compaction
  settings, and set image generation's default availability. Per-conversation
  overrides still apply. Turn **Interactive answers** off to stop the
  environment's bots from answering with interfaces and previewing them, which
  saves their tokens; an environment on an image from before this setting does
  not show it. Maestrly tools stay enabled for bots.

Draft forms offer **Save changes** and **Discard**. Leaving with unsaved edits
asks first; `Cmd/Ctrl+S` saves the current draft. Edits that conflict with another
computer or the environment's own settings are rejected without overwriting the
newer value. The draft remains available until saved or explicitly discarded and
reloaded. Configuration remains in the environment's existing stores and
survives restarting it.

## Bring from your computer

In **Create bot**, choose **New environment**. **Accounts, skills, and MCP**
shows, for model accounts, skills, and MCP servers, how many are selected and
their names; nothing is selected until you choose. **Choose** opens the list of
that kind, with a tab per kind, a search, and **Selected only**; items are grouped
by what happens to them (copied or signed in again, ready or blocked, working
anywhere or depending on your computer). **Use the recommended ones** selects
everything that works outside your computer. For an existing environment, open **Settings → Accounts**, **Skills**, or **Tools**
and choose **Bring from this computer…**. Older environments keep this action
under **Environment accounts** or **Skills and MCP** in Overview. On a gateway from before environments, use the bot's
**Settings → Bot accounts** or **Settings → Skills and MCP** instead. API keys
(including their provider format and base URL), GitHub Copilot and Cursor
credentials, global skills and MCP servers are copied. ChatGPT (Codex), Claude,
Grok and Google AI (Antigravity) instead start a separate sign-in in the environment. Model
selections and other settings on your computer are not imported. Everything brought over is
shared by the environment's bots.

After the bot is ready, imports run in order: accounts, each skill, then MCP
servers. The creation dialog reports how many items arrived, lists the ones that
did not with their reason, and **Try again** sends only those; **See what was
copied** shows each item's **Added**, **Updated**, **Already there**, or
**Failed**. Each selected subscription gets a card: **Sign in in the browser**
starts it (Grok shows its code there), one at a time, or **Skip** leaves it for
later. **Open** goes to the bot; closing the dialog leaves the bot in place, and
you can finish configuration from the environment view. Older
gateways require an update; environments on an older bot image require a restart
onto the updated image before these controls work.

Review warnings before sending. Local API endpoints, localhost or `.local` MCP
URLs, home folder paths from your computer in arguments or environment values, other absolute command
paths, and commands needing Docker, Podman, Bun or Deno are not selected by
default. They may need a reachable endpoint or a Linux installation in the
environment. Recognized runtime commands such as an absolute path to `npx` or
`uvx` are sent as their command name. This does not copy their dependencies or
rewrite paths in arguments. MCP servers with unreadable details must be
configured again on your computer before sending.

Each request allows up to 50 accounts or 50 MCP servers. Each skill allows
400 files and 8 MiB of raw content (the picker labels this “8 MB”), with at most
4 MiB per file and 240 characters per relative path. A root `SKILL.md` is
required. Hidden entries, `node_modules`, `__pycache__` and nested symbolic links
are skipped; a linked skill root is followed. Project-only skills are not sent.
Among the provisioning routes, only skill installs accept a 12 MiB request body;
the others retain the 1 MiB limit.

API keys match by provider format and normalized base URL: an identical key is
unchanged; the same account name with a different key replaces that key;
otherwise a new account is added. Copilot and Cursor credentials are validated,
with identical credentials reused, an empty default slot used first, and an
extra slot created otherwise. Skills replace the same name atomically; MCP
servers match names without regard to case and update changed configuration.
Account and MCP imports require secure storage in the environment.

Use **Remove** beside an account, skill or MCP server to remove it from the
environment, and so from every bot in it. Removing a subscription signs it out
and removes an extra account slot if it has one. Your computer's local copies remain
separate; copied credentials can still be revoked or expire at the provider.
Skills brought over appear as **From a computer**.

## Sign in to subscriptions

Under **Environment → Settings → Accounts** (or **Environment accounts** on older environments), choose **Sign in with ChatGPT (Codex)**,
**Sign in with Claude**, **Sign in with Grok**, or **Sign in with Google AI (Antigravity)**.
The environment gets its own session, which its bots share; Maestrly never copies
your computer's Codex, Claude, Grok or Google AI session. These sessions still use the owner's subscription quota. The
provider's terms apply to using a subscription on a server; a separate session
does not create another quota.

For Codex and Claude, Maestrly opens the provider in your browser and relays
the loopback callback through the gateway to the environment. Google AI can
also use this relay with Antigravity CLI 1.5.29. The relay redirects
only to allowlisted provider origins and otherwise shows its own **Done** or
failure page, never content returned by the environment. If Codex ends on its
local `http://localhost:1455/success` page while the ChatGPT account still needs
setup, the environment loads that page itself to finish signing in; tokens in
that URL never leave the environment.

For Codex, choose **Use a code instead** for device sign-in. This also happens
automatically if port 1455 is busy on your computer. If ChatGPT refuses the code, the
dialog advises enabling device code sign-in for Codex in ChatGPT security
settings. Codex browser sign-ins are serialized on your computer. For Claude, expand
**Didn't open or failed? Paste the code**, choose **Open link**, authorize, paste
the code and choose **Send code**. This fallback opens automatically when its
callback port is busy. Grok always uses a device code and opens the pre-filled
verification page.

Google AI first downloads the ACP server in the environment, then opens Google's
page in your computer's browser. Setup remains cancellable while downloading.
With CLI 1.5.32 or later, paste the authorization code or full callback URL
into the dialog and choose **Send code**. CLI 1.5.29 uses the same prompt
when it cannot provide a loopback callback. Otherwise the browser returns
automatically. If the callback port is busy, close the other sign-in and retry.
The credential stays in the environment's account home,
separate from the runtime. The same sign-in is offered after **Create bot** when
you select a Google AI account from this computer. Update the desktop, gateway
and bot image together to enable this provider. See [Google AI](antigravity.md).

Each environment allows one pending sign-in per provider, three in total,
lasting up to 15 minutes. Sign-in uses the default slot when disconnected, or
creates an extra slot when it is already connected. A slot created for the
attempt is removed on failure, expiry or cancellation. **Reconnect** signs in to
the selected existing slot. Wait for the account to show **Connected**, then
choose each bot's **Main model**, and the environment's **Default compaction model** or a bot's own.

## Toolchain

The bot image includes Node.js 24.21.0 with npm, npx, corepack, pnpm and yarn;
Python 3.11 with `python`, pip and venv; uv/uvx 0.12.15; mise 2026.9.10; git;
OpenSSH client; build-essential; ripgrep; fd; jq; sqlite3; zip/unzip; less;
procps; file; and xz. There is no Docker or sudo inside an environment.

Image tools live outside `/home/bot` and change with image updates. Installs
made with `npm -g`, `uv tool install`, `pip install --user` or mise live in the
environment's persistent home, are shared by its bots, and survive container
replacement. `NPM_CONFIG_PREFIX` is `/home/bot/.local`;
`/etc/profile.d/maestrly-toolchain.sh` gives login shells the same toolchain
paths and npm prefix as the app's non-login shells. Use `mise use node@20` for
another Node version; once installed, a project's `.nvmrc` is honored. Mise also
supports installing other Python versions. The bot's identity prompt describes
these tools and persistence rules. See the
[operator quick start](../deploy/bot-fleet/README.md#toolchain) for image
details.

## Verify provisioning from your computer

1. Bring one API key, one global skill and one MCP server to an environment.
   Check the per-item results and their entries under **Environment accounts**
   and **Skills and MCP**. Repeat the import to check **Already there** for
   unchanged items.
2. Sign in with each subscription you use. Check **Connected**, exercise Codex's
   **Use a code instead** and Claude's paste-code fallback, and confirm Grok
   opens its verification page. Choose each bot's conversation and compaction
   models, then send a message using the new account.
3. Ask a bot to list its tool versions, use the imported skill and call the
   imported MCP server. Review its tool output; an imported configuration alone
   does not prove that an external server or dependency works.
4. Restart the environment, then confirm its accounts, skills, MCP servers and a
   test installation in its home remain. Remove a test item from the environment
   view and confirm it disappears from the environment while your computer's copy
   remains.

## Bot memory

Each bot has its own durable memory, separate from project memory on your computer
and from the memory of other bots, including bots in the same environment. Its
context includes pinned entries, a title catalog and relevant recall, using the
[chat memory budgets](chat-context.md#memory-core-and-catalog). Background
extraction uses the bot's compaction model and records its usage. In the bot's
**Settings → Bot memory**, inspect entries, pin, archive, restore or delete
them, and include archived entries in the list. The view returns at most 200
entries and shows up to 4,000 characters per entry, marking shortened content.
User messages in the bot conversation show **Recalled: …** when memory was
recalled. Memory tools reach only the bot's own memory; this is not a barrier
against another bot in the same environment that runs commands.

When the bot compacts its conversation with you or a routine run, the summary keeps
how it did each task that worked (the steps in order, with the commands, tool
calls, parameters, paths and values), the settings and accounts it learned, what
failed next to what worked instead, the skills it used, and its commitments.
Consolidation of [automatic memories](chat-context.md#automatic-memory-saving)
never merges procedures or what the bot or you saved yourselves.

## Memory about you

Open **Bots → Memory about you** in Maestrly to review facts and preferences
about you. An entry is **All bots** (global) or belongs to one environment,
whose bots alone see it. Entries you add are global unless you choose an
environment in **Who sees it**; entries a bot saves belong to that bot's
environment. Use **Make global** to share an environment's entry with every bot.
Entries from before environments stay global. Entries show who sees them, their
author, origin and date. Add or edit an entry, archive it, or restore or
permanently delete an entry from history.

Each bot's context holds the global entries and those of its environment, up to
4,000 characters in total, with 500 characters per entry. The meter shows the
largest such total across your environments. A save, restore, or change of scope
that would exceed it fails; replace or archive stale entries first. Entries
survive deletion of the bot that wrote them; deleting an environment forever
deletes the entries that belong to it.

Bots can save or replace entries with `owner_memory_save`; `owner_memory_forget`
archives an entry with a reason of up to 300 characters. A bot can replace or
archive only entries of its own environment, never global entries or other
environments' entries. Both tools accept the short id a bot sees in its memory
(a unique prefix of at least eight characters). Saving text that is already
active returns the existing entry; replacing an entry with another entry's text
retires it in favor of that entry. Bot changes appear in activity. Before a
turn, the bot fetches owner memory with a 1,000 ms timeout inside the 1,500 ms
turn-memory budget, falling back to its last good copy on failure. Changes reach
the context through memory updates or a rebuilt core.

## Bot skills

A bot keeps skills of its own: procedures it worked out for a kind of task it will
do again, such as making an animation, with their scripts, templates and
references. Its conversation with you, its routine runs and its conversations with
other bots find them in the [skill catalog](chat-context.md#skill-catalog) as
`name (yours)` and load them with `use_skill`; no other bot sees them, even in the
same environment. Memory keeps facts and preferences; skills keep how the bot does
things.

| Tool | What it does |
| --- | --- |
| `skill_list` | Lists the bot's skills (status, uses, pending proposals) and the other skills it can load. |
| `skill_view` | Reads `SKILL.md` or one file of a skill. |
| `skill_create` | Creates a skill from a name, a one-line description and instructions; Maestrly writes its frontmatter. |
| `skill_patch` | Replaces an exact span of one file, once or everywhere it appears. |
| `skill_write_file` | Creates, replaces or removes a file under `scripts/`, `templates/`, `references/` or `assets/`, or rewrites `SKILL.md`. |
| `skill_archive` | Archives a skill, optionally naming the skill that absorbed it, or restores one. A bot never deletes a skill. |
| `skill_proposal` | Applies or discards a pending proposal of one of its skills. |

Each change gives a one-line reason, which the skill's history keeps. The bot can
change only its own skills: the skills of its environment and of plugins are
readable with `skill_view` and never changed. Shared environment skill folders
(`~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`) are kept read-only for
bots, direct `write`/`edit` calls into them are refused, and the environment only
loads global skills authorized by the owner (pre-existing skills on upgrade, skills
installed or created in Environment settings, or skills promoted from a bot). It
cannot create a skill with the name of one it can already load; when you later
install a skill with the name of one of the bot's, yours is the one found, and the
bot's shows as hidden in `skill_list`. Before changing or removing a file, the bot
reads it in that conversation (loading a skill counts as reading its `SKILL.md`);
when the file changed since, it reads it again.

Names are lowercase words joined by hyphens, up to 64 characters. A description is
one line of up to 1,024 characters; the bot is told to shorten one over 200
characters and to say when to use the skill. `SKILL.md` holds up to 64 KiB, and
other files up to 256 KiB of UTF-8 text. A skill keeps up to 40 files and 1 MiB, and
a bot up to 100 active skills. Text that would hide characters or tell the agent
to ignore its instructions is refused, as in memory.

Memory review, which saves the bot's [automatic memories](chat-context.md#automatic-memory-saving),
also suggests up to two skills per run for procedures the bot worked out: a new
skill, or a note added to one of its own. A suggestion is always a proposal: the bot
sees it in `skill_list`, can refine it with `skill_patch`, and applies or discards it
with `skill_proposal` (applying needs its changes to take effect without your review);
you can approve it in its settings.

Reading skills never asks; changing them follows the bot's approval mode, like its
other writes. Scripts of a skill run only through the bot's terminal, under its
command permissions. Every change keeps a version (up to 20 per skill); changes
that wait for review stay as proposals, and the bot keeps loading the version in
effect.

### Review a bot's skills

Open the bot's **Settings → Skills** to see its skills: who created and last changed
each one, a proposal waiting for you, whether it has scripts, whether an installed
skill hides it, and how often the bot used it. **Show archived** adds the skills it
archived.

- **Review changes before they take effect** makes new skills and edits by the bot
  wait for you as proposals (off by default: they take effect at once, and you can
  see and revert them). **Lock** does the same for one skill and keeps the bot from
  archiving it.
- Open a skill to approve or discard its proposal, with a diff of each file, and to
  edit its files or add one under `scripts/`, `templates/`, `references/` or
  `assets/`; a script shows a warning, since the bot runs it.
- **History** lists each version with who made it and why. **Compare** shows what
  changed from a version to the current one, and **Restore this version** puts it
  back as a new version, which can itself be undone.
- **Promote to environment** copies an active skill (with its `SKILL.md` and
  bundled files under `scripts/`, `templates/`, `references/` and `assets/`) into
  the environment's shared skills (`~/.agents/skills/<name>`) so every bot in the
  environment can use it, and archives the bot's own copy with its prior history.
  If the environment already has a skill with that name, Maestrly asks you to
  confirm replacing it (feature and capability `bot-own-skill-promote`).
- **Archive**, **Restore** and **Delete forever** (which asks first) act on the whole
  skill. Only you can delete one.

Each change names the revision you saw; when the bot changed the skill meanwhile,
Maestrly asks you to reload it. A bot server or environment from before this release
shows a notice to update it instead (feature and capability `bot-own-skills`).

## Conversations at once

With a bot server and environment image from this release, a bot works in several conversations at the same time: its conversation with you, its [routine runs](#routine-runs), and its [conversations with other bots](#conversations-with-other-bots). None waits for another: you can write to the bot while a run works, and a run starts while the bot answers you. Its conversation with you always runs; up to four of its other conversations run beside it, and the rest wait for one of them to end. Each conversation still answers one message at a time.

- **Screen:** the bot's desktop shows its conversation with you. A run or a conversation with another bot that uses `computer_*` gets a desktop of its own, which closes after a minute without use; an environment runs at most eight of them at once. A conversation that asks you for help with `request_owner_help` comes to the bot's desktop until you resolve it, so you can sign in or solve a check there.
- **Files:** every conversation works in the bot's conversation folder, so two of them can change the same file. The bot is told that its other conversations may be working there at the same time.
- **Stopping:** **Stop** in a conversation stops only that conversation's turn. The messages waiting in it show **Stopped** and wait for you: the one the turn had taken when it was still preparing (compacting the conversation, for example), those queued after it, and those that arrive meanwhile. Write in the conversation to let it go on: your message goes first, then the ones that waited, in order. Remove a stopped message to discard it. Stopped messages do not count as work: the bot shows as idle while nothing else runs. **Pause** and **Take control** stop all of them; when you resume or give back control, each one goes on in its own conversation. When the environment's accounts reach a usage limit, every conversation waits for them; any other failure delays only the conversation where it happened, which says why. A conversation whose context cannot be compacted says so again every 30 minutes while it keeps failing.
- **Compacting:** while the bot compacts the context of a run or of a conversation with another bot, before or during a turn, that conversation says so.
- **Header:** while other conversations work, the header names the one that started first, how long it has been working, and how many more there are; choose it to open that conversation.

The mobile app shows only a bot's conversation with you, and its **Stop** stops only that conversation; Maestrly on your computer shows the others. With an older server or image, a bot works on one conversation at a time.

## Tasks in parallel

A bot splits independent work into **tasks** that run at the same time: it calls `task` for each part in the same response, and each task works in a context of its own and brings back a short report with the paths of the files it wrote. Several images, several files to convert or transcribe, or separate research questions no longer wait for one another.

- **Limit:** a bot runs at most four tasks at once, counting all its conversations together (its conversation with you, its routine runs and its conversations with other bots). The others wait for a free slot, and the task shows that it is waiting.
- **Images:** several `generate_image` calls run at the same time, each on its own image generation. Two calls never write the same file: the second one is refused until the first ends. Images are drawn on the environment's ChatGPT account, or on its Google AI account when no ChatGPT account is connected or the conversation runs on Google AI.
- **Screen and browser:** tasks that run at the same time share the bot's desktop and browser, so the bot lets at most one of them use `computer_*` or `browser_*` tools.

In the normal mode, tasks use the model of the conversation that started them. With an older environment image, a bot gets no task guidance and no limit, and its image generations run one after another.

### Delegate mode

Choose how a bot works in **Settings → Tasks**:

- **Normal**, the default: the bot does the work itself and splits it into parallel tasks when that helps.
- **Delegate**: the bot hands every long piece of work to a task, and keeps for itself short answers, the conversation with you, decisions that need the conversation, and the final summary. Each task runs on one of the models you allow.

The tasks-at-the-same-time limit applies to both modes, from one to eight.

In **Delegate**, check the models the bot may use and say what each one is for: **Fast**, **Balanced** or **Strong**. A guess from the model's name comes preselected. A checked model counts for every connected account of its provider. The bot declares how hard each task is, and Maestrly runs it on an allowed model of the matching class:

| Task | Model class |
| --- | --- |
| Simple: mechanical or high-volume work, such as downloading, renaming, converting, transcribing or extracting | Fast |
| Medium: routine writing, editing or code | Balanced |
| Complex: unknown causes, design decisions, subtle correctness | Strong |

When no allowed model of a class exists, the task runs on the next stronger class. When no class fits, the bot does that work itself; the settings preview where each difficulty goes. The effort comes from the class: low for fast models, medium for balanced ones and high for strong ones, within what each model accepts.

- **Use the account with the most room:** when a model is on several accounts, a task goes to the account with the most usage left in its five-hour and weekly windows. Accounts that reached their limit are skipped. An account whose usage the environment has not read yet counts as half used, and the environment reads it in the background for the next task.
- **Redo with a stronger model:** when a task fails or its report says it was unsure, the bot runs it once more with the next difficulty, passing what the first attempt reported. The second attempt is a new task row. Off, the bot tells you instead.
- **Also in routines and conversations with other bots:** off by default, so only your conversation with the bot delegates; the others work in the normal mode.

Each task is a row in the bot's conversation with its title, its difficulty and model, what it is doing and what came back. Open it to see why it ran on that model and what the bot asked. Switching the mode changes the bot's `task` tool, so its model session starts over once.


## Routine runs

With a bot server and environment image from this release, each routine run works in a **conversation of its own**, apart from your conversation with the bot. Open them from the **Runs** tab next to **Conversation** in the bot's header. The tab counts the runs that ended with something new since you last looked. A run you open on one computer or phone no longer counts as new on the others, and its mark and notification go there too; with a bot server from before this release, each computer and phone keeps its own count. While a run works, the header shows its routine and how long it has been running. Your conversation with the bot does not wait for it (see [Conversations at once](#conversations-at-once)); with an older server or image, your messages wait until the run ends.

The **Runs** tab lists runs by day, newest first. Runs of one routine that found nothing new on the same day fold into one line. When the bot has runs of several routines, the chips above the list show the runs of one of them. Each run shows what it did, how many images, videos, and files its conversation holds, how many changes you asked for, and when retention will delete its conversation, once that is within a week. Runs survive their routine: deleting a routine keeps the runs that had conversations of their own.

Open a run to read its whole conversation: its instructions, tools, images, videos, files, final answer, and report. Once it has ended, ask for a change in the field at the bottom. The bot answers there, with what the run did, and your conversation with it does not change; if the change alters what the run did, the bot records a new report. **Stop** ends a run that is working. **Cite in the conversation** takes the run to your conversation with the bot: your next message carries it, and the bot reads its report and files before answering. **Keep** stops retention from ever deleting the run's conversation.

**Delete conversation** removes the run's messages, tool activity, and the changes you asked for. Its report stays in the history and in what the next runs receive. The images and attachments of its conversation are copied to a `routines` folder in the bot's conversation folder, and the files the run wrote or shared stay where they are; the deleted run lists them. You can undo for a few seconds after confirming. A run that is working cannot be deleted.

When a run ends, your conversation with the bot shows a notice with what it did and **Open**. These notices are for you only: the bot does not read them. To talk about a run, cite it or ask about it; the bot reads past runs with `bot_routines_runs`. A run that ends while you are looking at the bot also shows a notice in the corner, unless you are reading that run.

The button above the list opens the bot's settings for its runs, saved as you change them:

| Setting | Default | What it does |
| --- | --- | --- |
| **Delete run conversations after** | 30 days | 30, 60, or 90 days after the run's last activity (a change you ask for starts the time again), or **Never**. |
| **Keep at most 50 runs per routine** | On | Older runs' conversations are deleted and the runs leave the history. Off keeps up to 1,000. |
| **Delete runs with nothing new sooner** | On | Runs that found nothing new keep their conversations 7 days. |
| **Tell me about finished runs** | New things and failures | Which runs show a notice in your conversation, [alert you on your computer](#alerts-notifications-and-marks), and send a **Routine reports** notification to your phone: **New things and failures**, **All**, or **None**. |

Runs you keep and runs still working are never deleted on their own. Retention runs only while the bot runs, and deletes at most a few conversations at a time. Deleting the bot deletes all its runs.

During a routine, `routine_report` records a summary of up to 600 characters, pending work of up to 400, notes for the next run of up to 600, and whether the run found nothing new. It is unavailable outside a routine run. The final answer is stored separately, up to 4,000 characters. Each new run receives up to three previous reports to help avoid repeating work. Status can be delivered, completed, failed, cancelled or unknown; unknown means a delivered input is no longer queued or running without a recorded completion. A failed run can still become completed when the bot retries the same input; completed and cancelled are final.

### With an older server or image

A bot server or environment image from before this release runs routines in the bot's conversation. There, in a bot's **Settings → Routines**, expand a routine's **History** toggle to see run status, time, summary, pending work, notes and the final answer. The gateway keeps the last 50 runs per routine; deleting the routine or bot deletes those runs. After an update, earlier runs stay in the bot's conversation and in **History**; new runs get conversations of their own.

## Conversations with other bots

With a bot server and both bots' environment images from this release, two bots talk in a conversation of their own, on both sides, apart from their conversations with you. A message the bot sends from your conversation or from a run opens one, named after its subject; the other bot's replies come there, and what the bot sends to that bot from there stays in it. Open them from the **Bots** tab next to **Conversation** in the bot's header. The tab counts the conversations with something new since you last looked and those waiting for you. What you see of a conversation on one computer or phone, and what you write in it, no longer counts as new on the others; with a bot server from before this release, each computer and phone keeps what you have seen. Each bot's side of the conversation counts apart: seeing it on one bot leaves it new on the other.

When you ask the bot to ask another bot something, your conversation shows a card for the conversation it opened: how it stands, **Open conversation**, and the answer the bot brought back with `bot_peers_report`. That answer does not start a turn in your conversation; the bot reads it there, in its always-on memory, on its next turn (its latest ten answers, from the last seven days). When the bot needs the answer to finish what it is doing, it waits for it in the same turn with `bot_peers_wait`, for up to 15 minutes at a time: the wait ends once that conversation brings back its answer, or once the other bot answered and the bot's side ended its turn without writing again. An answer received this way is not repeated in its memory on the next turn. While it waits, your messages wait in the queue, and **Stop** ends the wait.

The **Bots** tab lists the conversations waiting for you first, then those at work, then the others, the most recently active first; with several bots, the chips above the list show the conversations with one of them. Open one to read everything the bots said and did there. Write in it to steer the bot, which decides what to pass on to the other bot. **Stop** ends this bot's turn there, and the messages waiting there wait until you write in it (see [Stopping](#conversations-at-once)). **Keep** stops retention from ever deleting it. When such a conversation grows long and the bot compacts it, the summary keeps the questions each bot asked and the answers it got, what they agreed, and what each still owes the other, so the bot does not ask again what was already answered.

A bot answers the other bot only when that moves the work forward: an answer to a question, a decision, or what was asked of it. It does not answer thanks or confirmations; once nothing is left to settle, it ends the exchange by not replying.

A conversation pauses once the bots exchanged eight messages in a row without one of yours, and each bot raises an attention item. While it is paused, neither bot can send to the other there. Write in it, or choose **Let them go on**, which allows as many more and lets the bot whose message was held back send it again. A bot that has nothing left to settle there ends its turn without sending. Writing in it starts the count again. The gateway's budgets still apply to every message between bots.

**Delete conversation** removes this bot's side of it: its messages and tool activity. The files the bot made stay in its conversation folder, and its images and attachments are copied to a `bots` folder there. What it brought back to your conversation stays. The other bot keeps its side until you delete that too; once both sides are gone, the conversation leaves the list. A conversation where a bot is answering cannot be deleted.

The button above the list opens the bot's settings for these conversations, saved as you change them:

| Setting | Default | What it does |
| --- | --- | --- |
| **Delete conversations after** | 30 days | 30, 60, or 90 days after the last message, or **Never**. |
| **Pause after** | 8 messages | 4, 8, or 16 messages in a row between the bots without one of yours. |

Conversations you keep and those where a bot is answering are never deleted on their own. Retention deletes a bot's side only while the bot runs. The mobile app does not list these conversations; a message that opened one says so in the bot's conversation.

## Alerts, notifications, and marks

While your computer is connected, it alerts you of what its bots do as their server reports it. Nothing that happened while your computer was off alerts you when it reconnects.

| What happened | Notification | Mark on the bot | Sound |
| --- | --- | --- | --- |
| A bot finished or failed a message you sent, or the work it resumes after you give back control | Yes | Yes | **Turn ready** or **Turn failed** |
| A routine run ended, as its bot's **Tell me about finished runs** says (see [Routine runs](#routine-runs)) | Yes | Yes | **Turn ready** or **Turn failed** |
| A bot needs you, such as a new request in **Awaiting you** | Yes | No: **Awaiting you** counts it | **Permission request** |
| A conversation between bots paused | Yes | Yes | **Permission request** |
| A bot answered another bot | No | Yes | No |

Nothing alerts you about the bot you are looking at: shown in the focused main window, or its conversation in its own focused window. A mark is a red dot on the bot's row in the **Bots** tab, kept on this computer across restarts until you open the bot. A mark only for routine runs or conversations with other bots also goes once you have seen all of them on another computer or phone, even while this computer was off, when the bot server keeps what you have seen; a mark for the bot's conversation with you stays until you open the bot here. The **Bots** tab and the server switcher count the requests in **Awaiting you** and the marked bots; the app icon adds that count to the conversations that need you (see [Notifications and badges](chat-context.md#notifications-and-badges)). Clicking a notification opens the bot at the run or conversation between bots it is about, and opening the bot removes its notifications.

Notifications are silent and follow **System notifications** in **Settings → Appearance & sound**. Sounds use the **Alert sounds** there; turn off **Bot alerts** to silence bots without silencing your own conversations. A gateway or environment image that predates this does not report who started a turn, so every finished turn alerts, until both are updated.

## Work in the projects of your computers

A bot can start and follow development conversations in the projects of the computers you paired with its bot
server. Each computer decides on its own:

1. On that computer, open the bot, then **Settings → Projects**.
2. Turn on **Give this bot access to this computer**. Choose the projects, the account/model pairs, the actions,
   the approval ceiling, and the name this computer shows the bot (its pairing name by default), then **Give
   access**.
3. Repeat on every computer the bot should reach. **Other computers and environments with access** lists the others and whether
   each is online now. From there you can remove another computer's access; what a computer grants changes only
   on that computer.

The actions are reading its conversations, creating them and sending messages, cancelling its running turns, and
answering its ordinary questions. The approval ceiling bounds how far its conversations on that computer run before
they ask you: **Ask for approval** waits for every file change, command, web fetch and tool; **Approve for me** runs
reading and editing inside the project and still asks for commands and folders outside it; **Full access** asks for
nothing. **Full access** is selected when you first give access, because the work is already delegated to the bot;
choose a stricter ceiling for a bot you do not control yourself. A conversation can never be set past the ceiling.

The bot gets these tools once its server and its environment's image support them, even before any computer gives
it access, so it can tell you how to give it access:

| Tool | Scope |
| --- | --- |
| `desktop_list_desktops` | The computers and workspaces environments that gave the bot access: `desktopId`, name, `kind` (`computer` or `environment`), online now, last seen. |
| `desktop_list_workspaces`, `desktop_list_chats` | One of them, or every computer that is online and every environment at once, grouped by `desktopId`; offline computers are marked. |
| `desktop_list_selections` | The account/model pairs one computer or environment offers. |
| `desktop_create_chat` | Start a conversation in one authorized project of one computer or environment, on a base branch. |
| `desktop_read_chat`, `desktop_read_chat_history`, `desktop_wait_events` | Follow a conversation the bot created; a wait lasts at most 20 seconds. |
| `desktop_send_message`, `desktop_configure_chat`, `desktop_cancel_turn`, `desktop_answer_question` | Steer a conversation the bot created. |

```mermaid
sequenceDiagram
  participant B as Bot (environment)
  participant G as Bot server
  participant C as Your computer
  C->>G: event stream, open while Maestrly runs and is paired
  B->>G: desktop call for one desktopId
  G-->>C: the call, on that computer's stream only
  C->>C: runs it as that bot's conversation tool, under this computer's grants
  C->>G: the answer, from that computer only
  G-->>B: the answer, or why there is none
```

- **Nothing connects to your computer.** Each computer already keeps an event stream open to its bot server; a
  call travels on that stream, and the answer comes back on a request the computer makes. It works the same with
  bots on this computer and on a VPS, and no port of your computer is published.
- **One computer per call.** A call names a computer by the `desktopId` the server minted for that bot and that
  computer, never by its device. The server sends the call on that computer's stream alone and takes its answer
  from that computer alone. Every workspace, selection, conversation and question id a computer hands out is valid
  only together with its `desktopId`.
- **Offline means now.** If that computer's Maestrly is closed, asleep or disconnected, the call fails at once with
  `desktop_offline`. Nothing is queued for later, and no other computer stands in, because a conversation and its
  worktree exist only on the computer that created them. The bot is told to say so instead of moving the work.
- **A timeout is not a failure.** A computer that does not answer within 25 seconds fails the call with
  `desktop_timeout`, but a change may still have happened there. The bot retries with the same idempotency key,
  and the computer runs the change only once. If the bot server restarts, calls in flight fail the same way.

On your computer, a conversation the bot starts is a native conversation in a worktree of its own, with the bot's
name on its badge: you can pause it, release it to write in it yourself, or continue it. The grants, the ceiling and
the idempotency are that computer's own, and every conversation gets a worktree no one else uses. Plan approvals, and whatever that
computer's ceiling leaves to you, wait for you there; the bot never sees a permission request. The bot's own ceiling
applies first: under **Ask for approval** it asks you in **Awaiting you** before it starts or steers a conversation
on any computer. Reading what a computer granted never asks.

Access ends when either side ends it:

- **Turn off** the access on that computer: it ends there at once. The bot's conversations and worktrees stay on
  that computer, revoked.
- **Remove access** of another computer from any of your computers: the server forgets that link, and the other
  computer revokes its side as soon as it hears of it, at once if it is connected, otherwise when it reconnects.
- Unpairing a computer, revoking its device on the server, or deleting the bot removes its links too. Archiving a
  bot keeps them; restoring the bot restores its access.

What reaches the bot is opaque ids, project and model labels, branches, its own instructions and public replies,
ordinary questions and execution status. No local path, no credential, and not the computer's own id. The bot server sees calls and answers as they pass and
stores only which computers linked which bot, and under what name.

### In the server's workspaces environments

A workspaces environment of the bot's server can give it access too, so the bot works there while your computers are
off. The environment decides on its own, as a computer does:

1. On any of your computers, open the bot, then **Settings → Projects**. **Workspaces on the server** lists the
   server's workspaces environments; one that is stopped asks you to start it first.
2. Turn on **Give this bot access to this environment** on the environment's card, and choose its projects, account/model
   pairs, actions, ceiling, and the name the bot sees (the environment's name by default). The choices travel over
   that environment's bridge and are kept there: the environment links itself to the bot with its own host token.

```mermaid
sequenceDiagram
  participant B as Bot (environment)
  participant G as Bot server
  participant H as Workspaces environment
  B->>G: desktop call for the environment's desktopId
  G->>H: the call, posted to that environment's control server
  H->>H: runs it as that bot's conversation tool, under the environment's grants
  H-->>G: the answer, in the same request
  G-->>B: the answer, or why there is none
```

- **One environment per call.** The bot sees the environment as one more `desktopId`, of kind `environment`, never
  its id on the server. The server posts the call to that environment alone, with the control token it already holds
  for it; no other computer or environment stands in.
- **A stopped environment starts.** A call for an environment that is stopped, by you or by its idle stop, fails with
  `desktop_offline` and starts it; the bot is told to try again in about a minute. A call in flight keeps the
  environment from stopping for being idle, and fails with `desktop_offline` if the environment stops anyway.
- **What the host token may do.** Besides publishing artifacts, an environment's host token links and unlinks that
  environment for a bot, and lists its own links; it never acts as a bot, and a bot's token never links an
  environment.

Conversations the bot starts there are conversations of that environment, in worktrees of its own, with the bot's
badge: open them from the environment's host in the sidebar to pause them, release them, or continue them. **Turn
off** on the environment's card ends the access at once. Removing the environment's link from **Other computers and
environments with access**, deleting the bot, or deleting the environment ends it too; a running environment revokes its side at once,
and one that is stopped does when it next starts. The [mobile app](mobile.md) shows them too, with the same badge and
the same pause, resume, release and block controls.

## Run heavy jobs on your computers

Video renders, model inference, large builds and test suites, and batch processing take the CPU and memory that every
bot of an environment shares with its Maestrly and browsers. A **runner** moves that work to one of your computers,
such as a second computer or a PC with a GPU. The bot sends a **job**: a command, the folder it runs in, and the
outputs it wants back. The computer runs the command, the outputs land back in the bot's folder, and the conversation
that sent the job continues with the result. No model runs on the runner.

1. On the computer that will run the jobs, open **Settings → Runner** and turn on **Run jobs for bots**. Choose
   **How jobs run**, how many jobs run at once, and whether jobs may use the GPU.
2. On that same computer, open the bot, then **Settings → Runners**, and turn on **Let this bot run jobs on this
   computer**. Choose the name the bot sees (this computer's pairing name by default), then **Let it run jobs**.
3. Repeat on every computer that should run jobs for the bot. **Computers that run jobs for this bot** lists them,
   whether each is online, and what it offers; from any of your computers you can remove another computer's link.

How jobs run is chosen per computer:

| | Native | Container |
| --- | --- | --- |
| Where | macOS and Linux | macOS, Linux, and Windows, with Docker |
| Runs as | The user signed in to that computer, with the tools installed there | A Docker container, by default from the bot environment image of the app's version, or the image the job names |
| GPU | Metal, VideoToolbox, and CUDA, as installed | NVIDIA, with the NVIDIA Container Toolkit, when **Let jobs use the GPU** is on |
| Limits | **Simultaneous jobs** | **Simultaneous jobs**, and the processors and memory of each job |

A job's folder is mounted in its container at the same path it has in the bot's environment, so scripts with absolute
paths keep working. A native job runs `/bin/sh` in its own folder with a clean environment: the `PATH` of the user's
login shell, `HOME`, `LANG`, a temporary folder of its own, `MAESTRLY_JOB_ID`, `MAESTRLY_JOB_DIR`, and the job's own
variables; none of Maestrly's. On Docker Desktop, the runner's storage folder (in **Settings → Runner → Storage**) has
to be in a folder Docker shares.

```mermaid
sequenceDiagram
  participant B as Bot conversation
  participant E as Bot environment
  participant G as Bot server
  participant R as Runner computer
  B->>E: runner_submit(folder, command, outputs)
  E->>G: the job
  E-->>B: job id; the turn ends
  G->>R: the job, when a matching computer has a free slot
  R->>G: the files it lacks, by digest
  G->>E: (relayed)
  E-->>R: the files (relayed)
  R->>R: runs the command
  R->>G: log and outputs
  G->>E: (relayed)
  G->>E: final state
  E->>B: a new message with the result
```

- **Only what changed travels.** The bot's environment lists the folder's files by SHA-256. The runner keeps the
  files of past jobs per bot and asks only for those it lacks; they arrive as one compressed stream. `.git/`,
  `node_modules/`, `.venv/`, and `__pycache__/` stay behind unless the job names its own exclusions.
- **Outputs come back.** After the command ends, whatever its exit code, the files that match the job's output
  patterns and differ from its inputs come back in checked chunks, and a broken upload resumes where it stopped. They
  replace the files at the same paths; nothing else in the folder is removed. The job's log is written to
  `.maestrly/runner-jobs/<job id>.log` in the folder.
- **Caches stay on the runner.** A job can name folders, such as dependencies or model weights, that the runner keeps
  for that bot between jobs; they never travel. **Clear caches** in **Settings → Runner** deletes them.
- **The bot does not wait.** It ends its turn after sending the job; when the job ends, its conversation (the bot's
  conversation, a routine run, or a conversation with another bot) receives the state, exit code, duration, output
  files, and the end of the log, and continues.
- **Results arrive once the conversation is free.** A job that ends while that conversation works, or has a message
  waiting, is told when it is free, in one message with any other job that ended meanwhile (up to four per
  message). A job whose end the bot already saw there with `runner_status` or `runner_logs`, or that it cancelled
  there and ended cancelled, sends no message.
- **Jobs wait for a computer.** A job waits until a linked computer that meets its requirements (GPU, how jobs run,
  operating system) has a free slot, for at most its queue timeout (60 minutes by default). A computer has 30 seconds
  to take a job it is offered. A computer that disconnects during a job has 10 minutes to come back before the job is
  lost; one that restarts during a job reports it failed. The computer stays awake while a job runs.

| Tool | Scope |
| --- | --- |
| `runner_list` | The computers that run jobs for the bot: name, online, how jobs run, operating system, processors, memory, GPU, slots, and jobs waiting. |
| `runner_submit` | Send a job: folder, command, output patterns, and optionally a runner, requirements, image, variables, caches, exclusions, and timeouts. |
| `runner_status`, `runner_logs` | One job, or the jobs of this conversation, with what a running job uses on its runner; the end of a job's log. |
| `runner_cancel` | Cancel one job. |

Reading never asks. Sending and cancelling follow the bot's approval ceiling: under **Ask for approval** you approve
each in **Awaiting you**.

### Follow and stop jobs

| Where | What you see and do |
| --- | --- |
| The bot's **Settings → Runners**, on any of your computers | **Latest jobs**: state, runner, and when each was sent; for a running job, its CPU, memory now and at its peak, and processes. **Log** shows the job's output as it comes; **Cancel** stops a job that has not ended, wherever it runs. The list refreshes every 5 seconds while a job has not ended. |
| **Settings → Runner**, on the computer that runs them | **Jobs on this computer**: bot, server, the first line of the command, what the job is doing, how long it has run, and what it uses, with **Log** and **Cancel**. **Recent jobs**: the last 20 jobs that ended there, with how each ended, its exit code or error, how long it took, its peak memory and CPU time, and its log. |
| The bot's conversation | The command in the `runner_submit` step, and, when the job ends, a message with the result and the end of its log, unless the bot already saw it end there. |

CPU is counted in processors: 3.5 of 12 means three and a half of the computer's 12 processors are busy. The runner
samples a native job's processes every second and a container's every 5 seconds, and tells the bot server at most
every 10 seconds; the server keeps only the last sample, in memory, until the job ends. A log is read from the bot's
environment as you look at it: on the runner computer from its own copy, elsewhere through the bot server, while the
bot's environment runs.

A job stops when you cancel it, when the bot cancels it, when its run timeout passes (60 minutes by default, at most
24 hours), when you turn off **Run jobs for bots**, or when its link ends. Cancelling a native job sends SIGTERM to
every process it started, including those that started a session of their own, and SIGKILL 10 seconds later; when
its command ends, whatever it left running is stopped too. The runner knows a native job's processes by their parent
and process group, and on Linux also by the job's `MAESTRLY_JOB_ID`, which they inherit; on macOS, a process that
leaves the job's session before the runner's first look at it (within a second) can survive. A container job is
stopped with `docker stop` and removed.

A link ends when either side ends it: turning the switch off on the runner computer, removing it from any of your
computers, unpairing or revoking that computer, or deleting the bot. The bot's jobs on that computer are cancelled,
and the computer deletes the files and caches it kept for that bot.

## What a bot can do

Bot conversations have no Plan review tab and do not expose `review_plan`. When
you ask for a plan, the bot presents it in the conversation. Authorized work
proceeds under the configured permissions. Conversation notes (`notes_*`), project
notes, the embedded debugger (`debug_*`), and `terminal_focus` are unavailable in
bots because their desktop panels are absent. Persistent terminal commands and
`todo_write` remain available. Secret-input questions from Codex are refused; use
owner help for logins instead.

| Tool | Scope |
| --- | --- |
| `computer_screenshot`, `computer_click`, `computer_move`, `computer_drag`, `computer_scroll`, `computer_type`, `computer_key` | See and operate its own **Apps** screen. A routine run or a conversation with another bot uses a desktop of its own; see [Conversations at once](#conversations-at-once). |
| `browser_*` | Use its own Chromium on its desktop, with its own profile and site logins; each conversation sees only its own tabs. With the built-in browser (`MAESTRLY_GATEWAY_BOT_BROWSER=electron`), its browser window in its **Browser** area, whose cookies and site logins are shared with the other bots of its environment. |
| Terminal, files, and Maestrly chat tools | Work in its environment's container and shared home, with its **Apps** screen as the display, subject to permissions and the selected model's capabilities. |
| `memory_search`, `memory_list`, `memory_read`, `history_search`, `history_read` | Read its memory and its own conversation history without approval prompts. |
| `memory_upsert`, `memory_archive`, `memory_restore` | Save, archive and restore its own memory without approval prompts. |
| `owner_memory_save`, `owner_memory_forget`, `routine_report` | Update its environment's owner memory and report a routine run without approval prompts. |
| `memory_forget` | Permanently delete its own memory, subject to the normal approval gate. |
| `request_owner_help` | Ask you to help with its screen or a blocking issue. |
| `bot_peers_list`, `bot_peers_send` | List and message only peers granted through **Conversations with other bots**, within gateway budgets. |
| `bot_peers_report` | In a conversation with another bot that it opened from your conversation, bring the answer back there. |
| `bot_peers_wait` | Wait, within its turn, for the answer of a conversation with another bot it opened. |
| `desktop_*` | Start and follow development conversations in the projects your computers and the server's workspaces environments gave it, one per call; see [Work in the projects of your computers](#work-in-the-projects-of-your-computers). Reads run without approval prompts; changes follow its ceiling. |
| `runner_*` | Send heavy jobs to the computers that run jobs for it and follow them; see [Run heavy jobs on your computers](#run-heavy-jobs-on-your-computers). Reads run without approval prompts; sending and cancelling follow its ceiling. |

A bot cannot directly use your computer's screen, browser, terminal, accounts, or local files. It reaches the projects of your computers only through `desktop_*`, as conversations that run on each computer under the access that computer gave. It can use the credentials and files you explicitly bring to its environment, which the other bots of that environment can use too. Its approval ceiling bounds how far it may run without you:

| Ceiling | Automatic work | Waits for you |
| --- | --- | --- |
| **Ask for approval** | Unprotected reading. | Other edits, commands, new sites, and MCP tools. |
| **Approve for me** | Reads and edits its own folder, opens sites, and uses MCP tools. | Commands and work outside that folder. |
| **Full access** | Commands and edits in its environment's container, including files other bots use. | Actions requiring separate authorization. |

The memory writes listed above are explicit bot exemptions. Permanent deletion with
`memory_forget` keeps the normal approval gate; it is not one of those exemptions.

The ceiling is a maximum, not a request for broader permission. The bot cannot raise it; pending permission decisions stay with you even when you choose **Full access**. The ceiling and **Conversations with other bots** limit a bot's own tools and messages. They do not isolate it from other bots in its environment.

Permission cards appear in the conversation while pending and disappear once
approved, denied, or expired.

## Security and data

Pairing codes are one-use and expire after ten minutes. Any paired device can create pairing codes for other devices (at most five unused at once); a new device gets the same authority as every other paired device. The gateway stores **hashes** of paired-device tokens and pairing codes, while the desktop app stores its device token in secure storage when available (otherwise only until the app closes). A paired device has authority over **all** environments and bots, including their screens, settings, and messages. Remove a lost device in **Settings → Bot servers → Paired devices**, from the mobile app's **Paired devices**, or with `devices revoke`; it can no longer reach the gateway. A gateway from before the `devices` feature lists and revokes devices only with the command. For a manually managed server, tailnet-only HTTPS limits who can reach the public listener; it does not narrow a paired device's authority.

The gateway's private `/data/gateway.sqlite` database (Compose `gateway-data`) has mode 0600 in a 0700 directory. It stores environment and bot profiles, routines and prompts, routine runs, owner memory, activity, peer messages, device token hashes, and **plaintext** secrets needed to restart containers: a control token and keyring password per environment and a gateway token per bot. Host root can read them. API keys pass through the gateway when added but are **not stored** there; the environment stores them in its own encrypted credential store inside its home volume. The one exception is the server's **dictation key** (OpenAI or Groq), which phones dictate through: the gateway keeps it in plaintext in this database and calls the provider with it; no route returns it, only its last four characters. Each environment's keyring password is also present in Docker container metadata, so host root can decrypt those credentials. Secrets flow only from your computer through the gateway to the environment and are never returned. Logs redact fields named for tokens, keys, passwords, prompts, messages, and similar secrets; protect log access and avoid putting secrets in bot or environment names or error text.

**Inside an environment, bots trust each other.** Its bots run in one container as the same Linux user, with one home folder and one unlocked keyring. A bot that can run commands, because of **Full access** or a command you approved, can read and change the other bots' files, conversations, memories, browser profiles, and stored credentials; operate their screens and programs; and use their gateway tokens to act as them toward the gateway, for example to send a peer message or save owner memory as another bot. The approval ceiling and **Conversations with other bots** limit each bot's own tools and messages but are not a security boundary inside an environment. Put bots that must not share data or credentials in separate environments.

**Environments are separated from each other** as bots were before environments: each has its own container, home volume, keyring, and control token. This separates ordinary activity, but it is not a hostile-code security boundary against the Docker host. All environment containers share the fleet Docker bridge network, and Maestrly does not filter traffic between them: a program that a bot starts and that listens on a network port can be reached from other environments. The gateway protects its own services on that network: its public API refuses fleet-network clients, the internal API accepts only fleet-network and loopback clients and identifies each bot by its gateway token, every control-server request needs the environment's control token, and screens have no port of their own: they stream through the control server.

The gateway mounts the Docker socket. Docker socket access is effectively root authority on the host, so treat the gateway and anyone who can modify it as trusted. The supplied seccomp profile allows namespace syscalls needed by Chromium's sandbox. The Maestrly main renderer inside the environment runs with `sandbox: false`: a compromised page in that renderer can control the environment's container and every bot in it, though its normal container boundary does not directly grant access to the Docker host. No control port should be published on the host. Screens stream only through the control server, which authenticates screen tunnels; the environment itself drops a watching viewer's input, so watching never depends on the app. Control of a bot's **Browser** or **Apps** screen requires your takeover of that bot. Control of the environment screen needs no takeover, because it shows only Maestrly's settings, but it shares a display with the bots' browser areas: the gateway allows one control session on that display per environment at a time. Takeover holds exactly one bot. Device revocation closes active screen and event streams and gives back any screen held by that device. Configuration from a computer is recorded in activity on the environment, with the device name and counts only. See the broader [security model](security-model.md#bot-environments).

**A bot reaches only the computers that linked it.** The gateway database also records which computers gave which
bot access to their projects: the device, the opaque `desktopId` the bot knows that computer by, and the name the
computer chose. It never stores what a computer granted, its projects, or a conversation. A paired device can list
and remove any computer's link to a bot, but only that computer can link itself, and only that computer receives and
answers the calls meant for it: an answer from any other device is refused. Revoking a device removes its links and
fails the calls waiting for it. Each computer also re-checks its links with the server whenever it reconnects, and a
link without access on its side, or access without a link on the server, is removed.

**A bot runs jobs only on the computers that linked it, and can run any command there.** With **Native**, a job runs
as the user signed in to that computer and can reach everything that user can; with **Container**, it runs in a
container without privileges or the Docker socket. Link only bots you trust. Only the computer itself can link a bot,
and only the computer a job is assigned to can take its files, send its log and outputs, and end it. The gateway
stores the links (bot, device, the opaque `runnerId`, and the name), what each runner last reported about itself, and
each job's state; it keeps a job's command, image, and environment variables only until the job ends, and never
stores files, logs, or conversations, which it relays without keeping. The bot's environment checks output archives
for paths and links that leave the folder, and the runner checks every file it receives against its SHA-256. One
bot's files and caches are never used by another bot's jobs.

**Backups hold an environment's secrets**, and the gateway keeps the credentials of their destination and their
recovery key: see [Environment backups](security-model.md#environment-backups).

Environments and their default compaction models move the gateway database to
schema v7. Older gateways that do not support v7 refuse to open it; back up the gateway volume before upgrading and
restore a matching backup to downgrade. Keep the desktop app, gateway and bot images
compatible. See [memory storage](local-data.md#memory-storage),
[bot environment data](local-data.md#bot-environment-data) and the
[memory security model](security-model.md#agent-and-bot-memory).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Docker is not running | Start Docker and wait until it is ready, then use **Check again** in **Settings → Bot servers**. |
| Docker permission denied (Linux) | Add your user to the `docker` group, sign in again, then use **Check again**. |
| Compose plugin missing | Install the Docker Compose plugin, then use **Check again**. |
| Bot server images unavailable or download failed | Check the internet connection and free disk space. For a packaged app, check that both GHCR images for the app's version are public; for an unpackaged app on this computer, build them with `node scripts/bot-fleet-images.mjs`. Then **Try again**. |
| **The server's identity changed** | Verify the VPS's SSH host key fingerprint with your provider or administrator before using **Set up again**. A changed key stops the tunnel. |
| SSH tunnel cannot reach the gateway | Check that SSH forwarding is enabled on the VPS (`AllowTcpForwarding yes` in `sshd_config`) and that the gateway listens on the server's `127.0.0.1:7443`. |
| VPS setup needs passwordless `sudo` | Sign in as root or give the SSH user passwordless `sudo`; Maestrly uses `sudo -n` and cannot answer a sudo password prompt. |
| **Sign in again** after restarting | The generated SSH key was held only in memory because secure storage was unavailable. Use **Set up again** with the server's password or key; Maestrly keeps the pairing and replaces its key. |
| **setup needed** / **Needs a model account** | Add an account under **Environment accounts** in the bot's environment view, or use **Log in on the environment screen**. Then choose the bot's **Main model**. |
| **Needs a compaction model** | Choose the environment's **Default compaction model**, or a model of the bot's own in its **Settings** tab; reconnect the environment's account if it became unavailable. Queued messages resume when setup is complete. |
| "Every Claude (or Codex) account in the rotation list reached its usage limit." | The message stays queued. The bot tries again when the first account of the list is expected back, checks at least every 10 minutes meanwhile, and checks at once when you send another message; the conversation says so once. Add another account to the provider's list under **Account rotation**, or wait. |
| The environment screen shows Maestrly's settings but ignores clicks and scrolling | A native dialog no one answered disabled the window. Environments on images from before this fix opened a "Save as" dialog for every file their browsers downloaded. Restart the environment on a current image: downloads now go straight to `~/Downloads`. |
| **Disk** shows **Downloads** as large as the whole environment, or files a bot's browser downloaded sit loose in its home folder | On images from before this fix, an environment took its home folder itself as its Downloads folder: its browsers saved files there, and **Disk** counted the whole home folder as **Downloads**, so the bar added up to about twice the real size. Restart the environment on a current image: downloads go to `~/Downloads`, and **Disk** measures only that folder. Files saved before stay where they are. |
| A bot stays on one command for hours, then archiving, restoring or restarting it fails and its environment's other bots can no longer be started, archived or moved | On images from before this fix, a command whose output a program it left running still held (such as `xclip`, which keeps serving the clipboard) never ended, not even at its timeout or when stopped, and uninstalling that bot then held every install and uninstall of its environment. Restart the environment; its bots come back with their data. Current images end the command when its shell exits, and an uninstall goes on without a turn that has not ended after 20 seconds. |
| **offline** or **starting** | Check the environment's container and gateway health, image version, server resources, and the **Server** page. Try **Start** or **Restart** on the environment. |
| "This bot shares its environment. Restart the environment instead." | A desktop app from before environments, or the API, tried to start or stop one bot of a shared environment (or to restart it, on a gateway without `bot-restart`). Use the environment's actions in a current desktop app. |
| "Restart this environment to update it before restarting one of its bots." | The environment still runs a bot image from before environments, which cannot restart one bot alone. Restart the environment from its environment view or the **Server** page. |
| "Restart this environment to update it before adding bots." (or before configuring it from your computer) | The environment still runs a bot image from before environments. Restart it from its environment view or the **Server** page. |
| "Restart this environment to update it before opening this screen." | The environment runs an image from before video screens. Restart it from its environment view or the **Server** page; the restart moves it onto the current image. |
| "Update the bot server to open this screen." | The bot server predates video screens. Update the server (**Update bots** for a server Maestrly installed, otherwise both images as described above). |
| A screen stays on **Connecting to screen…** or shows **Screen unavailable** | The environment's log names the screen encoder's failure: "The screen encoder of … did not start" or "… exited with code …", with the encoder's own lines prefixed "Screen encoder:". Restart the environment; if it persists, check the server's free memory and CPU. |
| **Full (8 bots)** or "This environment already has 8 bots." | Archive a bot of that environment, or choose another environment. |
| "Another screen in this environment is being controlled." | Another session controls a browser area or the environment screen of that environment. Give back or stop controlling it, then **Try again**. |
| "Restore its environment first" / "Start its environment first" | An archived bot's environment is archived, or stopped when deleting the bot forever. Restore or start the environment. |
| "Docker could not change the memory limit" | Docker refused the new limit; the previous one stays. Check the host's memory and the Docker daemon. |
| **System** memory keeps growing, or a warning sign shows processes ended for lack of memory | Check **Swap** on the **Server** page and the environment's view. If the environment used up its own limit, raise it. If the server ran out, give it more memory (for Docker Desktop or OrbStack, in their settings) or lower the environments' limits so that they fit in the server's memory. The gateway also logs `Environment processes ended for lack of memory` with the environment and the counts. |
| **Pairing expired or access was revoked** | Run `pair` again for a fresh code, verify the server address, and check `devices list`. A code can be used only once. |
| **The server uses an incompatible protocol** | Update the desktop app and both server images to compatible versions. |
| **Update scheduled** does not finish | The environment waits while a bot is working, waits for your answer, or is under your control; its environment view names them. Let the turn finish, answer in **Awaiting you**, or give back the screen. **Update now** restarts it at once and interrupts its bots; **Cancel update** keeps its current image. |
| "This server cannot schedule updates yet. Update the server first." | The gateway predates scheduled updates. Update the server (**Update bots** for a server Maestrly installed, otherwise both images as described above), or use **Update environment** to restart each environment at once. |
| **This server is newer than Maestrly** | Another computer updated the server past this app. Update the desktop app; Maestrly never moves a server back to an older version. |
| Screen remains under your control after disconnect | Reconnect and **Give back**, or wait five minutes for automatic release after the control connection is lost. |
| A new Claude model fails with "requires Claude Code X or newer", or shows fewer efforts or a smaller context than on your computer | The environment still runs an older Claude Code. Use **Check for updates** in the **Components** tab of the environment's settings (or **Model runtimes** in its overview on older environments), or on the environment screen open **Settings → Components → Claude Code runtime**. An update that fails keeps the current version; check the environment's internet access and free disk space. If the server sets `MAESTRLY_GATEWAY_BOT_RUNTIME_UPDATES=off`, bots only update when you check by hand. |
| A Claude turn fails with "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh" | The bots of an environment share its Claude account, and only one Claude Code process at a time can renew its sign-in. When several start together after the sign-in expired (routines at the same time, subagents, compaction), the others wait. A turn that has not produced anything yet waits and tries again for about a minute, and the sign-in stays valid, so you do not need to sign in again. If the turn had already started answering, send the message again. If it keeps failing for several minutes, restart the environment. |
| Bot image missing or Docker unavailable | Run `doctor`. Confirm the configured bot image is loaded, the Docker socket works, and the fleet network exists. |

## Verify the installation

To check memory from your computer, save a synthetic preference in **Memory about you**
and ask a bot about it on a later turn. Inspect **Bot memory**, pin an entry and
check a related question for **Recalled: …** using an unpinned entry. Run a routine
that calls `routine_report`, inspect **History**, then run it again and check that
it can refer to the earlier report. Archive the sample owner entry afterward.

- `npm run test --workspace @maestrly/bot-fleet-protocol` checks protocol contracts.
- `npm run test --workspace @maestrly/bot-gateway` checks gateway behavior.
- `npm run test:unit --workspace @maestrly/desktop` checks desktop units.
- `npm run test:e2e --workspace @maestrly/desktop` runs the Electron E2E suite, including `apps/desktop/test/e2e/bot-fleet.spec.ts`, with its usual build and display prerequisites.
- `npm run test:e2e:bot-fleet` is an opt-in Docker end-to-end test. Build both local images first with `node scripts/bot-fleet-images.mjs`. The test creates an isolated gateway, two real environments, and a deterministic local model. It checks pairing, protocol guards, SSE, accounts, model tool calls on the apps screen, approvals, peer delivery, video screen view and control (key frames, pointer injection, Caps Lock typing on an apps screen, and UTF-8 clipboard both ways with PRIMARY never sent), takeover, pause, scheduled and bot-created routines (each run in a conversation of its own, its report kept when that conversation is deleted), owner and bot memory, and compaction, including a bot's model becoming its environment's default. It then adds a second bot to one environment and checks that no container is created and that the bot inherits the environment's default compaction model, and that changing the default reaches only the bots that inherit it; that both bots run turns at the same time with their own models, type on their own apps screens at the same time, and each drive a Chromium of their own on their own display through a DevTools pipe, without sharing site cookies; the placement of the environment screen; that a second control session on the shared display is refused; archiving and restoring one bot; an environment restart; the separation of the two environments; archiving and permanently deleting bots and environments; and an environment update that waits while a bot works, then recreates the container on a newer image with the conversations kept. That last check briefly points the configured bot image's tag at a derived image and tags it back before it passes, or on exit. It saves screen captures under `.bot-fleet-local/screens/` and removes its Docker resources on exit. Pass `-- --keep` to retain them for debugging. A workspaces step, also runnable alone with `npm run test:e2e:bot-fleet:workspaces`, uses a Compose project and containers of its own: it creates a workspaces environment with a folder of its own under a folder of the Docker host mounted and a network of its own, creates a second one with a CPU limit and checks that the first cannot reach it and that deleting it removes its network, checks that a bot in a workspaces environment is refused, adds an account through the gateway, opens the bridge with a ticket, creates a project under the mounted folder, runs a chat turn whose model navigates, reads, and takes a picture with the host's browser, writes a file from a host terminal, and checks that revoking the device closes the bridge. A final focus test uses a separate container, with its bots on the built-in browser (`MAESTRLY_BOT_BROWSER=electron`), and real keyboard input over the screen stream to check popups, native JavaScript dialogs, screen changes and focus restoration. Its report is saved under `.bot-fleet-local/focus/`, and its container and volume are always removed, including with `--keep`.
- `deploy/bot-fleet/test/screen-encoder-smoke.mjs` checks the screen encoder alone, inside a throwaway container of the bot image: its stream, key frame and pointer sprite, pointer input held to its region, the UTF-8 clipboard, CLIPBOARD-only reporting, and its exit when its input closes. Its header shows how to run it.

In a run of that end-to-end test on a local Linux/arm64 Docker host, with bot images built from this source, synthetic data, the deterministic local model, the default 4 GiB limit, and no screen open, the test measured after memory stopped changing:

| Environment state | cgroup memory | Summed PSS | `docker stats` |
| --- | --- | --- | --- |
| One bot, idle after its turns | 587.9 MiB | 479.9 MiB | 472.3 MiB |
| Two bots, idle, the second before its first turn | 1,044.9 MiB | 792.8 MiB | 727.6 MiB |
| Two bots, idle after turns that used browser pages and apps windows | 748.7 MiB | 647.4 MiB | 636.6 MiB |
| No bots, after its only bot was deleted forever | 375.7 MiB | 461.7 MiB | 362.4 MiB |

The first three rows are one environment at different times; the last row is the test's other environment. Readings moved while settling (the one-bot reading fell from about 668 MiB to about 588 MiB), and open pages and programs add memory, so treat these figures as one sample rather than a budget.
