# Maestro worker plan review & interactive tool boundaries — design

## Goal

Fix the split-brain behavior where Maestro worker conversations invoke human-directed interactive tools (`review_plan`, `ask_question`) and instead turn Plan mode into a first-class, orchestrator-governed workflow inside Maestro swarms:

1. **No human-targeted interactive prompts during Maestro worker turns:**
   - `ask_question` (including Codex native `request_user_input`) is disabled during Maestro worker turns in all modes.
   - `review_plan` is disabled during Maestro worker turns in `agent`, `design`, and `ask` modes so implementers execute closed contracts directly without stopping for human plan approval.
2. **Intentional worker planning via Agent Pool `mode: 'plan'` and per-task `planFirst: true`:**
   - The Agent Pool supports `mode: 'plan'` alongside `agent`, `design`, and `ask`.
   - In Maestro, `start_conversations` accepts `planFirst?: boolean` on a task so an `agent` or `design` resource can start in read-only `plan` mode first.
3. **Orchestrator-governed plan decisions (`decide_worker_plan`):**
   - When a Maestro worker in `plan` mode calls `review_plan`, the plan is staged as Maestro-managed (no human sound/notification/inbox/sidebar pending-plan icon) and delivered in full to the Maestro orchestrator via `reportBack`.
   - The orchestrator decides via a dedicated `decide_worker_plan` tool:
     - `approve` — commits the plan (with optional edits), switches the worker to its target implementation mode (`design` for a `design` resource with `planFirst: true`; `agent` for `agent` with `planFirst: true` or a `mode: 'plan'` resource), and starts the implementation turn in the same conversation/worktree with `reportBack: true`.
     - `revise` — records structured feedback, keeps the worker in `plan` mode, and starts a revision turn with `reportBack: true` so the next `review_plan` carries a v1→v2 diff.
     - `cancel` — discards the pending plan and marks the swarm task `cancelled`.
4. **Read-only human observability without conflict:**
   - Opening the worker conversation's Plan tab displays the staged plan (and revision diffs) in read-only mode with a "Waiting for Maestro decision" banner and no human decision buttons.
   - If the person manually types a message in the worker conversation (a human turn), that turn runs with normal conversation behavior.

## Decisions

| Topic | Decision |
| --- | --- |
| Scope of restriction | Turn-scoped, not permanent conversation lockout: governed by `MaestroWorkerTurnOrigin`, recorded at turn admission for turns started by a Maestro orchestrator (`dispatchSeed`, Maestro `peerMessage`, orchestrator plan `approve`/`revise`, and host continuations such as `plan-guard`, `model-fallback`, `stop-hook`). A human-typed turn in the same worker conversation is unaffected. |
| `ask_question` in Maestro workers | Removed in all 6 chat runners during Maestro worker turns. In Codex, both `'features.default_mode_request_user_input': false` and an explicit refusal in `item/tool/requestUserInput` / `requestUserInputAsync` prevent Plan-mode native prompts from hanging on human input. |
| `review_plan` in Maestro workers | Disabled during Maestro worker turns when `mode !== 'plan'`. Enabled only when `mode === 'plan'`, staging the plan with `managedByMaestro: { orchestratorConversationId }` and returning Maestro-specific model confirmation text. |
| Who enters `plan` mode | Two opt-in mechanisms: (1) an Agent Pool resource configured with `mode: 'plan'`, or (2) a Maestro `start_conversations` task with `planFirst: true` targeting an `agent` or `design` resource (`planFirst: true` with an `ask` resource is refused). |
| What `approve` does | Always promotes and implements in the same worker conversation/worktree: `design` resource with `planFirst: true` → `'design'`; `agent` resource with `planFirst: true` or `mode: 'plan'` resource → `'agent'`. `implementMode` is persisted on `maestro_swarm_tasks` so restarts preserve it. |
| Orchestrator decision interface | New Maestro parent-only tool `decide_worker_plan` (`conversationId`, `action: 'approve' \| 'revise' \| 'cancel'`, optional `feedback`, optional `editedPlan`). `send_to_conversation` refuses targeting a worker that currently has a pending Maestro plan and directs the orchestrator to `decide_worker_plan`. |
| Swarm phases | Add host-owned phases `planning`, `plan_review`, and `cancelled` alongside `implementing`, `delivered`, `merged`, and `failed`. Orchestrator-owned phases via `swarm_update` remain `queued`, `reviewing`, `changes`, and `blocked`. |
| Plan tab & human alerts | Maestro-managed plans do not fire `onPlanReceived` (no sound/desktop notification), do not enter `pendingPlanIds` (no sidebar clipboard icon, no inbox alert, no auto-opening drawer), are hidden from actionable mobile plan sheets, and reject human `plan:decide` IPC with `'plan-managed-by-maestro'`. In the worker's Plan tab they render in Read / Diff modes with a read-only Maestro banner. |
| Restart recovery | `chat_plans` already persists staged plans with `status = 'proposed'`. Both `decide_worker_plan` and startup hydration reconstruct a missing in-memory pending Maestro plan from `chat_plans` for tasks in `plan_review`. |

## Architecture

```mermaid
flowchart LR
  O[Maestro Orchestrator] -->|start_conversations<br/>agent=planner OR planFirst=true| W[Worker in Plan mode<br/>own worktree]
  W -->|review_plan| PB[plan-broker<br/>managedByMaestro]
  PB -->|read-only PlanPanel<br/>no human alerts| UI[Worker Plan Tab]
  PB -->|submittedPlan in InternalTurnOutcome| CLS[conversation-link-service<br/>reportBack queue]
  CLS -->|phase: plan_review + full plan markdown| O
  O -->|decide_worker_plan: revise| W
  O -->|decide_worker_plan: cancel| X[phase: cancelled<br/>plan discarded]
  O -->|decide_worker_plan: approve<br/>plan -> agent/design + reportBack| W2[Worker implementing]
  W2 -->|reportBack result<br/>phase: delivered| O
```

### 1. Maestro Worker Turn Provenance (`maestro-worker-turn.ts`)

Create a small leaf module `apps/desktop/src/main/chat/maestro-worker-turn.ts` (parallel to `conversation-link-authorization.ts`, zero heavy imports to prevent cycles):

```ts
export interface MaestroWorkerTurnOrigin {
  token: object
  conversationId: string
  orchestratorConversationId: string
  signal: AbortSignal
}
```

- `recordMaestroWorkerTurn(origin)` / `clearMaestroWorkerTurn(conversationId, token)` / `currentMaestroWorkerTurn(conversationId)`.
- Recorded at turn admission in `service.ts` when `!isHumanTurnAdmission(opts)` and any of:
  - `opts.maestroWorker` is passed explicitly (from `decide_worker_plan` turns or host continuations via `keptAdmission`),
  - `opts.dispatchSeed` has a `sourceConversationId` whose conversation has `experience === 'maestro'`,
  - `opts.peerMessage` has a `fromConversationId` whose conversation has `experience === 'maestro'`.
- Cleared in `finally` alongside `clearLinkedTurnOrigin`.
- Propagated inside `keptAdmission` in `service.ts` so `plan-guard`, `model-fallback`, and `stop-hook` continuations keep worker restrictions and Maestro plan ownership intact.

### 2. Worker Tool Surface & Prompt Alignment

- **Tool filtering helper (`tools/index.ts`):**
  - `builtinToolNamesForMode(mode, opts?: { maestroWorker?: boolean })`:
    - When `opts?.maestroWorker` is true:
      - Always delete `'ask_question'`.
      - When `mode !== 'plan'`, delete `'review_plan'`.
  - All five built-in runners (`runner.ts`, `claude-agent-sdk/runner.ts`, `antigravity-subscription/runner.ts`, `cursor-subscription/runner.ts`, `github-copilot/runner.ts`) and `service.ts` tool-name inspection pass `{ maestroWorker: Boolean(currentMaestroWorkerTurn(conversationId)) }`.
- **Codex runner (`codex-subscription/runner.ts`):**
  - Read `const isMaestroWorker = Boolean(currentMaestroWorkerTurn(args.conversationId))`.
  - In thread config: set `'features.default_mode_request_user_input': false` when `autonomousPolicy(args.conversationId) || isMaestroWorker`.
  - In `item/tool/requestUserInput` / `item/tool/requestUserInputAsync`: if `currentMaestroWorkerTurn(route.conversationId)` is active, reject immediately with a clear error directing the model to report the question or blocker to the Maestro orchestrator in its final answer instead of asking the user interactively (never emit an `ask_question` card or wait on `questionBroker`).
  - Dynamic `review_plan` tool registration: push only when `!isBotMode() && args.mode !== 'ask' && (!isMaestroWorker || args.mode === 'plan')`.
  - System/mode hints: when `isMaestroWorker`, omit `request_user_input` guidance and tailor Plan-mode instructions to mention submission to the Maestro orchestrator.
- **Session prompts (`antigravity-subscription/session.ts`, `cursor-subscription/session.ts`):**
  - Gate the `ask_question` and `review_plan` hint lines against `maestroWorker` so models are not told about tools that are absent.
- **`review_plan` tool (`tools/review-plan.ts`) & `stagePlan`:**
  - All 6 runners call a shared helper `stageChatPlan({ conversationId, cwd, plan, title })` which checks `currentMaestroWorkerTurn(conversationId)` and passes `managedByMaestro: { orchestratorConversationId }` explicitly into `stagePlan(...)` when active. This keeps `plan-broker.ts` purely parameterized for unit tests while guaranteeing zero drift across runners.
  - `reviewPlanTool.execute` returns `{ staged: boolean; target?: 'maestro' | 'user' }`, so `toModelText` tells a Maestro worker: *"Plan submitted to the Maestro orchestrator for review. This turn is over — do not continue. The orchestrator will approve, request revisions, or cancel it."*
- **Worker footer (`maestro-swarm-dispatch.ts`):**
  - `composeMaestroWorkerPrompt({ instructions, task, mode })`:
    - When `mode === 'plan'`, appends `MAESTRO_PLAN_WORKER_FOOTER`: read-only planning contract, investigate the repo, call `review_plan` with Markdown plan and short title, never wait for human interactive prompts, report blockers in final text if indispensable information is missing.
    - Otherwise appends `MAESTRO_WORKER_FOOTER`, adding an explicit line that `ask_question` and `review_plan` are unavailable and major uncertainties/blockers must be reported to the orchestrator in the final answer.
- **Plan guard (`plan-guard.ts` & `service.ts`):**
  - Add `MAESTRO_PLAN_GUARD_PROMPT` (instructs the worker to call `review_plan` to deliver its plan to the Maestro orchestrator, or report the concrete blocker in text — never mentions "Plan tab" or `ask_question`).
  - When `planGuardContinuation` runs in `service.ts`, forward the continuation's full `InternalTurnOutcome` (via `onOutcome` instead of reconstructing a bare `{ status: 'success', assistantMessageId: null }`) so `submittedPlan` and `summaryText` from the guard continuation reach `relayDispatchResult` / `relayWorkerPlanTurnResult`.

### 3. Agent Pool `mode: 'plan'` & `start_conversations` `planFirst`

- **Pool mode:**
  - Extend `MaestroResourceMode` from `'agent' | 'design' | 'ask'` to `'agent' | 'design' | 'plan' | 'ask'` across:
    - `apps/desktop/src/shared/maestro.ts`
    - `apps/desktop/src/shared/maestro-config-validation.ts`
    - `apps/desktop/src/main/chat/tools/conversation-dispatch.ts` (`MAESTRO_DISPATCH_MODES`)
    - `apps/desktop/src/main/chat/maestro-configurator.ts`
    - `apps/desktop/src/renderer/components/chat/MaestroControl.tsx` (`<SelectOption value="plan">`)
    - `apps/desktop/src/shared/i18n/{en,pt-BR}/chat.ts` (`maestro.mode.plan`)
- **Dispatch `planFirst`:**
  - Add optional `planFirst: z.boolean().optional()` to `conversationDispatchTaskSchema` (`shared/conversation-dispatch.ts`), documented as Maestro-only.
  - Outside Maestro mode: refuse `planFirst !== undefined` with `'planFirst is only accepted in Maestro conversations'`.
  - Inside Maestro mode (`tools/conversation-dispatch.ts`):
    - If `resolved.mode === 'ask'` and `task.planFirst === true`: fail that task (`'planFirst cannot be used with read-only ask resources'`).
    - Compute:
      - `effectiveMode: ChatMode = resolved.mode === 'plan' || task.planFirst ? 'plan' : resolved.mode`
      - `implementMode: 'agent' | 'design' | null = effectiveMode === 'plan' ? (resolved.mode === 'design' ? 'design' : 'agent') : null`
    - Pass `mode: effectiveMode` in `settings` and `mode: effectiveMode` to `composeMaestroWorkerPrompt`.
    - Pass `implementMode` to `maestroSwarm.ensureSwarmTasks` so it persists on `maestro_swarm_tasks`.

### 4. Swarm State Machine & Persistence

- **Schema (`db.ts`, `store/maestro-swarm.ts`, `shared/maestro-swarm.ts`):**
  - Add nullable column `implement_mode TEXT` to `maestro_swarm_tasks` (idempotent `ALTER TABLE` migration in `db.ts` for existing databases).
  - Extend `MaestroSwarmPhase`:
    ```ts
    export type MaestroSwarmPhase =
      | 'queued'
      | 'planning'
      | 'plan_review'
      | 'implementing'
      | 'delivered'
      | 'reviewing'
      | 'changes'
      | 'merged'
      | 'blocked'
      | 'failed'
      | 'cancelled'
    ```
  - `MAESTRO_SWARM_HOST_PHASES = ['planning', 'plan_review', 'implementing', 'delivered', 'merged', 'failed', 'cancelled']`.
- **Transitions (`maestro-swarm.ts`):**
  - `onSwarmDispatchStarted`: sets phase to `'planning'` when the worker's initial mode is `'plan'`, otherwise `'implementing'`.
  - `onSwarmWorkerTurnStarted`: sets phase to `'planning'` when the worker's current mode is `'plan'`, otherwise `'implementing'` (restartable from `'changes' | 'delivered' | 'reviewing' | 'blocked'`).
  - `onSwarmWorkerResult`:
    - If `input.planSubmitted === true` and `input.status === 'success'`: sets phase to `'plan_review'`.
    - Else if `input.status === 'success'`: sets phase to `'delivered'`.
    - Else: sets phase to `'failed'`.
  - `onSwarmPlanDecision`:
    - `'approve'` → phase `'implementing'`, clears `changesReason`.
    - `'revise'` → phase `'planning'`, increments `reviewRound`, clears `changesReason`.
    - `'cancel'` → phase `'cancelled'`, clears `changesReason`, records optional `note`.
  - `reconcileSwarmMerges`: excludes `'queued'`, `'planning'`, `'plan_review'`, `'implementing'`, `'merged'`, and `'cancelled'`.
  - `stopSwarm`: stops running workers in BOTH `'implementing'` and `'planning'` phases (moving them to `'blocked'`, note `'stopped'`). Tasks already in `'plan_review'` have no running turn and stay intact so the orchestrator can still decide on them when resumed.
  - `declareSwarmTasks`: treats `'cancelled'` as terminal alongside `'merged'` (only `note` updates are permitted on a `cancelled` task, preventing stale mutations; to retry the work, the orchestrator dispatches a new task key).

### 5. Plan Delivery (`reportBack`) & Orchestrator Tool (`decide_worker_plan`)

- **`InternalTurnOutcome` (`shared/chat.ts`) & `service.ts`:**
  - Add optional `submittedPlan?: { version: number; title?: string; content: string }` to the `'success'` branch of `InternalTurnOutcome`.
  - When a turn finishes with `planSubmitted === true` and `status === 'success'`, `service.ts` reads the staged plan from `getPendingPlan(conversationId)` and attaches `submittedPlan` to `run.settleOutcome(...)`.
- **`conversation-link-service.ts`:**
  - In `resultBody(outcome, conversationId)`: when `outcome.status === 'success' && outcome.submittedPlan`:
    - Formats a structured header:
      ```text
      [Plan submitted for Maestro review — v{version}{title ? `: ${title}` : ''}]
      Decide on this plan with `decide_worker_plan` (`approve`, `revise`, or `cancel`) for this worker conversation. Do not use `send_to_conversation` until decided.

      {plan markdown}
      ```
    - Cuts at `CONVERSATION_RESULT_MAX_BODY` with the existing truncation notice if exceeded.
  - Passes `planSubmitted: Boolean(outcome.status === 'success' && outcome.submittedPlan)` into `deps.onResult(...)` so `onSwarmWorkerResult` transitions to `'plan_review'`.
  - Add `relayWorkerPlanTurnResult({ decisionId, orchestratorId, workerConversationId, outcome })` to `ConversationLinkService` (using `originKey: 'plan-decision:' + decisionId`, `dedupeKey: 'result'`, `kind: 'result'`) so turns triggered by `decide_worker_plan` (`approve` or `revise`) feed back into the exact same Maestro return queue and batching pipeline.
  - In `send(...)` (`conversation-link-service.ts`): when `caller` is a Maestro orchestrator and the target worker currently has a pending Maestro-managed plan (`hasPendingMaestroPlan(targetId, caller.conversationId)`), fail with code `'delivery-failed'` and an actionable message instructing the orchestrator to call `decide_worker_plan` instead.
- **New tool `decide_worker_plan` (`apps/desktop/src/main/chat/tools/maestro-plan.ts`):**
  - Registered in `MAESTRO_SWARM_TOOL_NAMES` (`tool-policy.ts`) and `ALL_TOOLS` (`tools/index.ts`); added to `interactiveTool` in `autonomous.ts`.
  - Input schema (`.strict()`):
    - `conversationId: string` — worker conversation id from the swarm state table or plan delivery.
    - `action: 'approve' | 'revise' | 'cancel'`
    - `feedback?: string` — required and non-empty for `'revise'`; optional additional implementation guidance for `'approve'`; optional reason note for `'cancel'`.
    - `editedPlan?: string` — optional revised Markdown accepted only for `'approve'` (replaces the worker's submitted plan text when non-empty).
  - Execution flow:
    1. Verify caller conversation has `experience === 'maestro'` and the worker conversation belongs to a task in this orchestrator's swarm (`findMaestroSwarmTaskByConversation(workerId, orchestratorId)`).
    2. Look up the pending Maestro-managed plan in `plan-broker` (`getPending(workerId)`). If absent in memory (e.g., after app restart) and the task is in `'plan_review'`, hydrate from `chat_plans` (`latestProposedPlan(workerId)`) into `plan-broker` with `managedByMaestro: { orchestratorConversationId }` so versioning and commits remain unified.
    3. Verify `pending.managedByMaestro?.orchestratorConversationId === orchestratorId` (never steal a human-owned plan if the user took over the worker conversation!).
    4. Execute the action:
       - **`approve`**:
         - `decidePlan(workerId, { action: 'approve', editedPlan }, { deferCommit: true })`.
         - Resolve `targetMode = task.implementMode === 'design' ? 'design' : 'agent'`.
         - Commit plan decision (`commitPlanDecision(workerId, 'approve')`).
         - Switch mode (`setChatMode(workerId, targetMode)` and emit `chat:mode:${workerId}`).
         - Update swarm phase via `onSwarmPlanDecision(orchestratorId, workerId, 'approve')`.
         - Start the implementation turn in `workerId` via a new `startMaestroWorkerPlanImplementationTurn(...)` in `service.ts` (records approved plan, sends `planBroker.implementApprovedPlan` + optional orchestrator `feedback` note, sets `maestroWorker` origin, sets `reportBack: true`, wires `onOutcome` to `relayWorkerPlanTurnResult`). If starting the turn fails (e.g. worker busy → wait for slot once; hard failure → mark `failed` and return error), report faithfully in the tool result.
       - **`revise`**:
         - Validate non-empty `feedback`.
         - `decidePlan(workerId, { action: 'revise', feedback })` (commits `'revise'`, retains `lastPlan` for v1→v2 diff).
         - Keep worker in `'plan'` mode.
         - Update swarm phase via `onSwarmPlanDecision(orchestratorId, workerId, 'revise')`.
         - Start the revision turn via `startMaestroWorkerPlanRevisionTurn(...)` in `service.ts` (sends formatted revision feedback, sets `maestroWorker` origin, sets `reportBack: true`, wires `onOutcome` to `relayWorkerPlanTurnResult`, handles `releasePlanRevision` on failure).
       - **`cancel`**:
         - `decidePlan(workerId, { action: 'discard' })` (commits `'discard'`, emits `plan:cleared`).
         - Update swarm phase via `onSwarmPlanDecision(orchestratorId, workerId, 'cancel', feedback)`.
         - No new worker turn is started.
  - Update `MAESTRO_SWARM_CONTRACT` in `maestro-prompt.ts` to document `planFirst: true`, `mode: 'plan'` resources, `plan_review` handling, and `decide_worker_plan`.

### 6. Plan Broker, IPC, Notifications, Mobile & Renderer UI

- **`plan-broker.ts` & `preload/api-plan.ts`:**
  - Add `managedByMaestro?: { orchestratorConversationId: string }` to `PlanSubmitInput`, `PlanReceived`, and `preload/api-plan.ts`'s `PlanReceived`.
  - When `input.managedByMaestro` is present in `registerPlan`:
    - Emit `plan:received` (with `managedByMaestro`) so an open worker `PlanPanel` updates in real time.
    - Do **not** invoke `onPlanReceived?.(input.agentId)` (suppresses sound and desktop notification).
  - Add `rehydrateMaestroPendingPlan(input: PlanSubmitInput & { version: number; previousPlan: string | null })` for restart recovery (stages without recording a duplicate `chat_plans` row and without firing `onPlanReceived`).
- **`plan-ipc.ts`:**
  - In `plan:decide`: if `getPendingPlan(agentId)?.managedByMaestro`, return `{ ok: false, error: 'plan-managed-by-maestro' }`.
- **`notifications/host-conversations.ts`:**
  - On remote `plan:received`: if `value.managedByMaestro`, skip notification and sound.
- **`remote-host/server/mobile-api.ts`:**
  - In `mobilePlan`: if `plan?.managedByMaestro`, return `null` so mobile does not expose conflicting human decision buttons.
- **`renderer/lib/use-plans.ts`:**
  - On `plan:received`: always store `plans[p.agentId] = p`, but only call `openDrawerTab` / `setDrawerOpenByConv` when `!p.managedByMaestro`.
  - Compute `pendingPlanIds` from `Object.values(plans).filter((p) => !p.managedByMaestro).map((p) => p.agentId)` so:
    - Sidebar (`conv-rows.tsx`) does not replace the worker's status icon with the human-action clipboard icon (the `SwarmPhaseBadge` shows `plan review` / `plano` instead).
    - Inbox (`inbox-sources.ts`) does not raise a human-actionable pending-plan item.
    - `DesktopApp.tsx` header button does not flash human action state.
    - `Drawer.tsx` still shows the dot on the Plan tab when viewing the worker conversation because it reads `plans[convId]`.
- **`renderer/components/PlanPanel.tsx`:**
  - When `plan.managedByMaestro` is set:
    - Force `mode` away from `'edit'` (only `'read'` and `'diff'` when `hasPrev`).
    - Hide Edit button, Review Check button, inline line-comment triggers (`ctx={undefined}`), feedback textarea, and the entire Approve / Maestro / New Conversation / Request Revision / Discard footer.
    - Render a read-only banner explaining that Maestro is reviewing this plan (`plan.managedByMaestroBanner`).
- **`SwarmPhaseBadge.tsx` & `MaestroActivityPill.tsx`:**
  - Add styling and i18n (`en` + `pt-BR`) for `planning` (sky/blue, active), `plan_review` (violet, awaiting orchestrator), and `cancelled` (muted).
  - `hasActiveWorker` checks `task.phase === 'implementing' || task.phase === 'planning'` (so the pill pulses and shows Stop Swarm while workers plan too).
  - Exclude `cancelled` tasks from the `merged/total` denominator when computing completion progress (while still listing them in the Agents tab with their `cancelled` badge).
- **`MaestroControl.tsx`:**
  - Add `<SelectOption value="plan">{t('maestro.mode.plan')}</SelectOption>` to the resource mode selector.

## Error Handling

- **Worker fails or cancels in `plan` mode without calling `review_plan`:** `onSwarmWorkerResult` transitions the task to `failed` (or `delivered` if it succeeded with a text blocker after the 1-shot plan guard). The orchestrator receives the text and decides whether to message the worker via `send_to_conversation` (which returns the task to `planning`), re-dispatch, or mark `blocked`.
- **Stale or duplicate `decide_worker_plan` call:** If no pending Maestro plan exists (already decided or human took over), returns `{ ok: false, error: '...' }` without mutating worker mode or swarm state.
- **App restart while a task is in `plan_review`:** `chat_plans` holds the latest `'proposed'` plan and `maestro_swarm_tasks.implement_mode` holds the target mode. Startup reconciliation (and `decide_worker_plan` on-demand fallback) rehydrates the pending Maestro plan into `plan-broker` silently (no human sound/notification), so both the read-only Plan tab and `decide_worker_plan` continue seamlessly.
- **Human takeover:** If the person types a message directly in a worker conversation, `isHumanTurnAdmission` is true, so `currentMaestroWorkerTurn` is `null`. That turn behaves as a normal user conversation (`ask_question` and human `review_plan` work normally); if a new human plan is submitted, it supersedes any stale Maestro plan and becomes human-owned.
- **Worker busy when `decide_worker_plan` starts a turn:** Wait for the conversation slot once (matching `runApprovedPlan`), then start the turn; if it still fails, roll back or report the failure cleanly in the tool result and mark the task `failed`.

## Testing

- **Unit tests:**
  - `maestro-worker-turn.ts`: turn-scoped recording, clearing, abort expiry, isolation from human turns.
  - Tool filtering: `builtinToolNamesForMode` removes `ask_question` in all modes and removes `review_plan` in `agent`/`design`/`ask` when `maestroWorker: true`, while keeping `review_plan` in `plan` mode.
  - Codex runner contract: `features.default_mode_request_user_input: false`, `item/tool/requestUserInput` rejected immediately during Maestro worker turns, dynamic `review_plan` omitted unless `mode === 'plan'`.
  - Pool validation & dispatch: `mode: 'plan'` accepted in config v2 validation and `resolveMaestroDispatchAgent`; `planFirst: true` sets initial mode `'plan'` and `implementMode` (`'agent'` or `'design'`), refuses `ask` resources, and is rejected outside Maestro.
  - Plan broker & IPC: `managedByMaestro` suppresses `onPlanReceived`, blocks `plan:decide` IPC with `'plan-managed-by-maestro'`, supports revision diffs and `rehydrateMaestroPendingPlan`.
  - Swarm transitions & `decide_worker_plan`: `planning` → `plan_review` → `revise` → `planning` → `plan_review` (v2) → `approve` → `implementing` (mode switched to `'agent'` or `'design'`, `reportBack: true`) → `delivered` → `merged`; `cancel` → `cancelled` + plan cleared; `send_to_conversation` refused while plan pending; `stopSwarm` stops both `planning` and `implementing`; restart recovery from `chat_plans`; `plan-guard` continuation preserves `submittedPlan`.
  - Renderer contract tests: `usePlans` excludes `managedByMaestro` from `pendingPlanIds` and skips auto-open; `PlanPanel` renders read-only banner and hides edit/decision controls; `SwarmPhaseBadge` and `MaestroActivityPill` handle `planning`, `plan_review`, `cancelled`; `MaestroControl` includes `plan` mode option; `HostConversationAlerts` and `MobileApi` ignore Maestro-managed plans.
- **E2E (`apps/desktop/test/e2e/maestro-swarm.spec.ts`):**
  - Extend scripted Maestro swarm E2E to cover a `planFirst: true` (or `mode: 'plan'`) worker submitting a plan via `review_plan`, asserting no human pending-plan icon appears in the sidebar, orchestrator calling `decide_worker_plan(revise)` → v2 → `decide_worker_plan(approve)` → worker implementing in `agent` mode and merging.
