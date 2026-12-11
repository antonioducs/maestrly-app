# Audio and video vision — design

Date: 2026-12-11 · Status: draft

## Goal

Deliver audio and video natively to managed subscription models that support
them — **Antigravity (`agy acp` 1.5.27+)** for audio, video, and PDF, and
**Codex (`codex app-server`)** for audio on models whose `inputModalities`
include `'audio'` (such as `gpt-6.3-astra`) — across desktop chat attachments,
inline `@file` references, host-tool file inspection (`read_media`), and Bot
Fleet conversations.

When the active runtime or model does not accept native audio or video (for
example video on Codex, or audio/video on Claude, Copilot, Cursor, BYOK, or
Antigravity `< 1.5.27`), Maestrly delegates to the configured multimodal
interpreter (`chat.imageInterpreter`) if that interpreter supports the media
kind, caching the exhaustive description on the message part or ephemeral tool
result, and otherwise sends an explicit omission note.

## Decisions

| Question | Decision |
| --- | --- |
| Providers in scope | Managed subscriptions only: **Antigravity (`agy acp`)** and **Codex (`codex app-server`)**. OpenAI Responses BYOK (`input_audio` / server `video_read`) and `@ai-sdk/google` BYOK are explicitly deferred to follow-up work. |
| Fallback without native support | **Native + Interpreter** (no `ffmpeg` dependency). Non-native runtimes invoke the configured interpreter (`chat.imageInterpreter`) when capable of the media kind, caching `description` / `descriptionModel`; otherwise they receive an explicit omission text note. |
| Surfaces in scope | Desktop chat composer + history + OS open preview, inline `@file` mentions, read-only host tool `read_media` (desktop agents and bots), and Bot Fleet (`@maestrly/bot-fleet-protocol`, `apps/bot-gateway`, `apps/desktop/src/main/fleet/instance/*`, desktop `BotComposer`). Mobile (`apps/mobile`) is deferred to a follow-up. |
| Media formats | Validated strictly by container magic bytes in `media-magic.ts` (never by extension or MIME alone): **audio** `audio/wav`, `audio/mpeg`, `audio/mp4`, `audio/ogg`, `audio/webm`, `audio/flac`; **video** `video/mp4`, `video/quicktime`, `video/webm`, `video/x-matroska`, `video/x-msvideo`. Codex native audio is gated to its supported subset (`wav`, `mp3`, `m4a`, `webm`, `ogg`); `flac` falls back to interpreter/omission on Codex. |
| Per-file and message limits | Audio: 20 MiB (`MAX_ATTACHMENT_AUDIO_BYTES`), max 4 per message (`MAX_ATTACHMENT_AUDIO_PER_MESSAGE`). Video: 20 MiB (`MAX_ATTACHMENT_VIDEO_BYTES`), max 2 per message (`MAX_ATTACHMENT_VIDEO_PER_MESSAGE`). Image (5 MiB, max 8) and PDF (10 MiB, max 4) limits stay unchanged, and the image+PDF subtotal stays capped at 20 MiB (`MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE`). Total binary budget across all binary attachments (images + PDFs + audio + video): 32 MiB (`MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE`), keeping base64 payloads (~42.7 MiB) under the 46 MiB `FLEET_MESSAGE_BODY_MAX` and the 64 MiB remote-host IPC frame cap. |
| Antigravity runtime capability | Read `initialize.agentCapabilities.promptCapabilities` on every ACP connection (`image`, `audio`, `embeddedContext`). Gate native audio, video, and PDF blocks on `promptCapabilities.audio === true` (advertised since Antigravity CLI `1.5.27`), so older `< 1.5.27` installations degrade cleanly. Also update the reference pin `ANTIGRAVITY_ACP_VERSION` from `1.5.20` to `1.5.29` (verified official Google auto-updater digests) so fresh installs get multimodal ACP out of the box. |
| Tool-level media inspection | Add dedicated read-only host tool `read_media` (gated by `ctx.ask('read', ...)` + `external_directory`, 20 MiB cap). Served over `CODEX_HOST_MCP_TOOL_NAMES` on Codex (forwarding MCP `{ type: 'audio' }` / `{ type: 'image' }` directly to code-mode models), over `antigravity-subscription/host-mcp.ts` with generalized mid-turn ACP steering (`deliverToolMedia`) on Antigravity, and via `ALL_TOOLS` on all other runtimes and bots. Update `tools/read.ts` error text for binary media extensions to point models to `read_media`. |
| Bot Fleet capability gating | Add `FLEET_MEDIA_ATTACHMENTS_FEATURE = 'media-attachments'`. Advertise it **only** in `/v1/meta` `moreFeatures` (never in legacy `features`, preserving `FLEET_META_FEATURES_LEGACY_MAX = 20`) and in `INSTANCE_CAPABILITIES`. Never change `fleetGatewayEventSchema`'s closed enum. |

## Out of scope

- `apps/mobile` composer/picker/validation for audio and video attachments.
- BYOK OpenAI Responses API `input_audio` and server-mode `video_read` (planned follow-up using `/v1/files` + `openAIResponsesFetch`).
- BYOK `@ai-sdk/google` native Gemini provider adapter.
- Local `ffmpeg` frame/clip extraction or video transcoding.
- In-app `<video>`/`<audio>` playback widgets in desktop chat bubbles (sent media chips open a read-only copy in the OS default player, matching PDF attachments).

## Architecture

```mermaid
flowchart LR
  subgraph InputSurfaces["Input surfaces"]
    DC["Desktop composer\n(picker, drop, paste)"]
    AT["@file mentions\n(service.ts readMentionPart)"]
    BC["BotComposer & Gateway\n(FLEET_MEDIA_ATTACHMENTS_FEATURE)"]
    RM["read_media tool\n(workspace / bot files)"]
  end

  subgraph Core["Host-owned media boundary"]
    MM["media-magic.ts\ncontainer magic-byte sniffing"]
    AR["attachment-artifacts.ts\n<artifactId>.<ext> sidecars"]
    TM["tool-output.ts\nephemeral ChatToolMedia cache"]
    MI["media-interpreter.ts\nAntigravity / Codex isolated calls"]
  end

  subgraph Runtimes["Subscription runtimes"]
    AGY["Antigravity ACP (1.5.27+)\naudio block + resource blob\n(video/*, audio/*, pdf)\n+ mid-turn ACP steering"]
    CDX["Codex app-server\nUserInput audio (wav/mp3/m4a/webm/ogg)\n+ Host MCP audio/image"]
    OTH["Other runtimes / non-capable models\n(Claude, Copilot, Cursor, BYOK,\nCodex video, Agy <1.5.27)"]
  end

  DC & BC --> MM --> AR
  AT --> MM --> AR
  RM --> MM --> TM

  AR & TM --> AGY
  AR & TM --> CDX
  AR & TM --> MI --> OTH
```

## Data model and persistence

- `ChatAttachmentKind` in `apps/desktop/src/shared/chat.ts` widens to `'image' | 'text' | 'pdf' | 'audio' | 'video'`.
- `zPart` (`type: 'file'`) in `apps/desktop/src/main/chat/message.ts` accepts `'audio'` and `'video'`.
- A persisted audio/video `FilePart` stores only metadata and the opaque handle (`artifactId`, `mediaType`, `byteSize`, optional `description`, `descriptionModel`, optional `hidden: true` for `@file` mentions). Raw media bytes stay on disk, never in SQLite.
- `ChatToolMedia` is added to `apps/desktop/src/shared/chat.ts`:
  `{ id: string; kind: 'audio' | 'video'; mediaType: string; name?: string; byteSize?: number; description?: string; descriptionModel?: string }`.
- `ChatToolOutput` gains optional `media?: ChatToolMedia[]` (and `zToolState` in `message.ts` accepts `media` on `running`/`completed` tool outputs). `toolOutputMedia(output)` mirrors `toolOutputImages(output)`.

## Media sniffing and storage

### `apps/desktop/src/main/chat/media-magic.ts`

Pure, dependency-free container sniffer (no Node/Electron imports outside `Buffer`) used by `attachment-artifacts.ts`, `service.ts`, `read-media.ts`, `tool-output.ts`, and `fleet/instance/incoming-attachments.ts`:

- **Audio**:
  - `RIFF` + `WAVE` → `audio/wav` (`.wav`)
  - `OggS` → `audio/ogg` (`.ogg`)
  - `fLaC` → `audio/flac` (`.flac`)
  - `ID3` or valid MPEG audio frame sync (`0xFF` followed by `(b[1] & 0xE0) === 0xE0`, MPEG version bits `!= 01`, layer bits `!= 00`) → `audio/mpeg` (`.mp3`)
  - ISO BMFF `ftyp` box (bytes 4..8 === `'ftyp'`):
    - major brand `M4A ` or `M4B ` → `audio/mp4` (`.m4a`)
    - generic MP4 brands (`isom`, `iso2`, `mp41`, `mp42`, `dash`) with an explicit audio hint (`declaredMime` starting with `audio/` or `.m4a` filename) → `audio/mp4` (`.m4a`)
  - EBML header (`1A 45 DF A3`) with `webm` DocType in the first 64 bytes and explicit audio hint (`declaredMime === 'audio/webm'` or `.weba` filename) → `audio/webm` (`.weba`)
- **Video**:
  - ISO BMFF `ftyp` box with `qt  ` brand (or QuickTime top-level atom `moov`/`mdat`/`wide`/`free` + `video/quicktime` / `.mov` hint) → `video/quicktime` (`.mov`)
  - ISO BMFF `ftyp` box with video/generic brands (`isom`, `iso2`, `mp41`, `mp42`, `avc1`, `mp4v`, `hev1`, `hvc1`, `M4V `, `dash`) when not classified as audio → `video/mp4` (`.mp4`)
  - EBML header (`1A 45 DF A3`) with `webm` DocType → `video/webm` (`.webm`)
  - EBML header (`1A 45 DF A3`) with `matroska` DocType → `video/x-matroska` (`.mkv`)
  - `RIFF` + `AVI ` → `video/x-msvideo` (`.avi`)
- Exports `CODEX_AUDIO_MEDIA_TYPES = new Set(['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/ogg'])`.
- `image-magic.ts` stays strictly image-only.

### `apps/desktop/src/main/chat/attachment-artifacts.ts`

- Extends `ARTIFACT_EXTS` with audio (`wav`, `mp3`, `m4a`, `ogg`, `weba`, `flac`) and video (`mp4`, `mov`, `webm`, `mkv`, `avi`) extensions so deletion, lookup, and migration work uniformly.
- Adds `decodeAttachmentAudio`, `decodeAttachmentVideo`, `saveAudioAttachment`, `saveVideoAttachment`, `readAttachmentAudio`, `readAttachmentVideo`, `resolveFileAudioBytesSync`, `resolveFileVideoBytesSync`, and `materializeMediaPreview` (writes a read-only copy to `<userData>/chat-attachment-previews/<conversationId>/<artifactId>/<safeName>`, matching `materializePdfPreview`).
- Every reader validates `lstat` (regular file, no symlinks), `expectedByteSize`, per-kind byte ceiling, and magic-byte format before returning bytes.
- `preserveResendAttachments` copies audio and video artifact bytes before truncation on edit+resend.
- `admitChatAttachments` (`attachment-admission.ts`) validates audio and video inputs, enforces per-kind counts (4 audio, 2 video), per-file byte limits (20 MiB each), and the 32 MiB aggregate binary budget across images, PDFs, audio, and video (while keeping images+PDFs bounded by `MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE` when no audio/video is present so existing limits remain intact).

## Inline `@file` references

In `apps/desktop/src/main/chat/service.ts` (`readMentionPart`):

- Accept `{ conversationId, onArtifactCreated }` alongside `cwd` and `m`.
- For regular files (not directories and not `:Lstart-end` line slices):
  - Read the first 64 bytes (or inspect extension + header). If the file matches a supported audio or video container:
    - If `st.size > MAX_ATTACHMENT_AUDIO_BYTES` / `MAX_ATTACHMENT_VIDEO_BYTES` (20 MiB), or adding it would exceed the remaining per-message count (4 audio / 2 video) or 32 MiB binary budget shared with explicit attachments: do **not** read as UTF-8. Return a hidden text `FilePart` noting `[Referenced ${kind} @${clean} (${formattedSize}) exceeds Maestrly's inline media limit and could not be attached directly.]`.
    - Otherwise read the bytes, store via `saveAudioAttachment` / `saveVideoAttachment`, call `onArtifactCreated(stored.artifactId)`, and return a hidden `FilePart` with `kind: 'audio' | 'video'`, `name: '@${clean}'`, `artifactId`, `mediaType`, `byteSize`, `hidden: true`.
- Text files and directories keep existing behavior unchanged.
- Because `hidden: true` parts are excluded from `preserveResendAttachments`, editing and resending a message re-resolves the `@file` mention cleanly from disk.

## Runtime capability negotiation and delivery

### Antigravity (`antigravity-subscription`)

1. **ACP protocol & connection capabilities**:
   - Extend `AcpContentBlock` in `apps/desktop/src/main/chat/acp/protocol.ts` with `{ type: 'audio'; mimeType: string; data: string }` and `{ type: 'resource'; resource: { uri: string; mimeType: string; blob: string } }`.
   - Parse `AcpPromptCapabilities = { image: boolean; audio: boolean; embeddedContext: boolean }` from `initialize.agentCapabilities?.promptCapabilities` in `AntigravitySubscriptionManager.openConnection()` (instead of discarding `initialize`) and expose `promptCapabilities` on `AntigravityConnection` and `manager.promptCapabilities()`.
   - Capability helpers in `antigravity-subscription/models.ts`:
     - `antigravitySupportsNativeAudio(caps)` → `caps.audio === true`
     - `antigravitySupportsNativeVideo(caps)` → `caps.audio === true && caps.embeddedContext !== false`
     - `antigravitySupportsNativePdf(caps)` → `caps.audio === true && caps.embeddedContext !== false`
2. **Prompt serialization (`antigravity-subscription/session.ts`)**:
   - `buildAntigravityPromptBlocks` accepts `supportsAudio: boolean`, `supportsVideo: boolean`, `supportsPdf: boolean`.
   - `part.kind === 'audio'`: if `supportsAudio`, resolve bytes and append `{ type: 'audio', mimeType, data: base64 }`; otherwise append `droppedMediaText(part)`.
   - `part.kind === 'video'`: if `supportsVideo`, resolve bytes and append `{ type: 'resource', resource: { uri: mediaAttachmentUri(part), mimeType, blob: base64 } }` (where `mediaAttachmentUri` produces a sanitized virtual URI `file:///${safeBasename}`, never leaking host `userData` paths); otherwise append `droppedMediaText(part)`.
   - `part.kind === 'pdf'`: if `supportsPdf && sendPdfNatively(part, true)`, resolve bytes and append `{ type: 'resource', resource: { uri: mediaAttachmentUri(part), mimeType: 'application/pdf', blob: base64 } }`; otherwise keep `pdfFallbackText(part)`.
   - `antigravityPromptTextBytes` continues measuring only `text` blocks (Antigravity's 192 KB limit applies to text).
3. **Mid-turn tool media steering (`turn-prompt.ts` & `host-mcp.ts`)**:
   - Generalize `deliverToolImages` to `deliverToolMedia` supporting images (`type: 'image'`), audio (`type: 'audio'`), and video (`type: 'resource'` with `blob`). Keep `deliverToolImages` as a thin wrapper or compatible path so existing image tests and callers stay intact.
   - In `host-mcp.ts`: when a tool result contains `ChatToolMedia` items:
     - If the turn supports that media kind natively (`supportsAudio` / `supportsVideo`), deliver via `deliverToolMedia` (or inline `{ type: 'audio' }` if audio raw bytes `<= ANTIGRAVITY_MCP_INLINE_IMAGE_MAX_BYTES` = 10 KiB; videos always steer via `deliverToolMedia`).
     - If steering fails or the runtime does not support that media kind, fall back to `describeMedia` (interpreter) or `[audio/video omitted: not visible to this model]`.
4. **Error handling (`antigravity-subscription/errors.ts`)**:
   - Translate JSON-RPC `-32602` media validation/size errors from `agy acp` into a clear user-facing error instead of raw JSON-RPC details.
5. **Isolated prompt (`antigravity-subscription/isolated-prompt.ts`)**:
   - Extend `AntigravityIsolatedPromptArgs` with optional `audios?: readonly IsolatedMediaInput[]` and `videos?: readonly IsolatedMediaInput[]`, checking `connection.promptCapabilities` before dispatching and throwing `ModelCandidateUnsuitable` if the running Antigravity binary is `< 1.5.27`.
6. **Reference version pin (`runtime-assets/registry.ts`)**:
   - Update `ANTIGRAVITY_ACP_VERSION` from `'1.5.20'` to `'1.5.29'` (`ANTIGRAVITY_CLI_BUILD_ID = '4984632496750592'`) with the six official SHA-512 base64 digests and measured archive/unpacked byte sizes, plus updates to `THIRD_PARTY_NOTICES.md`, `docs/antigravity.md`, and runtime-assets unit tests.

### Codex (`codex-subscription`)

1. **Protocol (`codex-subscription/protocol.ts`)**:
   - Add `{ type: 'audio'; url: string } | { type: 'localAudio'; path: string }` to `CodexUserInput`.
2. **Audio capability (`codex-subscription/manager.ts`)**:
   - Export `codexModelSupportsAudio(model?: Pick<CodexSubscriptionModel, 'inputModalities'> | null): boolean` returning `model?.inputModalities.includes('audio') === true`.
3. **Prompt serialization (`codex-subscription/runner.ts`)**:
   - `currentUserInputs(message, seedTranscript, options)` accepts `{ dropImages?: boolean; supportsAudio?: boolean }`.
   - `part.kind === 'audio'`: if `supportsAudio && CODEX_AUDIO_MEDIA_TYPES.has(audio.mediaType)`, append `{ type: 'audio', url: 'data:<mime>;base64,<base64>' }`; otherwise append `droppedMediaText(part)`.
   - `part.kind === 'video'`: always append `droppedMediaText(part)` (interpreter description when available, otherwise explicit omission note).
4. **Tool output delivery (`codex-subscription/host-mcp.ts` & `tool-output.ts`)**:
   - Extend `CodexToolContentItem` with `{ type: 'inputAudio'; audioUrl: string }`.
   - Extend `CodexHostMcpContent` with `{ type: 'audio'; data: string; mimeType: string }`.
   - Map `inputAudio` → MCP `{ type: 'audio', mimeType, data }` in `codexContentItemsToHostMcpContent` (verified against `openai/codex` `mcp_content.rs`).
   - Add `'read_media'` to `CODEX_HOST_MCP_TOOL_NAMES` (and include `read_media` in `buildDynamicTools` across Agent, Plan, and Ask modes so Codex models and bots always have access to inspect workspace/bot media files!).
5. **Isolated prompt (`portable-summarizer.ts`)**:
   - Extend `summarizeWithCodexRuntime` with optional `audios?: readonly IsolatedMediaInput[]` so audio-capable Codex models (e.g. `gpt-6.3-astra`) can act as audio interpreters for non-audio models.

### Other runtimes and transcripts

- `message.ts` (`toModelMessages`, `renderTranscript`), `claude-agent-sdk/session.ts`, `cursor-subscription/runner.ts`, `github-copilot/runner.ts`, and `native-transfer.ts`:
  - Add `droppedMediaText(part)` and `transcriptMediaText(part)` in `message.ts` mirroring `droppedImageText` / `transcriptImageText`.
  - All non-native runtimes render `droppedMediaText(part)` (which includes the cached interpreter description when present).
  - Text transcripts and native seeds render `transcriptMediaText(part)` (preserving cached descriptions across compaction and provider switches).

## Host tool `read_media` and ephemeral media cache

### `apps/desktop/src/main/chat/tools/read-media.ts`

- Read-only tool (`metadata: { parallelSafe: true, readOnly: true }`), registered in `ALL_TOOLS` (available in Agent, Plan, Ask, Design, subagents, and Bot conversations — never in `MUTATING_TOOL_NAMES` or `OPT_IN_TOOL_NAMES`).
- Input schema: `{ path: z.string().describe('Path to an audio, video, or image file (relative to the conversation cwd, or absolute).') }`.
- Security & permissions: resolves path with `resolveInside(ctx.cwd, args.path)`, prompts `external_directory` if outside `cwd`, prompts `ctx.ask('read', [rel])`, verifies regular file (`lstat`, non-empty, `<= 20 MiB` for audio/video or `<= 16 MiB` for images).
- Sniffs bytes with `sniffImageFormat`, `sniffAudioFormat`, `sniffVideoFormat`:
  - Image → caches in `tool-output.ts` ephemeral image cache and returns `{ text, images: [image] }`.
  - Audio / Video → caches in `tool-output.ts` ephemeral media cache and returns `{ text, media: [media] }`.
  - Unsupported binary or text file → returns actionable error (`Use the read tool for text files` or `Unsupported media format`).
- Update `apps/desktop/src/main/chat/tools/read.ts` so binary media extensions (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.mp3`, `.wav`, `.m4a`, `.ogg`, `.flac`, `.mp4`, `.mov`, `.webm`, `.mkv`, `.avi`) throw `Binary media file (${rel}); use read_media instead.`

### Ephemeral tool media cache (`tool-output.ts` & `tool-capabilities.ts`)

- Mirror `ephemeralImages` with `ephemeralMedia` (`tool-media:<uuid>` handles, bounded by `TOOL_MEDIA_CACHE_BUDGET_BYTES = 128 MiB`, `TOOL_MEDIA_CACHE_HARD_TRIM_BYTES = 32 MiB`, TTL 15 min, registered as a `ReclaimableResource` in `memory-reclaimer.ts`, cleaned up on conversation delete).
- `mcpResultToChatToolOutput` upgrades `{ type: 'audio', data, mimeType }` MCP blocks into cached `ChatToolMedia` handles instead of flattening them to `'[audio content returned by tool]'`.
- `adaptToolSetForModel` accepts `supportsAudio?: boolean`, `supportsVideo?: boolean`, `codexAudioOnly?: boolean`, and `describeMedia?: DescribeToolMedia`.
  - When a tool returns `media` not natively supported by the current model/runtime, `adaptToolSetForModel` runs `describeToolOutputMedia` (via interpreter) and replaces the binary block with `toolMediaTextForModel(item)` (or omission note) in `toModelOutput`, while keeping the canonical `ChatToolOutput` clean for UI/persistence.

## Multimodal interpreter (`media-interpreter.ts`)

- Reuses the existing `chat.imageInterpreter` configuration (`getImageInterpreter()`) — zero new settings required, fully backward-compatible.
- Dedicated module `apps/desktop/src/main/chat/media-interpreter.ts` mirroring `image-interpreter.ts`'s guarantees:
  - Per-credential-identity in-flight deduplication and failure caching (never retries broken/incapable interpreters on every turn; clears on config change or restart).
  - Capability gate per interpreter candidate:
    - `video` → only Antigravity with `promptCapabilities.audio === true`.
    - `audio` → Antigravity with `promptCapabilities.audio === true`, OR Codex when the interpreter model's `inputModalities` includes `'audio'` and `CODEX_AUDIO_MEDIA_TYPES.has(mediaType)`.
    - Non-capable candidates immediately throw `ModelCandidateUnsuitable` so fallback chain advances cleanly without wasted API calls.
  - Exhaustive prompts tailored for audio (verbatim speech with timestamps, speaker changes, tone, non-speech sounds/music) and video (chronological visual events with timestamps, on-screen text/UI, synchronized speech and sound effects).
  - `describeConversationMedia` runs in `service.ts` `startSend` right alongside `describeConversationImages` whenever the target model/runtime lacks native audio or video (and retires stale native sessions if persisted history parts were enriched).
  - `describeEphemeralToolMedia` serves `read_media` and external MCP audio results when the active turn's model lacks native audio/video.

## Desktop UI and IPC

- `apps/desktop/src/renderer/lib/attachment-kind.ts`: classify `audio/*` or `.wav/.mp3/.m4a/.ogg/.flac/.weba` → `'audio'`, `video/*` or `.mp4/.mov/.webm/.mkv/.avi` → `'video'`; widen `hasArtifactAttachment` to include `'audio'` and `'video'`.
- `apps/desktop/src/renderer/components/chat/ChatPlusMenu.tsx`: add `audio/*,video/*,.mp3,.wav,.m4a,.ogg,.flac,.mp4,.webm,.mov,.mkv,.avi` to `<input accept>`.
- `apps/desktop/src/renderer/lib/draft-attachment-budget.ts` and `ChatView.tsx`: accept audio and video files with per-kind limits and shared 32 MiB binary cap.
- `apps/desktop/src/renderer/components/chat/ChatComposer.tsx` and `ChatMessageList.tsx`: render audio (`FileAudio` / `AUDIO` badge) and video (`FileVideo` / `VIDEO` badge) chips with optional `described` badge (`ScanText`) and click-to-open via `chat:open-attachment-media` (using read-only preview copies via `materializeMediaPreview`, plus `chat:attachment-media-file` for remote-host download, mirroring PDF IPC).
- Update `en` and `pt-BR` i18n catalogs (`chat.ts`, `fleet.ts`) for attachment badges, open errors, oversized media messages, and the updated interpreter description in Settings.

## Bot Fleet protocol, gateway, instance, and `BotComposer`

- `packages/bot-fleet-protocol`:
  - Add `FLEET_MEDIA_ATTACHMENTS_FEATURE = 'media-attachments'`.
  - Add `FLEET_AUDIO_MEDIA_TYPES`, `FLEET_VIDEO_MEDIA_TYPES`, `fleetAudioMediaTypeSchema`, `fleetVideoMediaTypeSchema`, and `FLEET_MEDIA_LIMITS` (`audioMaxBytes: 20 MiB`, `videoMaxBytes: 20 MiB`, `audioMax: 4`, `videoMax: 2`, `attachmentsTotalMaxBytes: 32 MiB`).
  - Raise `FLEET_MESSAGE_BODY_MAX` to `46 * 1024 * 1024`.
  - Widen `fleetAttachmentInputSchema` and `fleetAttachmentListSchema` to accept `'audio'` and `'video'` with matching MIME and size validation.
- `apps/bot-gateway`:
  - Announce `FLEET_MEDIA_ATTACHMENTS_FEATURE` in `/v1/meta` **`moreFeatures` only** (never `features`).
  - Gate incoming `audio`/`video` attachments on `botMessageSend`, `botRunMessageSend`, and `botPeerThreadMessageSend` against the target bot's `FLEET_MEDIA_ATTACHMENTS_FEATURE` capability (returning `PROTOCOL_INCOMPATIBLE` when targeting an older bot).
- `apps/desktop/src/main/fleet/instance/`:
  - Advertise `FLEET_MEDIA_ATTACHMENTS_FEATURE` in `INSTANCE_CAPABILITIES` (`server.ts`).
  - Validate `audio` and `video` magic bytes in `incoming-attachments.ts`.
  - Support audio/video file extensions in `queue.ts` staging and pass `{ kind: 'audio' | 'video', bytes }` into `ChatAttachmentInput[]`.
  - Expose persisted audio/video user attachments in `attachment-files.ts` (`readConversationFile`) and `transcript.ts` (`ownerFileRefs`), and ensure `toolOutputTextOf` recognizes the new optional `media` key on `ChatToolOutput`.
- Desktop `BotComposer` (`renderer/lib/fleet/composer.ts` + `BotComposer.tsx`):
  - Enable audio/video picking, drop, and paste when both gateway `moreFeatures` and bot `capabilities` include `FLEET_MEDIA_ATTACHMENTS_FEATURE`.
  - Validate limits client-side and render audio/video chips cleanly.

## Testing and verification

- Synthetic minimal valid container fixtures (WAV header, MP3 ID3/frame, M4A `ftypM4A `, OGG `OggS`, FLAC `fLaC`, MP4 `ftypisom`, MOV `ftypqt  `, WebM EBML, MKV EBML, AVI `RIFFAVI `) — zero binary assets or real user media committed.
- Unit tests per subsystem:
  - `media-magic.test.ts` (all formats, container disambiguation for MP4/M4A & WebM audio/video, spoofing rejection).
  - `attachment-artifacts.test.ts` & `attachment-admission.test.ts` (save/read/preview/resend/delete/limits for audio & video, image-reader isolation).
  - `chat-mention-media.test.ts` (`@audio.mp3`, `@demo.mp4`, oversized `@big.mp4` fallback without UTF-8 corruption).
  - `chat-antigravity-media.test.ts` (capability gating from `initialize.promptCapabilities`, audio/video/PDF `session/prompt` blocks, mid-turn ACP steering for tool audio/video, `-32602` error translation, `< 1.5.27` fallback).
  - `chat-codex-media.test.ts` (`inputModalities` audio gating, `UserInput::Audio` delivery, FLAC & video fallback to interpreter/omission, Host MCP `read_media` returning `{ type: 'audio' }`).
  - `read-media-tool.test.ts` & `tool-output-media.test.ts` (permission gating, external dir check, 20 MiB cap, ephemeral cache eviction, MCP audio caching, `adaptToolSetForModel` projection).
  - `media-interpreter.test.ts` (Antigravity audio/video interpretation, Codex audio interpretation, unsuitable-model skip, failure caching, history retirement).
  - `packages/bot-fleet-protocol/test/` + `apps/bot-gateway/test/` + `apps/desktop/test/unit/fleet-*.test.ts` (schema validation, `moreFeatures` legacy 20-cap guard, gateway capability check, instance queue/transcript/download, `BotComposer` validation).
- Final verification: `npm run check` across all workspaces and `npm run verify:pr` (plus `--package` if runtime registry pin changes trigger native runtime verification).
