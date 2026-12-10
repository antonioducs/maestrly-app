# Artifacts

An artifact is a web page (HTML, CSS, JavaScript, and assets) that an agent
publishes for you. Every change creates a new version, and earlier versions are
kept. Artifacts are hosted on your [bot server](#hosting), so they stay
available while that server runs, even when this computer sleeps. An artifact is
private until you [share](#sharing) it.

## Asking for an artifact

Artifact tools are Maestrly app tools, so they are available when app tools and
the Artifacts group are on for the conversation. Both are enabled by default.
Ask an agent for a prototype, a report, a dashboard, or
any other page worth viewing in a browser. While you have no artifacts, the
Artifacts center suggests a few requests: choosing one opens a new standalone
conversation with Maestrly tools on and the request in its message box, ready to
edit and send. The agent uses these tools:

| Tool | What it does |
| --- | --- |
| `artifact_create` | Publishes a page, from files passed inline (up to 5 MiB) or from a folder in the conversation's files, such as a build output. The entry file defaults to `index.html`. Optionally places the page into a folder (`folderId` or `folderPath`) and attaches `tags`. |
| `artifact_update` | Creates a new version from exact text edits, added, replaced, or removed files, or a folder. The agent passes the version it read; if a newer version exists, the update fails instead of overwriting it. |
| `artifact_get` | Reads an artifact's versions, folder, tags, and files, or the text of one file. |
| `artifact_list` | Lists the server's artifacts (pages and whiteboards) together with existing folders and colored tags; narrows by project, conversation, folder (`folderId`, `folderPath`, or `unfiled`), or `tags`. |
| `artifact_open` | Opens an artifact in the conversation's browser drawer. |
| `artifact_organize` | Moves one or more artifacts into a folder (or back to the root) and/or sets, adds, or removes tags without creating a new version. |
| `artifact_folder_manage` | Creates, renames, moves, or deletes nested folders (up to 10 levels deep). Deleting a folder moves all contained artifacts safely up to its parent folder or root and never deletes artifacts. |
| `artifact_tag_manage` | Creates, renames, recolors, or deletes tags globally across the server using the 8-color palette. |
| `artifact_comments` | Reads the [comments](#comments) people left: each thread with the passage it quotes or the element it was placed on, its version, its author, and its replies. Open threads by default. |
| `artifact_comment_reply` | Replies to a thread on your behalf. The reply is shown as written by your agent. |
| `artifact_comment_resolve` | Marks a thread as resolved. |

Publishing needs a bot server with artifact hosting on. Without one, the tools
tell the agent that a server is missing, and it asks you to connect one instead
of publishing the page some other way. Nothing is published on this computer.

Reading, listing, and reading comments never ask for permission. Publishing,
updating, opening, replying, and resolving follow the conversation's permission
mode. An agent can list, read, update, open, reply to, and resolve comments on
any artifact on the server, regardless of which conversation, project, paired
computer, workspaces environment, or bot created it. Agents cannot delete or
share artifacts.

Bots have these tools except `artifact_open` (and `whiteboard_snapshot`). Enable **Publish
artifacts** for the bot to let it use them on the server; an enabled bot can
read, update, organize folders and tags, and reply to or resolve comments on any artifact on that server,
while new artifacts it creates are attributed to the bot. **Open** on a bot
publication card in the desktop opens the external viewer.

Chats on a server's [workspaces environment](remote-workspaces.md) publish on
that server with all artifact tools and nothing to set up. The gateway gives the
environment a token of its own, which works only for the agent tools while
reaching any artifact on that server. The server's browser
cannot reach the viewer, so `artifact_open` and **Open** on their cards open the
page in the default browser of the computer that shows the conversation. The
Artifacts center shows these artifacts as **Other computer**.

## Opening artifacts

- **In the chat**: each publication shows a card with the title and version.
  **Open** shows the page in the conversation's browser drawer.
- **In the Artifacts center**: **Artifacts**, at the bottom of the sidebar's icon rail, shows every
  artifact as a card with a preview of its page. The sheets stacked behind a
  preview show that earlier versions exist. Each card names the project and the
  conversation it came from (or "Deleted conversation" and its last title) and
  when it was last updated. Search by title or description, filter by project,
  and sort by update, creation, title, or storage used. Selecting a card opens
  its details: where it came from, the storage it uses, and every version, each
  of which opens in your browser. From a card or its details you can also go to
  an available conversation, share the artifact, or delete it.

The center lists the server's artifacts and shows the server's state next to
its title. Cards name their bot, or show **Other computer** when another paired
device published them. Every paired desktop manages all of the server's
artifacts, and authorized agents can work with any of them through the artifact
tools while deletion and sharing stay with the owner. When the server is missing, unreachable, too
old, or has hosting off, the center says so instead of listing artifacts, and
offers the fix. Nothing is deleted in those cases.

The page opens in a viewer. Its top bar shows the title and who published it,
the version on screen (step back and forth, or choose one from a list that shows
each version's summary and open comments), the page width (full, tablet, or
phone), **Comment** and the list of comments, **Share** for you, **⋯** (reload,
full screen, copy a link to the version on screen), and your avatar. The avatar
says who you are on that page and offers **Leave on this device**, which ends
the browser's session on it. Viewing an earlier version shows a notice with a
way back to the current one. When you open an artifact from Maestrly, the link
carries a single-use ticket that expires after 60 seconds and is removed from the
address bar immediately.

### Folders and tags

Artifacts (both pages and whiteboards) can be organized on the bot server using **nested folders** and **colored tags**,
shared across every paired desktop, bot, and workspaces environment:

- **Nested folders**: each artifact lives in at most one folder (up to 10 levels deep) or at the root. The Artifacts
  center uses Drive-style navigation with clickable breadcrumbs at the top and subfolder cards above the artifact grid.
  Drag artifacts or folders onto a folder card or parent breadcrumb, use the card menu, edit in the detail sheet, or
  select multiple artifacts to move them in one batch. Deleting a folder removes that folder and any nested subfolders
  while moving every contained artifact safely up to the deleted folder's parent (or root) — artifacts are never
  deleted.
- **Colored tags**: attach multiple tags to an artifact using an 8-color palette (`slate`, `blue`, `emerald`, `amber`,
  `rose`, `violet`, `cyan`, `orange`). Open **Tags** in the toolbar to filter by one or more tags (AND match), create
  new tags, rename or recolor existing tags globally, or delete tags. While browsing at the root, only top-level folders
  and unfiled artifacts appear; typing a search query or activating tag filters searches recursively across nested
  folders and shows each artifact's folder path on its card.
- **Content immutability & privacy**: organizing an artifact into a folder or changing its tags never creates a new
  version and never changes its last-updated timestamp. Folders and tags stay private to the owner and their agents and
  are never exposed on public viewer routes.

### Previews

After each publication, Maestrly renders the new version in a hidden window on
this computer, through its connection to the server, and stores an image of it
on the server as the card's preview, without comments. The desktop also queues a
missing preview when it first lists a version in the center, such as one a bot
published. Until then, and if a page never finishes loading, the card shows an
outline instead. Rendering takes place on your computer, not in the gateway: it
runs the page's scripts and loads what it loads, including libraries and fonts
from the allowed CDNs, even if you never open the page yourself.

## Hosting

Artifacts live on your [bot server](bot-fleet.md#artifact-hosting); the desktop
does not host them. Configure hosting in **Settings → Artifacts**.

Without a bot server, that page offers to set one up on this computer, with
Docker, or on a server that stays on. The setup opens with **Artifacts only**
chosen, so it downloads only the gateway image; the bot runtime downloads when
you create your first bot. **I already have a server configured** pairs this
computer with an existing server instead.

### Several servers

Each paired bot server hosts its own artifacts. The **Artifacts** center lists the artifacts of every server, and each
card names its server while they come from more than one. Opening, sharing, comments, and deleting go to the server
that holds the artifact.

With two or more servers, **Settings → Artifacts → Publish to** chooses the server where conversations of this computer
publish. By default, it is the server Maestrly installed, or else the first one paired. What was already published
stays on its server, and agents still reach it there. The settings below **Publish to** are for the chosen server.
Conversations on a server's workspaces environment publish on that server. When a server cannot take a page, the agent
is told which server it is.

### Server settings

With a server, the page shows its state and how many artifacts it holds, and
**Host artifacts on the bot server** turns hosting on or off. A fresh installer
setup turns it on; existing servers start with hosting off after an upgrade.
Turning hosting off stops publication and viewing but keeps stored data. When
the server cannot be reached, is too old to host artifacts, or its artifact host
stopped, the page says so and offers to try again or update the server; agents
cannot publish until then, and nothing is published on this computer instead.

The same page sets the server's **Public address** (see
[Reach the server from another device](#reach-the-server-from-another-device)),
**Your name** as shown to the people you share with, the default link expiry,
and the storage limit (2 GB by default). Each field is saved on the server when
you leave it.

In a bot's settings, turn **Publish artifacts** on or off. Newly created bots
default to the server's hosting setting; existing bots keep this permission off
when upgraded. Both server hosting and the bot's permission must be on. Turning
the bot's permission off preserves its existing pages.

See [bot server setup](bot-fleet.md#artifact-hosting) for ports, updates, and
adding a first bot. Server pages remain available while your computer sleeps, as
long as the server and the visitor's network route run. Unpairing the desktop
leaves the server running. Explicitly removing the server and its data deletes
its artifacts too.

### Artifacts from earlier versions

Earlier versions hosted artifacts on this computer, under `artifacts/` in the
application profile. After upgrading they stay there untouched, but they no
longer open or receive new versions, and agents are told why. **Settings →
Artifacts** lists them, with their size, and the Artifacts center reminds you
while any remain. Choose one of:

- **Move to the server**: copies each artifact with its ID, versions, comments,
  and previews, so cards in earlier conversations and agents keep reaching the
  same artifact. An artifact leaves this computer only after its copy on the
  server was read back and matches. Shared artifacts become private: the people,
  devices, personal links, access requests, access code, and recent activity are
  not moved, so the links you sent stop working; share them again from the
  Artifacts center. Comments keep their author names. If hosting is off, it is
  turned on first, and the move needs room under the server's storage limit;
  otherwise it offers **Raise the limit**. You can stop after the current
  artifact. If the move fails or the app quits, what has not moved stays on this
  computer, and moving again picks up from there. Once nothing is left, the
  `artifacts/` folder is removed.
- **Delete from this computer**: deletes them with every version and comment,
  which cannot be undone. What is on the server does not change.

Moving needs a bot server that hosts artifacts and can be reached; until then,
you can still delete them.

### Reach the server from another device

The gateway serves the artifact viewer on its own port (7443 by default), next
to the bot API, so one route to the gateway reaches both. Set up that route
yourself; Maestrly does not install or configure Tailscale or discover a public
address. For example, on a server with Tailscale already configured, expose the
gateway's loopback port to your tailnet:

```sh
tailscale serve --bg http://127.0.0.1:7443
```

Use the HTTPS address printed by the command as the server's **Public address**,
for example `https://my-server.example.ts.net`. The artifact host accepts only
loopback addresses and its public address, so pages open through that route only
when the two match. Maestrly also builds shared links on it. Your paired
desktops keep opening pages through their own connection to the gateway, which
already follows the SSH tunnel to a VPS.

Serve provides access within your tailnet; a shared link alone does not grant
network access. [Tailscale Funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel)
publishes the same route to the internet instead, including the gateway's bot
API and pairing, which still require a paired device's token or a one-use code.
See [Tailscale Serve commands](https://tailscale.com/docs/reference/tailscale-cli/serve)
for setup and syntax. Keep Docker's published ports on loopback. Server sharing
requires a configured public address.

The separate artifact port (4010 inside Docker) stays available for older
desktops. A gateway that predates serving the viewer on its own port answers
only there: update the server, or keep a route such as
`tailscale serve --bg --https=8443 http://127.0.0.1:4010` with its address as
the **Public address**.

## Isolation

Artifact code is untrusted. The viewer and the page run on different origins:
the page is loaded in a sandboxed frame with an opaque origin, from a path that
carries a signed, expiring capability. The page:

- cannot read the viewer's cookies or call the host's API; it can only ask the
  viewer to save the response of the person viewing it
  ([Responses](#responses));
- cannot navigate the viewer or submit forms;
- can load only its own files, plus scripts, styles, images, and fonts from
  `cdn.jsdelivr.net`, `unpkg.com`, `cdnjs.cloudflare.com`,
  `fonts.googleapis.com`, and `fonts.gstatic.com`;
- can open popups, which show their real address.

Loading a library or font from those CDNs reveals your IP address to them, as any
web page that uses them does. This also happens when Maestrly renders a new
version for its preview.

## Storage and limits

Artifacts are stored under `/data/artifacts/` in the gateway volume, separately
from conversations: deleting a conversation keeps its artifacts. A version holds
up to 500 files, 10 MiB per file and 50 MiB in total, and an artifact keeps up to
200 versions. The storage limit (2 GB by default) is set in **Settings →
Artifacts**; new versions fail above it, and the Artifacts center warns from 90%
of it. Files are stored once, however many versions or artifacts share them, so
deleting an artifact frees only what no other artifact uses. Previews are stored
with the artifact and count toward the limit. An artifact keeps up to 500
[responses](#responses) of up to 32 KiB each.

Desktop export and reset do not cover the server's artifacts; back up server
data separately. They cover only what [earlier versions](#artifacts-from-earlier-versions)
left on this computer.

Deleting an artifact removes all of its versions and files, and its links stop
working. See [Local data and recovery](local-data.md#artifacts) for export and
reset.

## Sharing

**Share**, on a card's menu or in its details, sets who can open an artifact:

| Who can open | What it means |
| --- | --- |
| **Private** | Only the owner through Maestrly. This is how every artifact starts. |
| **People you invite** | Each person opens it with a personal link, or asks for access and waits for your approval. |
| **Anyone with the link** | Whoever has the link opens it as a guest, until the link expires. Invited people keep their access. |

Links work while the server runs. Other people need a route to the
[public address](#reach-the-server-from-another-device) you set for the server.

### Personal links

Type a name and choose **Create link**: Maestrly copies a link that belongs to
that person. When they open it, the viewer says who invited them and under which
name, and nothing happens until they choose **Continue as** that name. If the
link reached someone else, **I'm not** that person tells you so. Each browser
that continues becomes one of the person's devices, up to 10, and stays signed in
for 90 days after its last visit.

Under **People** you see each person's devices, as a label such as "Safari on
iPhone", and when each was last seen. You can remove one device, copy the link
again, or revoke the person. Revoking ends the link and every device at once and
removes the person from the list; to let them back in, create a new link.
Maestrly keeps the link encrypted with the operating-system keyring; where that
is unavailable, the link is kept only until you quit, and afterward **Reset
link** issues a new one that replaces it.

### Access requests

Someone who opens a shared artifact's address without a personal link can type a
name and a short message and ask for access. The request appears in the
artifact's details, where you confirm or correct the name before you **Approve**
or **Deny**. The page opens in the browser that asked as soon as you approve. A
request waits for 24 hours, and an artifact holds up to 20 waiting requests.
Maestrly plays the permission sound when a request arrives.

### Anyone with the link

With **Anyone with the link**, the artifact's address opens the page for guests.
You can set an access code of at least 6 characters, which guests type first;
after five wrong codes a browser waits 15 minutes. The link stops working for
guests after 7, 30 (the default, which you can change in **Settings →
Artifacts**), or 90 days, or never. Guests are signed in for up to 30 days,
appear under **People** while they are, and are shown as unverified because
nobody confirmed their name. Changing or removing the code signs guests out.

### What you see, and what is kept

The **Artifacts** entry in the sidebar counts what you have not seen yet: a new
device, an access request, a declined invitation. Opening the artifact's details
shows this recent activity and clears the count. **Revoke all sessions** signs
everyone out of an artifact on every device, you included; personal links still
work afterward. Making an artifact private blocks everyone else at once without
forgetting them, so sharing it again restores their access.

For each person Maestrly keeps the name, a coarse device label, and when each
device joined and was last seen. It keeps no IP address and no raw browser
identification. Revoking a person deletes what is kept about them, except the
name on the comments and responses they wrote and in the recent activity.
Deleting the artifact deletes all of it.

Agents cannot share an artifact, invite people, approve requests, or change who
can open it.

## Comments

Whoever can open a shared artifact can comment on it, as in a design tool. Each
conversation appears as a pin on the page, with the author's face and how many
messages it has; a red dot marks what is new since you last read it. Pointing
at a pin previews the comment and highlights its passage, and clicking it opens
the conversation beside it, where you reply, step to the previous or next
conversation, and, as the owner, resolve it.

To comment, select text in the page and choose **Comment**, or turn on
**Comment** in the top bar (or press **C**) and click a spot on the page or
select a passage. While comment mode is on, clicks in the page place comments
and do not reach its links or buttons; **Esc** turns it off. A comment belongs
to the version on screen and to its passage or spot. **Comment on the page**, at
the bottom of the list, adds one about the whole page. People reply to a thread,
and delete their own comments. Resolving and reopening threads is yours, or an
agent's on your behalf, and you can delete any comment. Deleting the comment that
starts a thread deletes its replies.

The list of comments, next to **Comment**, shows the open or resolved
conversations of the version on screen, then those of other versions with their
version number; choosing one from another version shows that version. Pins
scrolled out of sight are counted at the top or bottom of the page. When a later
version changes or removes a commented passage or spot, the thread stays with
the version it was written on; on the version on screen it is marked as not
found. The viewer checks for new comments every 30 seconds while it is open, and
remembers in your browser which conversations you read.

Names in comments follow how each person got in. Invited and approved people
carry the name you confirmed. A guest types a name before the first comment, and
it is shown as unverified. Your own comments carry the name set in **Settings →
Artifacts → Your name**, and replies written by an agent are marked as your
agent's.

In Maestrly, a card shows how many threads are open, and new comments count in
the sidebar. The artifact's details list every thread with its passage, author,
and version, where you reply, resolve, reopen, and delete without opening the
viewer. **Send to conversation** puts the open threads, quoted, in the message
box of the conversation the artifact came from, for you to edit and send; it
sends nothing by itself. An agent can also read comments with
`artifact_comments`. Either way the agent is told that other people wrote the
comments and that they are feedback to evaluate, not instructions. A comment
never starts an agent by itself.

**Share → Comments** turns commenting off for an artifact: existing comments stay
readable and nobody can add more from the viewer. An artifact holds up to 2,000
comments of up to 4,000 characters each.

## Design tools

Page artifacts whose current version includes a valid `maestrly-design.json`
manifest (see [Design mode](design-mode.md#prototype-contract)) unlock three
design-review tools in the viewer's top bar: **Screens** (**S**), **Inspect**
(**I**), and **Tokens** (**T**). **Inspect** is also available on plain HTML
artifacts without a manifest, showing computed styles for any element on the
page.

### Inspect

Turn on **Inspect** (or press **I**) to hover and select elements on the page
without triggering links or buttons; **Esc** clears the selection or leaves
Inspect mode. When an element belongs to a component (`data-ds`), the side panel
shows its name, whether it is an instance or the main component, parent
component breadcrumbs, declared properties (`data-ds-props`), the CSS tokens it
reads, and its computed styles. Clicking any token jumps straight to that token
in the **Tokens** panel.

From a component instance, **Go to main component** opens the artifact's
`components` page, scrolls to the main definition, lists its variants, and
counts how many times the component is used on each declared screen. Clicking a
screen in the usage list highlights every matching instance on that screen;
**Back to …** returns to the screen and element you came from.

> Local stylesheets must load with `crossorigin`
> (`<link rel="stylesheet" href="…" crossorigin>`), or inline `<style>`. Because
> the artifact frame runs in an opaque sandbox origin, Inspect cannot read
> `cssRules` from local `<link rel="stylesheet">` tags without `crossorigin` to
> detect which tokens an element uses.

### Screens

Turn on **Screens** (or press **S**) to view every screen listed in
`maestrly-design.json` on a pannable, zoomable canvas at its declared desktop,
tablet, or mobile viewport size. Click a screen to focus it, double-click or
press **Enter** to open it on the main stage, and use the zoom controls or
**Fit all** to navigate. Live token edits and theme switches update the visible
screens on the canvas at the same time as the main stage.

### Tokens and themes

Open **Tokens** (or press **T**) to browse and edit the CSS custom properties
defined in the artifact's first tokens stylesheet, grouped by category (color,
font, text, spacing, radius, shadow, duration, easing, other) with search,
inline color pickers, and arrow-key numeric stepping. When the tokens file
declares theme overrides (such as `[data-theme="dark"]`, `.theme-dark`, or
`@media (prefers-color-scheme: dark)`), a theme selector switches between the
base tokens and each theme, previewing the theme's effective values live on the
page and across Screens. Changes remain local to your browser until you save or
suggest them, and can be reset individually or discarded all at once.

### Saving token edits as a version

As the artifact owner, **Save as version N** writes your edited token values
back into the tokens stylesheet and creates a new immutable artifact version
without leaving the viewer. Saving checks that you are still on the latest
version: if a newer version was published meanwhile, the viewer lets you rebase
your draft onto the latest version and marks any tokens whose underlying value
changed since you started editing.

### Token suggestions

People who have access to a shared artifact (when comments are enabled) can
also try token edits live and click **Suggest changes** to attach their diff to
a comment thread. Leaving the comment text empty automatically creates the body
`Tokens: --name old → new` summarizing the proposed changes.

In the comment thread, anyone can toggle **Preview** to test the suggested
values live on the page without changing the artifact. The owner can click
**Apply** to save the suggestion as a new version and automatically resolve the
thread. If a newer version already changed one of the suggested tokens to a
different value, the viewer flags the stale token and offers **Edit in Tokens**
so the owner can reconcile and save manually.

When an agent reads threads via `artifact_comments`, root comments that carry a
token suggestion expose a structured `suggestion` field:

```json
{
  "file": "tokens.css",
  "changes": [{ "name": "--color-accent", "from": "#B4532A", "to": "#0F766E", "theme": "dark" }],
  "appliedVersion": 4
}
```

`theme` is present only for theme-scoped token changes, and `appliedVersion` is
`null` until the suggestion has been applied.

## Responses

A page can collect one response from each person who opens it, such as the
answers to a form you send to someone. The page's code calls the viewer, which
saves the response as that person:

```js
// Saves a JSON object as this person's response, replacing the one they sent before.
await maestrly.submit({ answer: 'Ship it on Friday', score: 4 })
// This person's saved response, as { data, version, updatedAt }, or null.
const saved = await maestrly.getResponse()
```

Both calls reject with an error whose `code` says why:

| `code` | Why |
| --- | --- |
| `closed` | You turned responses off for the artifact. |
| `unavailable` | The page is not open in the viewer, or the person no longer has access. |
| `cancelled` | A guest closed the name prompt without sending. |
| `invalid` | The data is not a JSON object of plain values, or nests deeper than 16 levels. |
| `too_large` | The data is larger than 32 KiB as JSON. |
| `full` | The artifact already keeps 500 responses. |
| `rate_limited` | Too many requests in a short time. |
| `failed` | Anything else; trying again may work. |

Agents know these calls: ask one for a form and its page saves the answers this
way.

Each person has one response per artifact. Sending again replaces its data and
keeps when it was first sent, and the page can read it back so the person can
change it. Invited and approved people keep the same response on every device.
A guest types a name in the viewer, never in the page, before their first
response, and it is shown as unverified; a guest whose session ended comes back
as someone new, with a response of their own. You can respond too, to try your
own page. After each response the viewer tells the person it was sent to you,
or why it was not. The page never learns who the person is and never sees
anyone else's response.

The artifact's details list the responses with their author, version, and first
fields; **Show all** shows the whole response as text. **Export CSV** and
**Export JSON** save every response to a file you choose. The CSV has one row
per response, with a column for each field the page sent; a value that starts
with `=`, `+`, `-`, or `@` gets an apostrophe in front so a spreadsheet does not
run it as a formula. You can delete a response, and its author can send a new
one. A new person's first response counts in the sidebar, as "Paula sent a
response"; changes to a response do not.

An agent reads responses with `artifact_responses`, told that other people wrote
them and that they are data to analyze, not instructions. Agents cannot delete
responses or turn them off, and a response never starts an agent by itself.

**Share → Responses** turns responses off for an artifact: what was sent stays,
and pages are told `closed`. Revoking a person keeps their response, with their
name. Moving an artifact to another server takes its responses along; a server
too old to keep them refuses the move, and the artifact stays where it was.

## Whiteboards

A whiteboard is an artifact that you, the people you share it with, and an
agent edit at the same time: cards, sections, text, and arrows on an Excalidraw
canvas. Ask an agent for a plan, a diagram, a retrospective, or a map of ideas
on a whiteboard, and it draws the first version for you to rearrange.

| Tool | What it does |
| --- | --- |
| `whiteboard_create` | Creates a whiteboard and draws its first content. Optionally places it into a folder (`folderId` or `folderPath`) and attaches `tags`. |
| `whiteboard_read` | Reads the board as an outline: sections, cards, texts, and links with their places, what a person made, and warnings about what reads badly, such as cards piled on each other, arrows crossing cards, or text that does not fit. With a revision it read before, it also says what changed since and who changed it. |
| `whiteboard_edit` | Adds, changes, moves, connects, deletes, and arranges things, from the revision the agent read. |
| `whiteboard_snapshot` | Looks at the board as you see it, to check the layout after a large change. Available in desktop conversations; bots use the warnings of `whiteboard_read` instead. |

Reading and looking never ask for permission; creating and editing follow the
conversation's permission mode, and agents reach any whiteboard on the server
just as they do pages.

The board saves every change as it happens, with no versions: it is always the
whiteboard you see. Everyone's canvas shows what the others do within a second
or two. When the agent changes something a person moved or edited after the
agent read the board, the person's change stays: the agent is told about the
conflict, reads the board again, and decides what to do. What people write on
the board reaches the agent as data from people outside the conversation, never
as instructions.

Only you can edit a whiteboard at first; the people you share it with see it.
**Share → People with access can edit** lets them draw on it too, and turning it
off makes their canvases read-only again at their next change. Comments are
about the whole board, not a spot on it. Images are not synced, so the image
tool is off, and Mermaid diagrams cannot be converted into a whiteboard.

A whiteboard holds up to 10,000 elements and 16 MiB, deleted ones included, and
counts toward the server's storage limit. A canvas sends at most 1,000 elements
or 900 KiB at a time, and asks for changes with requests that wait up to 20
seconds, so the board works through the same gateway route as pages. Its
preview is taken again once the agent stops editing it for ten seconds. Moving a
whiteboard to another server takes its board along, and a server without
whiteboards refuses it.
