# Artifacts Organization (Nested Folders & Colored Tags) — Design Spec

## Goal

Add two complementary ways to organize artifacts (both pages and whiteboards) on the bot server, visible to the owner
in the desktop Artifacts center and fully accessible to agents (desktop chats, remote workspaces hosts, and enabled
bots):

1. **Nested folders**: hierarchical folders (`parent_id` tree, up to 10 levels deep) where each artifact lives in at
   most one folder (or at the root/unfiled).
2. **Colored tags**: many-to-many tags with a fixed 8-color palette, quick on-the-fly creation with autocomplete,
   global management (rename, recolor, delete), and multi-tag filtering.

Folders and tags are stored alongside artifacts in the bot server's SQLite database (`packages/artifact-host`), so
every paired desktop, remote workspaces host, and bot shares the same live organization.

## Decisions

| Topic | Decision |
| --- | --- |
| Storage location | Bot server (`packages/artifact-host`, SQLite schema v6). Keeps organization consistent across paired desktops, bots, and remote workspaces without desktop-side sync. |
| Folder hierarchy | Arbitrary nesting up to `MAX_FOLDER_DEPTH = 10` levels. Sibling folder names are unique case-insensitively within the same parent. `/` is disallowed in folder names so slash-separated paths (`Clients/Acme`) are unambiguous. |
| Folder deletion semantics | Deleting a folder removes the folder and any nested subfolders, and safely moves every artifact inside the deleted subtree up to the deleted folder's parent (or root/unfiled if top-level). Deleting a folder **never** deletes artifacts. |
| Tag model | Managed catalog with a fixed 8-color palette (`slate`, `blue`, `emerald`, `amber`, `rose`, `violet`, `cyan`, `orange`), case-insensitive unique names, global rename/recolor/delete, plus on-the-fly auto-creation when applied by name (deterministic chromatic color when unspecified). |
| Artifact immutability | Changing an artifact's folder or tags does **not** create a new version and does **not** alter `artifacts.updated_at`. |
| Scope of artifact kinds | Applies uniformly to both `page` and `whiteboard` artifacts. |
| Agent autonomy | Agents (desktop chats, workspaces environments, and bots with `publishArtifacts: true`) have full visibility and full control over folders and tags (list, create, rename, move, delete folders; create, update, delete tags; move/tag artifacts), governed by the conversation's permission mode. Artifact deletion and sharing remain owner-only. |
| Tool surface & schema portability | Enhance `artifact_list`, `artifact_get`, `artifact_create`, and `whiteboard_create`; add 3 focused mutating tools (`artifact_organize`, `artifact_folder_manage`, `artifact_tag_manage`) using flat `z.object` schemas with `.describe()` on every field (never `z.discriminatedUnion`) so all runtimes including Gemini/Antigravity see complete schemas. `artifact_list` stays read-only (`readOnly: true, parallelSafe: true`). |
| Desktop UI layout | Drive-style single-column navigation in `ArtifactsCenter`: clickable breadcrumbs at top, compact subfolder cards above artifact cards, root showing top-level folders + unfiled artifacts; searching or filtering by tags switches to recursive results within the current folder (or globally from root) with folder path chips on cards. Includes drag-and-drop, tag filter/manager popover, detail sheet controls, and batch move/tag actions. |
| Multi-server behavior | Folders and tags belong to their respective paired server. Cross-server moves are rejected; root browsing merges servers with server badges when `severalServers` is true; tag filters match by normalized tag name across servers. |
| Backward compatibility | Advertise `FLEET_ARTIFACTS_ORGANIZATION_FEATURE = 'artifacts-organization'` in `/v1/meta`'s `moreFeatures` only (preserving `FLEET_META_FEATURES_LEGACY_MAX = 20`). Reuse existing `artifact.changed` SSE events (carrying the 22-char folder/tag/artifact ID) so `fleetGatewayEventSchema` stays unchanged. Older gateways degrade cleanly to the flat view. |
| Security boundary | Folders and tags are owner/agent metadata only—never exposed on public viewer HTTP routes (`/a/`, `/c/`) and never writable by external visitors. |

## Architecture

### 1. Core Storage & Admin (`packages/artifact-host`)

#### Limits (`src/limits.ts`)

- `MAX_FOLDER_NAME_CHARS = 80`
- `MAX_FOLDER_DEPTH = 10` (root-level folder = depth 1)
- `MAX_FOLDERS = 500`
- `MAX_TAG_NAME_CHARS = 40`
- `MAX_TAGS = 200`
- `MAX_TAGS_PER_ARTIFACT = 20`
- `MAX_ORGANIZE_BATCH = 1000` (matches `MAX_ARTIFACT_BATCH_DELETE`)

#### Palette & Validation (`src/organization.ts`)

- `ARTIFACT_TAG_COLORS = ['slate', 'blue', 'emerald', 'amber', 'rose', 'violet', 'cyan', 'orange'] as const`
- `type TagColor = (typeof ARTIFACT_TAG_COLORS)[number]`
- **Folder name normalization**: trim whitespace; reject empty, `> MAX_FOLDER_NAME_CHARS`, control characters
  (`[\x00-\x1f\x7f]`), or `/`.
- **Tag name normalization**: trim and collapse internal whitespace runs to single spaces; reject empty,
  `> MAX_TAG_NAME_CHARS`, or control characters.
- **Auto-color assignment**: when a tag is created implicitly by name without an explicit color, deterministically hash
  its lowercase name onto the 7 chromatic colors (`blue`, `emerald`, `amber`, `rose`, `violet`, `cyan`, `orange`).

#### SQLite Schema (`src/store/db.ts`, `SCHEMA_VERSION = 6`)

```sql
CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS folders_parent ON folders (parent_id);
CREATE UNIQUE INDEX IF NOT EXISTS folders_sibling_name ON folders (COALESCE(parent_id, ''), LOWER(name));

CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT 'slate'
    CHECK (color IN ('slate', 'blue', 'emerald', 'amber', 'rose', 'violet', 'cyan', 'orange')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS tags_name_ci ON tags (LOWER(name));

CREATE TABLE IF NOT EXISTS artifact_tags (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, tag_id)
);
CREATE INDEX IF NOT EXISTS artifact_tags_tag ON artifact_tags (tag_id);
```

And on `artifacts`:
```sql
ALTER TABLE artifacts ADD COLUMN folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS artifacts_folder ON artifacts (folder_id, updated_at);
```

Migration `6` adds the three tables/indexes and conditionally adds `artifacts.folder_id` (checked via `hasColumn`).

#### Store Layer (`src/store/organization-store.ts` & `src/store/artifact-store.ts`)

- New `OrganizationStore` encapsulating all folder and tag SQLite queries and invariants:
  - `listFolders()`: computes `path` (`Clients/Acme`), `depth`, `directArtifactCount`, `totalArtifactCount` (recursive
    subtree sum), and `directSubfolderCount` in one pass from `folders` + grouped counts from `artifacts`.
  - `createFolder({ id, name, parentId, now })`: enforces `MAX_FOLDERS`, verifies `parentId` exists (`not_found`),
    enforces `parentDepth + 1 <= MAX_FOLDER_DEPTH` (`limit_exceeded`), checks sibling uniqueness (`already_exists`).
  - `renameFolder(id, name, now)`: verifies existence (`not_found`), checks sibling uniqueness (`already_exists`),
    returns updated `FolderRecord`.
  - `moveFolder(id, parentId, now)`: verifies existence, rejects self-move or moving into a descendant (`invalid_input`),
    enforces `targetDepth + subtreeHeight(id) <= MAX_FOLDER_DEPTH` (`limit_exceeded`), checks sibling uniqueness at the
    destination (`already_exists`).
  - `deleteFolder(id)`: single transaction:
    1. Looks up `folder.parent_id`. Returns `{ deleted: false, movedArtifacts: 0, deletedFolders: 0 }` if absent.
    2. Computes all descendant folder IDs including `id` via recursive CTE.
    3. Executes `UPDATE artifacts SET folder_id = ? WHERE folder_id IN (...)` (without changing `updated_at`), recording
       `movedArtifacts`.
    4. Executes `DELETE FROM folders WHERE id = ?` (cascades nested subfolders via `ON DELETE CASCADE`).
    5. Returns `{ deleted: true, movedArtifacts, deletedFolders }`.
  - `listTags()`: returns all tags with `artifactCount` sorted case-insensitively by `name`.
  - `createTag({ id, name, color, now })`: enforces `MAX_TAGS`, checks case-insensitive uniqueness (`already_exists`).
  - `updateTag(id, { name?, color? }, now)`: updates name/color, enforces case-insensitive uniqueness (`already_exists`).
  - `deleteTag(id)`: deletes tag (cascades `artifact_tags`), returns `boolean`.
  - `setArtifactFolder(ids, folderId)`: single transaction validating `folderId` exists (if non-null), updating existing
    artifacts' `folder_id` (without touching `updated_at`), returning `{ updated, missing }`.
  - `setArtifactTags(ids, change, now)`: single transaction supporting `by: 'id' | 'name'`:
    - `change` has either `set: string[]` OR `add?: string[]` / `remove?: string[]`.
    - When `by === 'name'`, `set`/`add` resolve existing tags case-insensitively and auto-create missing tags (respecting
      `MAX_TAGS` with deterministic auto-color); `remove` ignores unknown names.
    - When `by === 'id'`, all IDs in `set`/`add` must exist (`not_found`).
    - Enforces `MAX_TAGS_PER_ARTIFACT` per target artifact (`limit_exceeded`).
    - Never touches `artifacts.updated_at`.
    - Returns `{ updated, missing, tags }` (where `tags` lists any tags created or involved).
- Updates to `ArtifactStore`:
  - `ArtifactRecord` gains `folderId: string | null` and `tagIds: string[]`.
  - `list(filter?)` supports optional `folderId?: string | null` (`null` = unfiled only), `includeSubfolders?: boolean`
    (expands `folderId` via recursive CTE), and `tagIds?: string[]` (AND semantics: requires every listed tag ID).
  - `list()` and `get()` batch-load `artifact_tags` joined with `tags` ordered by `LOWER(tags.name)` to populate
    `tagIds` without N+1 queries.
  - `create` and `createBoard` accept optional `folderId?: string | null` and `tags?: string[]` (tag names) and apply
    them inside the creation transaction before emitting `onChange`.

#### Admin & RPC (`src/organization-admin.ts`, `src/admin.ts`, `src/rpc.ts`)

New `OrganizationAdmin` interface mixed into `ArtifactAdmin`:

```ts
export interface OrganizationAdmin {
  listFolders(): Promise<FolderRecord[]>
  createFolder(input: CreateFolderInput): Promise<FolderRecord>
  renameFolder(id: string, name: string): Promise<FolderRecord>
  moveFolder(id: string, parentId: string | null): Promise<FolderRecord>
  deleteFolder(id: string): Promise<DeleteFolderResult>
  listTags(): Promise<TagRecord[]>
  createTag(input: CreateTagInput): Promise<TagRecord>
  updateTag(id: string, patch: UpdateTagInput): Promise<TagRecord>
  deleteTag(id: string): Promise<boolean>
  setArtifactFolder(ids: string[], folderId: string | null): Promise<OrganizeArtifactsResult>
  setArtifactTags(ids: string[], change: SetArtifactTagsInput): Promise<SetArtifactTagsResult>
}
```

- All 11 method names are `<= 17` characters and take `<= 2` arguments (within `fleetArtifactCallSchema`'s 40-char /
  3-arg limits).
- Every mutating method emits `deps.onChange(id)` (using the 22-char folder ID, tag ID, or first updated artifact ID)
  so all connected desktops refresh in real time via existing `artifact.changed` SSE events.
- `ADMIN_METHODS` in `src/rpc.ts` appends the 11 methods.

### 2. Protocol & Gateway (`packages/bot-fleet-protocol`, `apps/bot-gateway`)

- **`packages/bot-fleet-protocol/src/constants.ts`**:
  - Export `FLEET_ARTIFACTS_ORGANIZATION_FEATURE = 'artifacts-organization'`.
- **`apps/bot-gateway/src/routes/public.ts`**:
  - Include `FLEET_ARTIFACTS_ORGANIZATION_FEATURE` in `/v1/meta`'s `moreFeatures` when `ctx.artifacts` is configured.
- **`apps/bot-gateway/src/artifact-routes.ts`**:
  - `DEVICE_ADMIN_METHODS` inherits all 11 methods automatically from `ADMIN_METHODS`.
  - Add all 11 organization methods to `AGENT_ADMIN_METHODS` (allowing enabled bots and remote workspaces environments
    full control over folders and tags).
  - Update `agentArgs`:
    - Pass all 11 organization methods through directly (host Zod schemas validate all arguments; no artifact deletion or
      sharing methods are admitted).
    - Forward `folderId`, `includeSubfolders`, and `tagIds` in `list` filters.
    - Keep `folderId` and `tags` on `create` / `createBoard` (already forwarded via `...input`).

### 3. Desktop Service, Shared Types & IPC (`apps/desktop`)

#### Shared Types (`src/shared/artifacts.ts`)

- Export `ARTIFACT_TAG_COLORS`, `ArtifactTagColor`, `ArtifactFolderView`, `ArtifactTagView`, `ArtifactTagSummary`
  (`{ id, name, color }`), `ArtifactDeleteFolderResult`, and shared length/depth/batch constants.
- Extend `ArtifactListItem` with:
  - `folderId: string | null`
  - `tags: ArtifactTagSummary[]`
- Extend `ArtifactServerStatus` (`state: 'ready'`) with `canOrganize?: boolean`.

#### Sources & Service (`src/main/artifacts/`)

- `ServerArtifacts` checks `this.has(FLEET_ARTIFACTS_ORGANIZATION_FEATURE)` and exposes `canOrganize` on both
  `ArtifactServerStatus` and `ArtifactSource` (`supportsOrganization(): boolean`).
- `ArtifactsService`:
  - `list()` and `detail()` enrich each artifact with `folderId` and resolved `tags` by fetching `listTags()` once per
    ready server that supports organization (falling back to `folderId: null, tags: []` on older servers).
  - `listOrganization()` returns `{ folders: ArtifactFolderView[], tags: ArtifactTagView[] }` aggregated across ready
    servers that support organization.
  - Folder/tag CRUD methods (`createFolder`, `renameFolder`, `moveFolder`, `deleteFolder`, `createTag`, `updateTag`,
    `deleteTag`) locate the owning server (by explicit `serverId`, folder/tag lookup, or `publishingId()` default) and
    emit `emitChanged()` after mutation.
  - `setArtifactsFolder(ids, folderId)` and `setArtifactsTags(ids, change)` group `ids` by host server; moving an
    artifact into a `folderId` verifies every artifact is hosted on the same server as `folderId` (throwing
    `invalid_input` on cross-server mismatch).
  - **Agent path resolution (`resolveFolderPath` / `ensureFolderPath`)**:
    - Splits slash-separated paths (`"Clients/Acme/Q4"`), trimming leading/trailing slashes and rejecting empty segments
      (`"Clients//Acme"`).
    - `resolveFolderPath(admin, path)` resolves existing segments case-insensitively (returns `null` if any segment is
      missing).
    - `ensureFolderPath(admin, path)` walks existing segments case-insensitively and creates missing segments in order
      (handling concurrent creation races by re-fetching on `already_exists`).
- **Preload & IPC (`src/preload/api-artifacts.ts`, `src/main/artifacts/ipc.ts`)**:
  - Add IPC handlers and typed `window.api.artifacts.*` methods:
    - `organization()` -> `{ folders, tags }`
    - `createFolder(input)` / `renameFolder(id, name)` / `moveFolder(id, parentId)` / `deleteFolder(id)`
    - `createTag(input)` / `updateTag(id, patch)` / `deleteTag(id)`
    - `setFolder(ids, folderId)` / `setTags(ids, change)`

### 4. Agent MCP Tools (`apps/desktop/src/main/mcp/tools/`)

Registered in `app-tools-registry.ts` under the `'artifacts'` tool group for desktop chats, remote workspaces hosts,
and bots with `publishArtifacts: true`.

#### Enhanced Existing Tools

- **`artifact_list`** (`readOnly: true, parallelSafe: true, allowedInPlanAsk: true`):
  - Optional flat params: `scope` (`'all' | 'project' | 'conversation'`), `folderId`, `folderPath`, `unfiled`
    (`boolean`), `recursive` (`boolean`, default `true` when filtering by folder), `tags` (`string[]`, AND match by
    case-insensitive tag name).
  - Returns `{ folders, tags, artifacts }` when the server supports organization (omitting `folders`/`tags` on older
    servers). Each artifact entry adds `folderId`, `folderPath`, and `tags` (tag names).
  - If `folderPath` does not match an existing folder, returns `artifacts: []` alongside the real `folders` and `tags`
    catalog so the agent can immediately see existing names.
- **`artifact_get`** (`readOnly: true, parallelSafe: true, allowedInPlanAsk: true`):
  - Adds `folder: { id, name, path } | null` and `tags: [{ id, name, color }]` to the metadata payload.
- **`artifact_create`** & **`whiteboard_create`** (`readOnly: false, parallelSafe: false, allowedInPlanAsk: true`):
  - Add optional `folderId`, `folderPath` (auto-creates missing path segments), and `tags` (`string[]`, reuses or
    auto-creates tags). Rejects passing both `folderId` and `folderPath`.
  - Return payload includes `folder` (`{ id, path } | null`) and `tags` (`string[]`) on `artifact`.

#### New Mutating Tools (`src/main/mcp/tools/artifact-organization.ts`)

All three use flat `z.object` input schemas with explicit `.describe()` on every field, and are added to
`APP_TOOL_POLICY` as `policy(true, false, false)` (`allowedInPlanAsk: true, readOnly: false, parallelSafe: false`).

1. **`artifact_organize`**:
   - Params: `id?: string`, `ids?: string[]`, `folderId?: string | null`, `folderPath?: string | null`,
     `setTags?: string[]`, `addTags?: string[]`, `removeTags?: string[]`.
   - Moves one or more artifacts to a folder (creating missing `folderPath` segments automatically; `null` or `""` moves
     to root/unfiled) and/or sets, adds, or removes tags by name.
   - Rejects conflicting pairs (`folderId` + `folderPath`, `setTags` + `addTags`/`removeTags`) or empty operations.
2. **`artifact_folder_manage`**:
   - Params: `action` (`'create' | 'rename' | 'move' | 'delete'`), `id?: string`, `name?: string`, `path?: string`,
     `parentId?: string | null`, `parentPath?: string | null`.
   - `create`: accepts either `path` (creates nested segments as needed) or `name` + optional `parentId`/`parentPath`.
   - `rename`: requires `id` (or `path` to resolve target) and `name`.
   - `move`: requires `id` (or `path`) and `parentId` / `parentPath` (`null` or `""` moves to root).
   - `delete`: requires `id` (or `path`); deletes folder + nested subfolders while moving all contained artifacts safely
     to the deleted folder's parent (or root). Returns `{ ok: true, deleted, movedArtifacts, deletedFolders }`.
3. **`artifact_tag_manage`**:
   - Params: `action` (`'create' | 'update' | 'delete'`), `id?: string`, `name?: string`, `newName?: string`,
     `color?: TagColor`.
   - `create`: requires `name`, optional `color`.
   - `update`: identifies tag by `id` or `name`; updates `newName` and/or `color`.
   - `delete`: identifies tag by `id` or `name`; removes tag globally from all artifacts.

### 5. Desktop UI — Drive-Style Artifacts Center (`apps/desktop/src/renderer/components/artifacts/`)

#### Pure View Logic (`artifacts-organization-view.ts` & `artifacts-view.ts`)

Keep all state derivation pure and unit-tested outside React:

- `folderBreadcrumb(folders, currentFolderId)`: ordered ancestor trail from root to `currentFolderId`.
- `isBrowsingMode({ query, selectedTags, project, newsOnly })`: `true` when no filter/search is active.
- `visibleFolders(folders, currentFolderId, locale)`: direct children of `currentFolderId`, sorted by `locale`.
- `visibleArtifacts(...)`:
  - In **browsing mode**: artifacts where `item.folderId === currentFolderId`.
  - In **filter/search mode**: artifacts inside `currentFolderId` or any of its descendant folders (all folders when at
    root) matching `project`, `newsOnly`, `query` (title, description, or tag name), and every tag in `selectedTags`
    (case-insensitive AND match).
- `canDropFolder(folders, draggedFolderId, targetFolderId)`: prevents dropping onto self, current parent, descendant,
  another server, or exceeding `MAX_FOLDER_DEPTH`.
- `canDropArtifacts(artifacts, folders, artifactIds, targetFolderId)`: ensures valid same-server move and at least one
  artifact actually changes folder.
- `showToolbar(...)`: returns `true` when existing threshold is met OR when `folders.length > 0`, `tags.length > 0`,
  `selectedTags.length > 0`, or `currentFolderId !== null`.

#### Components

1. **`use-artifacts.ts`**: loads `window.api.artifacts.organization()` alongside `list()` on initial load and on every
   `artifacts:changed` event, returning `{ items, folders, tags, canOrganize, ... }`.
2. **`FolderBreadcrumbs.tsx`**: Drive-style breadcrumb bar (`Todos / Clients / Acme`) with drop-target support on every
   ancestor segment and `+ New folder` button on the right.
3. **`FolderGridCard.tsx`**: compact Drive-style folder card above the artifact grid with folder icon, name,
   subfolder/artifact counts, optional server badge, drag-and-drop (draggable + drop target), and `...` menu (Open, New
   subfolder, Rename, Move to…, Delete).
4. **`TagPill.tsx`**: consistent 8-color dark-mode pill component shared across cards, filter chips, popovers, and the
   detail sheet.
5. **`TagFilterPopover.tsx`**: toolbar trigger (`Tags` / `Tags (N)`) opening a popover to toggle multi-tag filters,
   search tags, create new colored tags inline, and edit (rename/recolor) or delete existing tags with usage confirmation.
6. **`FolderFormDialog.tsx`**: create or rename folder dialog with inline error reporting (including `/` and duplicate
   sibling checks).
7. **`MoveToFolderDialog.tsx`**: searchable tree-indented folder picker supporting `Root (no folder)`, inline
   `+ New folder`, and automatic disabling of invalid targets (descendants, different server). Reused for single
   artifact, batch artifacts, and folder moves.
8. **`ArtifactTagsPopover.tsx`**: tag assignment popover/dialog with search, multi-select checkboxes (including
   indeterminate state for batch editing), and inline creation of a new tag with color swatches.
9. **`ArtifactGridCard.tsx`**: adds `draggable`, renders up to 3 clickable `TagPill`s (`+N` overflow), shows a clickable
   folder-path badge during recursive search/filter, and adds `Move to folder…` and `Edit tags…` to the card menu.
10. **`ArtifactDetailSheet.tsx`**: adds an **Organization** section displaying editable Folder (click to move, `×` to
    unfile) and editable colored Tags (`×` to remove, `+` to add/create).
11. **`ArtifactsCenter.tsx`**: integrates breadcrumbs, `FolderGridCard` row, `TagFilterPopover`, active filter chips
    strip, drag-and-drop handlers, empty-folder state, batch `Move` and `Tags` actions in the selection floating bar,
    and clean fallback when `canOrganize` is false (older bot server).
12. **i18n**: add complete English (`apps/desktop/src/shared/i18n/en/{ui,mcp}.ts`) and Brazilian Portuguese
    (`apps/desktop/src/shared/i18n/pt-BR/{ui,mcp}.ts`) strings for all UI labels, dialogs, notices, tool descriptions,
    and error messages.

## Error Handling & Edge Cases

- **Older bot server (pre-`artifacts-organization`)**: desktop detects absence of `artifacts-organization` in
  `moreFeatures`, hides folder/tag UI cleanly, omits `folderId`/`tags` keys from `create`/`createBoard`/`list` RPC
  payloads when unused, and fails fast with `server_unsupported` before uploading blobs if an agent explicitly passes
  folder/tag options or invokes organization tools against an older gateway.
- **Multi-server routing**: on desktop setups with multiple paired servers, `artifact_folder_manage` (`create` at root)
  and `artifact_tag_manage` (`create`) target the conversation's `publishTarget` server; operations by `id` route to
  the server owning that folder/tag; operations by `path`/`name` check `publishTarget` first and reject ambiguous
  cross-server moves. In `TagFilterPopover`, tag filters match by normalized lowercase name across servers while
  rename/recolor/delete act on the specific server's tag (displaying a server badge when `severalServers` is true).
- **Deleted current folder while viewing**: if another desktop or agent deletes the folder currently open in
  `ArtifactsCenter`, automatically step up to the nearest surviving ancestor (or root) and show a brief info notice.
- **Deleted filtered tag while active**: prune deleted tag names from `selectedTags` automatically on refresh.
- **Invalid folder/tag names or limits**: host returns structured `ArtifactHostError` (`invalid_input`,
  `already_exists`, `not_found`, `limit_exceeded`), surfaced cleanly in UI dialogs/notices and MCP tool errors.
- **Concurrent path creation**: `ensureFolderPath` handles `already_exists` races by re-listing folders and continuing
  with the existing segment.
- **Batch partial failures**: `setArtifactFolder` / `setArtifactTags` report `{ updated, missing }` so UI/agents handle
  artifacts deleted concurrently without aborting the entire batch.
- **Legacy local-to-server migration**: `ArtifactExport` / `importArtifact` remain backwards-compatible; imported
  artifacts start at root (`folder_id = NULL`) with no tags.

## Testing & Verification

1. **`packages/artifact-host`**: unit tests for schema migration v5 → v6, folder CRUD, nesting/depth/cycle limits,
   case-insensitive sibling uniqueness, subtree deletion moving all artifacts to parent without data loss, tag CRUD and
   palette validation, `setArtifactFolder`, `setArtifactTags` (by ID and by name), atomic `create`/`createBoard` with
   folder & tags, `list` filters (`folderId`, `includeSubfolders`, `tagIds`), `updated_at` stability, and RPC transport.
2. **`packages/bot-fleet-protocol`**: unit tests for `FLEET_ARTIFACTS_ORGANIZATION_FEATURE` and `moreFeatures` limits.
3. **`apps/bot-gateway`**: route tests for paired device, enabled bot, disabled bot (`bot_off`), and remote workspaces
   host across all 11 organization methods, SSE `artifact.changed` emission, and preservation of agent restrictions
   (still unable to delete artifacts or change sharing).
4. **`apps/desktop` unit tests**:
   - `ArtifactsService` (multi-server aggregation, cross-server move rejection, `ensureFolderPath`, legacy server
     degradation).
   - MCP tools (`artifact_list`, `artifact_get`, `artifact_create`, `whiteboard_create`, `artifact_organize`,
     `artifact_folder_manage`, `artifact_tag_manage`, `tool-policy.ts`, bot registration).
   - Pure UI logic (`artifacts-organization-view.ts`, `artifacts-view.ts`) covering Drive browsing vs recursive filter
     mode, breadcrumbs, multi-tag AND filtering, folder counts, and drag-and-drop validation.
5. **`apps/desktop` E2E tests**: end-to-end flows creating nested folders, creating/recoloring/filtering tags, moving
   artifacts individually and in batch, editing organization in the detail sheet, and deleting a non-empty folder while
   confirming its artifacts move to the parent intact.
6. **Documentation**: update `docs/artifacts.md` to document folders, tags, filtering, and agent organization tools.
