# Privacy

Maestrly stores application state locally. It has no automatic telemetry,
analytics, crash reporting, or diagnostic upload to the maintainer. Optional
integrations access the network as described below.

## Stored data and credentials

The local profile contains conversations, settings, usage records, and app-owned
assets. Notes, memory, repositories, and Git worktrees also use project files.
Production, beta, and development profiles are separate.

Application-managed credentials stay in the Electron main process and are
persisted using operating-system encryption through `safeStorage`. Persistence
fails closed when encryption is unavailable. Provider CLIs, Git helpers, SSH
agents, browsers, and MCP servers maintain independent credential stores. The
Google Antigravity ACP server keeps each Google account's sign-in in a file
inside the profile, in a directory with owner-only permissions rather than
operating-system encryption.

The mobile app keeps each paired server's device token in the iOS Keychain or
the Android Keystore. The list of paired servers, preferences, and messages not
yet sent stay in the app's storage on the phone. The app talks only to the bot
servers you paired and, for notifications, to the push services below. It has no
telemetry. See [Mobile app](docs/mobile.md#data-on-the-phone).

Logs stay local unless deliberately shared. Redaction cannot remove every
sensitive filename, project name, path, model name, or content excerpt; review
and sanitize diagnostics before posting them.

## Network access

| Feature | Data and destination |
| --- | --- |
| AI providers | Prompts, selected conversation history, instructions, attachments, and allowed project/tool context go to the configured provider under its terms. |
| Google AI (Antigravity) | Google's Antigravity ACP server, downloaded from `dl.google.com` at sign-in or update (version checks use `raw.githubusercontent.com`), sends prompts to Google and reaches Maestrly's tools through a token-protected loopback MCP endpoint. |
| Shared artifacts | Pages you choose to share are served by Desktop or your paired bot server to the people you invite, or to anyone with the link. You provide external access; no hosted Maestrly relay is required. The selected host stores each person's name, a coarse device label, and visit times, and no IP address. |
| Model metadata | `models.dev` may receive metadata requests for model limits and pricing. |
| Git and GitHub | Remote operations contact the selected Git host or GitHub. |
| Browser and web tools | Navigation and fetches contact their selected destinations. |
| Web search | Search queries go to the provider selected in Settings → Tools → Web search: Tavily (`api.tavily.com`), Brave Search (`api.search.brave.com`), OpenAI through your ChatGPT subscription, Google Search through your Google AI subscription (Antigravity), or DuckDuckGo (`html.duckduckgo.com`). Automatic mode can try them in that order. Google cites its sources through redirect links on `vertexaisearch.cloud.google.com`; Maestrly reads only each redirect's destination there, without opening the cited pages. Tavily and Brave keys are stored in the operating-system keyring. |
| Browser address bar | Text typed in the drawer browser's address bar goes to Google's suggestion service (`suggestqueries.google.com`) without cookies, except URLs with a scheme, local hosts, and IP addresses. Favicons of visited pages are fetched with the browser's session. Browsing history stays in the local profile. |
| MCP | HTTP servers receive requests at their configured URLs; stdio servers run locally but can make their own network requests. |
| Skills and runtimes | Searches and installs can contact skills.sh, GitHub, npm, OpenAI asset hosts, and configured upstream sources. |
| Embedded editor | Initial VS Code CLI/server setup can contact Microsoft's download service. While you have opened the editor in the last 14 days, the app checks Microsoft's update service (`update.code.visualstudio.com`) a few minutes after starting and every 6 hours, and downloads each new VS Code server version in the background. The editor server binds to loopback with a token. |
| Local ML | Inference runs locally; runtime/model preparation may download assets from npm, native dependency hosts, and Hugging Face. |
| Mobile notifications | When you turn them on, the phone gets a push token from Apple or Google through Expo and gives it to each paired server. The server sends notifications through Expo's push service to Apple or Google; each carries the bot's name or the chat's title and a fixed phrase, never message content. |
| Interactive answers | Interfaces in answers, on a computer or on a phone, may load images, video and audio from any web address, and libraries and fonts from a few public CDNs. Those servers see the device's IP address and the addresses requested. |
| Mobile dictation | With **This phone**, the phone's speech recognition (Apple's, Google's, or the phone maker's) turns your speech into text and may process the audio on its servers; Maestrly and your server receive only the text you send. With **Server**, the recording goes to your bot server, which sends it to OpenAI or Groq with the server's dictation key and keeps none of it. |
| Desktop Realtime calls | Audio goes to OpenAI with your API key. While a call is active, the voice service may also receive conversation names, status, questions, task summaries and replies from the selected conversation or the global assistant. In global assistant mode this can include questions and options, permission previews, plans and help requests from local conversations, paired computers and bots. OpenAI speech also receives prompts it reads aloud. When choosing a destination, the voice service can receive matching computer, workspace and conversation names, branches and identifiers. For remote calls, the paired host receives instructions as text and returns conversation summaries and updates. Instructions go to the destination’s provider. Maestrly stores recovery text in its local database, not call recordings. You can discard undelivered drafts in the assistant. Sent messages remain in chat history. |
| Voice dictation | With **This computer** (the default), audio is transcribed locally and never uploaded. The voice model is downloaded from Hugging Face (`huggingface.co` and its `hf.co` CDN) only after you confirm. With **OpenAI** or **Groq**, each recording goes to that provider with your API key, under its terms. A sent transcription goes to the conversation's provider like any typed message. |

Providers and integrations apply their own privacy and retention policies.
Maestrly does not add analytics to provider calls; the Copilot runtime starts with
session telemetry disabled. Authentication and provider requests still reach
that provider. Review custom URLs, installed tools, and permissions before use.

Server artifacts, their files, sharing state, and comments are stored on your
bot server. Desktop conversations publish there only when that destination is
selected; bots need their publication permission and server hosting enabled.
The desktop renders missing previews when it lists server artifacts, running
the page's scripts under the artifact sandbox and loading allowed CDN resources.
Those CDN requests can reveal the desktop's IP address even without an explicit
page opening. Comments remain untrusted feedback and never start an agent turn
by themselves. See [Artifacts](docs/artifacts.md).

## Export and deletion

In-app exports include supported database state and app-owned assets with integrity
metadata. They exclude provider credentials, repositories, worktrees, search
indexes, embeddings, and reproducible caches. Back up projects separately.

Desktop export and reset exclude server artifacts. Back up the gateway volume
separately. Disabling artifact hosting preserves its data; unpairing leaves the
server running. Explicit removal of the server and its data deletes its artifacts.

Reset previews removal of app-owned state and preserves repositories/worktrees.
Deleting a profile does not erase OS backups, filesystem snapshots, provider
records, Git remotes, or credentials held by other tools. Remove those through
their owning system. See [Local data and recovery](docs/local-data.md).

Maestrly does not sell local data or automatically send it to the maintainer.
Sharing occurs through integrations or destinations selected by the user or an
allowed agent operation. Component licenses and terms are listed in
[Third-party notices](THIRD_PARTY_NOTICES.md).
