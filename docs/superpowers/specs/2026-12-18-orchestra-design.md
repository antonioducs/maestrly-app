# Orchestra: the chat as the place to run delegated work — design

## Problem

People start in a chat (usually a standalone one), discuss a problem, and let the chat start conversations in the
workspaces it touches with `start_conversations`. The intelligence already crosses workspaces; the interface does not:

- The conversations a chat started are only grouped inside each workspace (`buildConvTopNodes`), so finding and
  inspecting them, to read what happened or check the code, means searching every workspace.
- When the work is done, closing it means finding and deleting each conversation, one workspace at a time.
- A Standard chat cannot let its manager pick a model per task. The Agent Pool only drives Maestro, and Maestro needs a
  workspace and merges workers into its own branch.

The reference is the prototype in [`design/prototypes/orchestra/`](../../../design/prototypes/orchestra/index.html)
(`HANDOFF.md` maps its parts). It follows the Claude Projects pattern (a coordinating conversation with its threads at
the side) but keeps Maestrly's entry point: the chat, which grows into an orchestra only when it delegates.

## Terms

| Term | Meaning |
| --- | --- |
| Chat | Any conversation, usually standalone. Entry point; nothing to set up before talking. |
| Orchestra | A root conversation plus every conversation it started, directly or through a started conversation, across all workspaces of its host. |
| Member (agent) | One conversation of an orchestra other than its root. |
| Agent Pool routing | A Standard conversation naming an Agent Pool resource per task in `start_conversations`. |

## Scope

In scope:

1. Backend: list an orchestra across workspaces, describe a member, preview and perform closing (archive or delete)
   of a whole orchestra with per-conversation keep choices and data-loss safety.
2. Agent Pool routing in Standard conversations, standalone included, with targets in any workspace.
3. Renderer: an Orchestra drawer tab (agents by state, workspace filter, member detail with task, latest answer and
   changes, open conversation), a header button with the member count, and the close dialog.
4. Renderer: the Chats sidebar splits "In progress" (roots with live members) from "Recent", root rows show a member
   count and a summarized status, "Close group…" in root and dispatch-folder menus, a new empty state for standalone
   chats, and a composer chip to turn Agent Pool routing on or off.

Out of scope (follow-ups): the prototype's Context tab (shared objective, decisions, instructions), inline decision
cards and the orchestra map in the chat, sending messages to a member from the panel, Maestro (swarm) in standalone
chats, mobile app changes, and a global view of every orchestra.

## Shared contracts (already on the branch)

- [`apps/desktop/src/shared/orchestra.ts`](../../../apps/desktop/src/shared/orchestra.ts): `OrchestraMember`,
  `OrchestraGroup`, `OrchestraMemberDetail`, `OrchestraClosePreview`, `OrchestraCloseRequest`,
  `OrchestraCloseResult`, `OrchestraChangedEvent`, `orchestraBucket`, `summarizeOrchestraStatus`.
- [`apps/desktop/src/shared/pool-routing.ts`](../../../apps/desktop/src/shared/pool-routing.ts): `PoolRoutingState`,
  `PoolRoutingResource`, `defaultPoolRouting`.
- `ConvUiPrefs.chat.poolRouting` and `ConvUiPrefs.chat.dispatchAgent` in
  [`apps/desktop/src/shared/conversation.ts`](../../../apps/desktop/src/shared/conversation.ts).
- [`apps/desktop/src/renderer/lib/orchestra-events.ts`](../../../apps/desktop/src/renderer/lib/orchestra-events.ts):
  `openOrchestraClose`, `openOrchestraPanel` window events.

Change these only with the orchestrator's agreement: several tasks build on them.

### IPC and preload

Registered with the same registry as `conversation-ipc.ts` (`reg.handle` for reads, `reg.mhandle` for mutations) so
remote workspaces hosts get them through the existing transport.

| Channel | Payload | Result | Preload (`HostApi`) |
| --- | --- | --- | --- |
| `orchestra:get` | `rootConversationId: string` | `OrchestraGroup` | `orchestraGet` |
| `orchestra:member-detail` | `conversationId: string` | `OrchestraMemberDetail` | `orchestraMemberDetail` |
| `orchestra:close-preview` | `rootConversationId: string` | `OrchestraClosePreview` | `orchestraClosePreview` |
| `orchestra:close` | `OrchestraCloseRequest` | `OrchestraCloseResult` | `orchestraClose` |
| event `orchestra:changed` | `OrchestraChangedEvent` | | `onOrchestraChanged(cb) => unsubscribe` |
| `chat:pool-routing:get` | `conversationId: string` | `PoolRoutingState` | `chatPoolRoutingGet` |
| `chat:pool-routing:set` | `conversationId: string, enabled: boolean` | `PoolRoutingState` | `chatPoolRoutingSet` |

The orchestra slice lives in a new `apps/desktop/src/preload/api-orchestra.ts`, composed into `makeHostApi` and
`localHostApi`. The pool routing calls join `api-chat.ts`.

## Backend: orchestra (task `orchestra-backend`)

- Membership is a forward recursive walk of `conversation_dispatches` from the root (`source_conversation_id` →
  `conversation_id`), skipping `discarded` and `deleted` rows, bounded like `dispatchOriginsFor` (depth 32), joined
  with `conversations` and `workspaces`. Archived members are included and flagged.
- Model fields come from the member's `uiPrefs.chat`; `modelLabel` from the main model catalog, falling back to the
  model id. `agentResourceId`/`Label` come from `uiPrefs.chat.dispatchAgent`, else from the member's
  `maestro_swarm_tasks.resource_id` with the label of the current pool resource.
- `orchestra:member-detail` reuses what `read_conversation` reads (latest final answer) and the dispatch prompt.
- Closing:
  - Deepest members first, the root last. Each conversation follows the same pipeline as `conversation:delete`
    (clear plan, stop the turn, stop processes, dispose views and watchers, delete), extracted into one function both
    use. Archiving stops a running turn first, then archives.
  - Delete never loses work silently: a member whose worktree has uncommitted changes is refused with
    `uncommitted-changes` unless `discardUncommittedChanges` is set; a branch with unpublished commits is kept
    (`preserveBranch`) and reported in `preservedBranches`. Worktrees shared with a kept conversation stay, as today.
  - Kept conversations and anything not in the orchestra are never touched. The root may be kept while members close.
  - Failures of one conversation do not stop the others; each is reported.
- `orchestra:changed` fires with the affected roots when a dispatch row is created or changes phase, and when a member
  or root is archived, unarchived, renamed or deleted (including by `orchestra:close`).

## Backend: Agent Pool routing (task `pool-routing`)

- Effective value: `uiPrefs.chat.poolRouting`, else `defaultPoolRouting(scope)`. Maestro conversations report
  `available: false`; they keep their own pool rules.
- The pool is the conversation's effective Maestro configuration (`getConversationMaestroConfig`, falling back to
  global); only enabled resources count.
- With routing on and at least one enabled resource, Standard turns of every runner get one shared prompt section:
  the pool catalog (reuse `renderMaestroPoolCatalog`) and the rule to set `agent` on each `start_conversations` task
  unless the person named a model, effort or Fast for it. One helper, called by the six runners that inject the
  Maestro section today.
- `start_conversations` outside Maestro accepts `task.agent` only with routing on. It resolves the resource with
  `resolveMaestroDispatchAgent` (modes `agent`, `design`, `plan`, `ask`), applies its settings and mode, prepends its
  instructions as a role section without the Maestro worker footer, and records
  `uiPrefs.chat.dispatchAgent = { id, label }` on the destination. Refusals: `agent` with routing off, an unknown or
  disabled resource, `agent` together with `settings` on the task or `defaults` on the batch. `planFirst` stays
  Maestro-only. Targets, placement, confirmation and grants work as for any Standard dispatch. Maestro workers also
  get `dispatchAgent`.

## Renderer: Orchestra panel and close dialog (task `orchestra-panel`)

- New drawer tab `orchestra`, rendered in the DOM (not a native slot), not detachable, available for every
  conversation on local and remote hosts. Data from `useOrchestraGroup(hostId, rootId)`: fetch, refetch on
  `onOrchestraChanged` for this root, overlay live statuses and pending plans the shell already tracks.
- Agents grouped by `orchestraBucket` ("Waiting for you", "In progress", "Done"), each row with status icon, name,
  workspace, model (and Agent Pool resource). A workspace filter. Archived members hidden behind "Show archived (n)".
- Member detail inside the tab: back, name, status, workspace and branch, model, "Open conversation"
  (`openConversationById`), and two views: Summary (task and latest answer from `orchestraMemberDetail`) and Changes
  (files and diff from `getReview`, reusing the existing diff rendering).
- Footer: "Close group…" opens the close dialog.
- Header button in the conversation title bar: "Orchestra" with the count of non-archived members, shown when the
  count is above zero; toggles the drawer on the `orchestra` tab. `ORCHESTRA_OPEN_EVENT` focuses the root and opens
  the tab.
- Close dialog, mounted once in `DesktopApp` and opened with `ORCHESTRA_CLOSE_EVENT`: the root and every member with a
  checkbox (checked closes it), workspace and warnings from `orchestraClosePreview` (running, uncommitted changes,
  unpublished commits), Archive (default) or Delete permanently, an explicit "Discard uncommitted changes" checkbox
  when deleting such members, and a confirm button that names the action and count. The result is reported in a toast
  (closed, failed, preserved branches). The shell refreshes its lists, and leaves a conversation that was closed.

## Renderer: sidebar, empty state and routing chip (task `chat-shell`)

- Chats tab, local and remote host sections, without a filter query: Pinned (unchanged), "In progress" (unpinned
  standalone chats with at least one non-archived member in the host's workspace lists, from
  `dispatchOrigin.rootConversationId`), then "Recent". A filter query keeps today's flat list. Reordering keeps working
  inside each section.
- Root rows (in any section, and project roots in workspace lists) show the member count and the status from
  `summarizeOrchestraStatus` over the root and its live members.
- "Open orchestra" and "Close group…" in root row menus; "Close group…" in dispatch-folder menus of workspace lists.
- Empty standalone chat: brand mark, "What are we doing today?", one line on what the chat can do, and quick picks
  ("Explore an idea", "Investigate a problem", "Delegate tasks") that prefill the composer with a starter prompt
  (`composer-prefill.ts`) and focus it without sending. Project and Maestro empty states stay as they are.
- Composer chip in Standard conversations (hidden in Maestro and when `available` is false): a popover with "Choose a
  model per task" (Agent Pool) and "Use this chat's model", a check on the active one, and "Edit Agent Pool…" opening
  the Maestro settings.

## Tasks

| Key | Resource | Depends on |
| --- | --- | --- |
| `orchestra-backend` | Critical Solver | — |
| `pool-routing` | General Implementer | — |
| `orchestra-panel` | Frontend Lead | `orchestra-backend` |
| `chat-shell` | Frontend Lead | `pool-routing` |

User copy goes in the translation catalogs, `en` and `pt-BR`, with key parity. `orchestra-panel` owns the `orchestra`
object in the `ui` namespace; `chat-shell` owns new keys under `ui.sidebar` and the `chat` namespace.

## Testing

- Store and service: membership across workspaces and depths, archived and discarded rows, close ordering, keep
  lists, uncommitted refusal, branch preservation, root-only and member-only closes, events.
- Dispatch: routing default per scope, prompt section on and off, `agent` resolution and every refusal, recorded
  `dispatchAgent`, Maestro unchanged.
- Renderer: view components rendered with `renderToStaticMarkup`, drawer tab availability, sidebar partition, i18n
  parity. E2E where the harness can seed dispatched conversations.
