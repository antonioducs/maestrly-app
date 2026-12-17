# Harness profiles

A harness profile is everything Maestrly specializes for one model: prompt text, reasoning policy,
capability claims, runtime preferences, progress mode and hooks. Each profile is a folder with a
`config.json` and the Markdown it references. The build discovers the folders automatically, so you
never edit a runner, the service, the interface, the persistence layer or a manual registry to add a
model that reuses existing strategies.

Code lives in `apps/desktop/src/main/chat/harness/`:

| Module | Responsibility |
| --- | --- |
| `types.ts`, `schema.ts` | Versioned definition and its strict Zod schema |
| `registry.ts` | Parses, validates and freezes the file sources; exact identity lookup |
| `catalog.ts` | Bundler glob over `profiles/*/config.json` and `profiles/*/*.md` |
| `resolver.ts`, `policies.ts` | Selects a profile, merges bindings, intersects capabilities and efforts |
| `prompt-builder.ts`, `host-contracts.ts`, `strategies/` | Prompt layouts, host contracts, reusable algorithms |
| `adapters/` | Translate transport facts into policy (Responses, Codex, Claude, Copilot, generic) |
| `compatibility.ts` | Snapshots and contract hashes for persisted sessions |
| `execution.ts`, `flags.ts` | Per-execution contract and flags captured once at admission |

Shared, serializable types used by the renderer live in `apps/desktop/src/shared/harness.ts`.

## Folder layout

```text
profiles/
  default/            mandatory; complete base policy
    config.json
    style.md
  <model-id>/         folder name = primary model identity
    config.json       mandatory in every folder
    *.md              only the texts the config references
```

The folder name is the model id matched against the canonical id confirmed by the transport, or the
requested id when the transport confirms none. Matching is exact after trimming: no substring, family,
prefix stripping or nearby-version inference. `match.aliases` adds more exact ids and
`match.caseInsensitive` normalizes case, only where the model already relied on it.

Gateways publish the same model under namespaced ids: OpenRouter uses `vendor/model`
(`google/gemini-4-argon`, `anthropic/claude-opus-5`) and the Gemini API's OpenAI-compatible endpoint
lists `models/gemini-4-argon`. A profile whose bindings apply on any transport declares those ids in
`match.aliases`. Profiles pinned to one vendor's transports, such as the OpenAI ones, leave them out.

A model without a folder, a folder without a binding for the current transport or endpoint, and a
profile disabled by its feature flag all use the complete `default` contract for that transport.
This includes capability claims and the session snapshot. The fallback reason distinguishes these
cases in diagnostics. An invalid folder fails validation.

## Behavioral profiles

**Profiles adjust behavior, never capabilities.** For a new behavioral profile, replace only the
style and work text and identify the prompt or behavior for session compatibility. Inherit the
default layout, Ultra guidance, delegation, tools, permissions, memory, progress and context
management. Leave the effort manifest unset so the runtime catalog stays authoritative, including
future tiers. Compare both the effective harness and transport capabilities with the same model
on `default`. A manifest can change the Responses protocol even if its effort list looks identical.

| Profile folder | Bindings and exact aliases | Guidance |
| --- | --- | --- |
| `claude-opus-5-5` | All transports, `anthropic/claude-opus-5.5` | [Opus 5.5](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-5) covers progress, cross-source context and reporting unfinished work. The host controls Ultra delegation. |
| `claude-sonnet-5-5` | All transports, `anthropic/claude-sonnet-5.5` | [Sonnet 5.5](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-5) covers initiative, scope, changing facts and checks that exercise a code change. |
| `claude-fable-5-2` | All transports, `anthropic/claude-fable-5.2` | [Fable 5.2](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-2) covers routine failures, progress and self-contained reports. No per-read reminders. |
| `gpt-6.3-astra` | Official OpenAI Responses, Codex and Cursor. Also `gpt-6.2-astra` and `gpt-6.2-sol` | [GPT-6.3](https://developers.openai.com/api/docs/guides/latest-model) and [GPT-6.2 Astra and Sol](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6.2-astra) share audience and completion guidance. [OpenAI's prompting guidance](https://developers.openai.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra) supports removing redundant procedural rules. |
| `gemini-4-carbon` | All transports, `models/gemini-4-carbon` and `google/gemini-4-carbon` | [Carbon](https://aistudio.google.com/learn/gemini-4-carbon-developer-guide) recommends measurable goals and repeatable checks against a baseline for long tasks. |

Claude keeps the SDK's display choice. Progress updates do not require summarized reasoning.
The catalog can still offer [xhigh and max](https://platform.claude.com/docs/en/build-with-claude/effort).
Codex can still offer [persistent reasoning](https://developers.openai.com/api/docs/models/gpt-6.3-astra).

### Host working agreement

`host-contracts.ts` supplies one **Working agreement** for code work in every main-agent
prompt, including both Responses layouts and Codex developer instructions. It owns clickable
`file_path:line_number` citations, reading before editing, following local conventions, accurate
verification reports, diagnosing failures before retrying or switching tactics, preserving hooks
and safety checks, and using emojis only when the user does. In standalone chats this applies
only to requested file or code work. Ask and Plan keep their restrictions.

`styleAndWork` replaces the entire default style and work section. Write only model-specific
guidance such as tone, progress cadence and how to organize a report. Leave the agreement,
permission policy, memory access and available tool names to the host. Codex standalone chats
use this section. Codex project threads keep the native operating prompt and receive the
agreement in developer instructions. Setting a developer prefix also switches the host layout.

For persistent native threads, `buildHostSessionInstructions` keeps the host contract
stable and `buildHostTurnGuidance` supplies the current mode and tool limits.
Codex sends the latter with the current catalogs and Ultra guidance as keyed
`additionalContext` fragments. The runtime deduplicates unchanged fragments.
The thread hash still covers the session instructions, project instructions,
frozen memory core and native compaction policy. Resume also checks the account,
last message, registered tools and harness snapshot.

App tools may require discovery or a wrapper call. Delegation guidance follows the available
agent catalog. Read-only children receive memory guidance limited to their inherited readers.
Changes to profile text or host instructions can restart a persisted session once when its
contract or prompt hash changes.

Gemini 4 Neon and Hydrogen keep `default` and their [runtime thinking levels](https://aistudio.google.com/docs/thinking),
including `xhigh`. Other GPT-6.x Sol, Terra and Luna ids also keep `default`. A shared effort tier
or a similar name alone does not establish shared prompting guidance.

Earlier profiles remain separate. The catalog also contains `default`, `claude-opus-5`,
`claude-fable-5-1`, `gemini-3.8-flash`, `gemini-4-argon`, `gpt-5.6-sol` and `gpt-6-astra`.
Maestrly owns history and compaction across profiles. Profiles must never request native compaction
first, server-side compaction or experimental context management. Reasoning continuity within one
provider, caching and deferred tool schemas are independent of who manages conversation history.
The original `gpt-6-astra` keeps its prompts and native Ultra. Its official Responses binding also
keeps encrypted reasoning, `reasoning.context` and a 30-minute prompt cache TTL.

## Configuration

```jsonc
{
  "schemaVersion": 1,            // literal; other versions are rejected
  "id": "acme-orbit-2",          // stable identity, unique across the catalog
  "profileVersion": 1,           // positive integer
  "match": { "aliases": [], "caseInsensitive": false },
  "featureFlag": { "key": "chat.acmeOrbit2Profile", "default": true },
  "bindings": [ { "providerKind": "*", "endpoint": "any", "overrides": {} } ],
  "source": { "repository": "…", "commit": "…", "path": "…", "license": "…" }
}
```

Unknown fields are rejected everywhere. Text references are plain `.md` file names inside the same
folder — no paths, `..`, absolute paths or URLs. Inheritance from the default happens at resolution,
never through a path.

### Bindings

`providerKind` is a `ChatProviderKind` or `*`; `endpoint` is `any` (default) or `official-openai`
(only valid with `openai-responses`). Two bindings with the same pair are invalid.

Bindings merge in this order, later wins:

1. default `*/any`, 2. default transport binding, 3. default endpoint binding,
4. profile `*/any`, 5. profile transport binding, 6. profile endpoint binding.

Known objects merge field by field, arrays replace, explicit `false` is kept, omitted fields inherit,
and `null` only disables a reference or option that accepts it. There is no `extends` between models.

### Overrides

| Field | Meaning |
| --- | --- |
| `identity.harnessProfileId` | Versioned identity persisted by the OpenAI transports |
| `identity.behaviorProfileId` | Behavioral identity frozen in isolated internal turns and session handles |
| `identity.compatibilityGroup` | Group used by the compatibility snapshot |
| `identity.promptIdentity` | Prompt template identity, independent from transport |
| `prompts.layout` | `maestrly-base`, `openai-codex-port` or `openai-astra` |
| `prompts.base` | Base instructions for the `openai-*` layouts |
| `prompts.styleAndWork` | Replaceable style and work guidance, separate from the host agreement |
| `prompts.behaviorHeader` | Emit the execution-scoped behavioral header |
| `prompts.subagent`, `prompts.compaction` | Texts appended to subagent and compaction prompts |
| `prompts.ultra` | `{ base, byMode: { agent, ask, plan, design, maestro? } }` (`maestro` falls back to `agent`) |
| `prompts.developerPrefix` | `{ base, asyncTools? }` for transports with separate developer instructions |
| `prompts.environment` | `placement` (`system`, `last-user-message`) and `transient` |
| `reasoning.manifestEfforts` | Efforts the profile allows; `null` keeps the runtime catalog authoritative |
| `reasoning.nonSerializableEfforts` | Tiers never sent to the provider |
| `reasoning.nativeUltra` | Provider has a native maximum tier; skip the synthetic Ultra overlay |
| `capabilities.*` | Boolean model claims (see `HarnessCapabilities`) |
| `runtime.*` | `promptCacheTtl`, `personality`, `codexPromptVersion`. Leave `nativeCompactionFirst` and `experimentalContext` off. |
| `progress` | `default`, `summarized` or `prompt-only` |
| `hooks` | `[{ id: "post-tool-read-guidance", text, maxReminders? }]` |

`off` and `default` are interface resets; they clear the override and are never sent as an effort.

### Capabilities versus transports

A capability is enabled only when the profile claims it, the runtime does not deny it and the
transport adapter implements it. An explicit `false` from the runtime or the adapter always wins. A
configuration can restrict a transport but never enables a protocol that has no implementation — for
example, BYOK Responses streams over HTTP/SSE, so steering and live reasoning stay off there whatever
a profile claims.

The default Codex subscription binding supplies four portable capabilities. The style overrides
for `gpt-6.3-astra`, `gpt-6.2-astra` and `gpt-6.2-sol` inherit them, as do models without a
specific binding such as `gpt-6-luna`. Disabling a profile removes only its overrides. Without
an effort manifest the runtime catalog supplies every effort.

| Default Codex claim | Effect |
| --- | --- |
| `steering` | Allow a follow-up to reach the active turn when the session supports it. |
| `configurationUpdates` | Allow live changes to a listed effort when the server supports updates and the model allows them. Resets apply on the next turn. |
| `asyncTools` | Require `requestUserInputAsync: true` at initialization. Only profiles with an async developer prefix add guidance. |
| `parallelTools` | Report parallel calls unless the model denies them. The host scheduler and permission checks still apply. |
| `responsesTools` (off) | Codex has no harness switch for the BYOK Responses tool format. |
| `persistedReasoning` (off) | The Responses adapter uses this for message phases. Codex resumes its own thread. |
| `encryptedReasoning` (off) | The BYOK ledger handles encrypted items. Codex exposes no equivalent replay control here. |
| `reasoningContext` (off) | Leave the reasoning window to the provider. Codex does not send the BYOK `all_turns` option. |
| `compaction`, `experimentalContext` (off) | Keep history and compaction under Maestrly control. |

Codex uses `model/list` first and fills missing capability fields from the exact model slug in
`models_cache.json`. A false `supports_reasoning_effort_updates` (for example on `gpt-5.6-luna`)
blocks live updates even when the server recognizes the RPC. A false `supports_parallel_tool_calls`
blocks the parallel claim. A true `supports_experimental_context` cannot override Maestrly's
history policy. The original `gpt-6-astra` profile retains the four Responses and reasoning claims
in its harness metadata, its native operating prompt and its effort manifest through Ultra.
These claims do not add BYOK replay or reasoning parameters to Codex.

Codex checks `turn/steer` and `turn/settings/update` on an idle, ephemeral, read-only thread.
If starting with the optional settings overrides fails, it retries once without them within the
same deadline. The plain thread can establish steering support. Settings remain unknown unless
the RPC rejection specifically identifies an unsupported override. A start error never proves
that steering is unavailable. The probe diagnostic records `notProbed` for a missing check and
`indeterminate` for an inconclusive reply. Concurrent turns share the probe. After three attempts
on a connection, unknown results stay unknown and disabled in the absence of explicit session
support. A reconnect can retry them. Only decisive results can be reused for the same runtime
version and executable path. An explicit session denial always wins.

On BYOK Responses, GPT-6 and newer infer `tool_search` support only on the official OpenAI endpoint
(`https://api.openai.com`). Compatible gateways receive ordinary function schemas by default.
The transport determines support. A profile's `responsesTools` claim does not enable search.
Without native search the host loads optional app tools [on demand](architecture.md).
GPT-5.4 and later GPT-5 minors retain their legacy transport behavior, including `tool_search`
and native compaction on gateways. GPT-6 models on default or behavioral profiles keep Maestrly
tools and compaction, with no explicit reasoning context override. A `harness-profile-fallback`
diagnostic records the model, transport and reason when an execution uses the default profile.

Host contracts are composed outside profile text and cannot be removed by configuration: mode
contracts and restrictions (Ask, Plan, Design, Maestro), the actual toolset, permissions, memory
and project guidance, Maestro swarm contract and account identity.

## Flags

`featureFlag` is read once per execution at admission (`flags.ts`), for every profile in the catalog.
A later toggle never changes a running turn, and a frozen isolated execution keeps its recorded
profile regardless of the live flag.

## Versioning and compatibility

Each native binding stores a `HarnessSnapshotV1`: profile id and version, the applied contract, the
compatibility group and a canonical hash of the effective definition (policies, strategies and
referenced texts). Changing a prompt invalidates saved sessions even if `profileVersion` is not bumped;
CRLF/LF and a trailing newline do not. Volatile data (date, environment, user text) is never hashed.

Switching from `default` to one of the behavioral profiles above changes the snapshot. A persisted
native session with the previous snapshot restarts once on its next use. The conversation history
stays in Maestrly. Later turns can resume under the new snapshot.
The code reference updates for Opus 5 and Fable 5.1 and the progress wording updates for
Gemini 3.8 Flash and 4 Argon also restart sessions with older snapshots once.

Removing provider-owned context management changes the definition hash for `gpt-6-astra` on
Codex and official Responses. An existing session with the old snapshot restarts once on its next
use, preserving Maestrly history. The Codex default snapshot shared by Sol and Luna stays unchanged.

Rows written before snapshots existed have a `NULL` snapshot and keep their previous transport
checks. Any non-NULL snapshot that is corrupt or different blocks resume, and a frozen execution
whose contract cannot be reproduced fails explicitly instead of switching profile.

## Adding a model

When the model only needs existing strategies, create the folder and nothing else. For a behavioral
change, follow the profiles above. The synthetic example below also demonstrates how a separately
supported transport policy can declare capabilities, efforts and hooks. This example is
validated by `apps/desktop/test/unit/chat-harness-extension.test.ts`.

`profiles/acme-orbit-2/config.json`:

<!-- example:config -->
```json
{
  "schemaVersion": 1,
  "id": "acme-orbit-2",
  "profileVersion": 1,
  "featureFlag": { "key": "chat.acmeOrbit2Profile", "default": true },
  "bindings": [
    {
      "providerKind": "*",
      "overrides": {
        "identity": { "behaviorProfileId": "acme-orbit-2-v1" },
        "prompts": { "styleAndWork": "prompt.md", "behaviorHeader": true },
        "hooks": [{ "id": "post-tool-read-guidance", "text": "read-batching.md", "maxReminders": 12 }]
      }
    },
    {
      "providerKind": "codex-subscription",
      "overrides": {
        "identity": { "harnessProfileId": "acme-orbit-2-v1", "compatibilityGroup": "acme-orbit-2-v1" },
        "reasoning": { "manifestEfforts": ["low", "medium", "high"], "nonSerializableEfforts": ["minimal"] },
        "capabilities": { "steering": true, "parallelTools": true }
      }
    }
  ]
}
```

`profiles/acme-orbit-2/prompt.md`:

<!-- example:prompt -->
```markdown
# Style
Lead with the result in the user's language. Keep progress notes short.

# Working on the project
Orbit works in small, verified steps. Read before editing and report checks faithfully.
```

`profiles/acme-orbit-2/read-batching.md`:

<!-- example:hook -->
```markdown
Group further independent reads in parallel before continuing.
```

Add a TypeScript strategy only when the model needs a new algorithm or protocol: a new prompt layout,
hook or environment placement goes in `strategies/`, gets its id in `types.ts` and schema, and gets its
own tests. Profiles then reference it by id.

## Tool-call robustness

Models send malformed tool calls: numbers as strings, arguments encoded twice, snake_case keys learned
from other agents, JSON cut off or with raw newlines, invented tool names, and the same call over and
over. `apps/desktop/src/main/chat/tool-robustness/` handles them the same way for every profile.

| Layer | Applied in | Runtimes |
|---|---|---|
| Lenient input | `adaptToolSetForModel` | All: BYOK, subagents, Claude, Codex, Copilot, Antigravity, Cursor |
| Loop guard | `adaptToolSetForModel`, as the outermost wrapper | All where Maestrly executes the tool |
| JSON and name repair | `repairToolCall` of `streamText` | BYOK and its subagents |
| History, call ids, schema dialects | model middleware in `provider.ts` | BYOK Anthropic and OpenAI-compatible |
| Repetitive output | runner and subagent runner | BYOK and its subagents |

OpenAI Responses keeps its ledger and its strict schemas, so the model middleware does not wrap it.

### Arguments

The tool's own validator runs first: a call it accepts runs with the same value, and the published
JSON Schema does not change, so tool signatures and OpenAI strict tools stay identical. Only a rejected
call is coerced against the JSON Schema and validated again:

- strings to numbers, integers and booleans, and JSON strings to arrays and objects;
- a whole argument object sent as a string, once or twice encoded;
- `"null"` where null is accepted, and `null` or `""` dropped from an optional property;
- a scalar wrapped where an array is expected, and numbers or booleans to strings;
- enum values that match without case;
- snake_case and camelCase keys renamed onto declared ones (`old_string` to `oldString`).

If the call still fails, the model receives the issues as `path: problem` lines.

Malformed JSON is repaired only when `JSON.parse` fails: markdown fences, an empty text, Python
literals, trailing commas, raw newlines and control characters inside strings, extra closers, and
missing closers after a complete value. Arguments cut off inside a string or after `:` or `,` are
never completed: the model is told the call did not run and to split large content. Several
concatenated objects are refused with a request for one call per tool.

An unknown tool name is mapped only by deterministic rules with a single match: stray quotes and
brackets; `functions.`, `default_api.`, `mcp__maestrly__` and `maestrly_` prefixes; namespaces and
`:N` suffixes; case and separators; and known aliases (`Read`, `Bash`, `read_file`,
`run_terminal_cmd`…) when the target exists. A near miss is only suggested ("Did you mean
`read`?"), never executed.

### History and schemas

The middleware sees every request, including the AI SDK's own tool steps. A valid history passes as
the same array, so prompt caching is unaffected. Otherwise:

- a call without result gets a synthetic error result saying its outcome is unknown;
- results without a call are dropped;
- repeated or empty ids are renamed together with their results;
- Anthropic ids are limited to `[A-Za-z0-9_-]`;
- invalid names and inputs that are not objects are fixed.

The BYOK runners also repair the messages before `streamText`, which refuses a call without result.
On OpenAI-compatible servers, a streamed call id the prompt already holds (servers that answer
`call_0` on every step) is replaced, keeping Mistral's nine-character shape.

Only the copy of a schema sent to the provider takes a dialect; validation uses the original. The host
takes precedence over the model id, and Anthropic and OpenAI Responses take none.

| Dialect | Selected by | Changes |
|---|---|---|
| `gemini` | `generativelanguage.googleapis.com` or `*aiplatform.googleapis.com`, or a `gemini` model id | Inlines `$ref` (recursion becomes `{}`); `const` to `enum`; tuples to `prefixItems`; `required` limited to declared properties; unions of literals to `enum`; draft-04 exclusive bounds; object root |
| `moonshot` | `api.moonshot.*`, or a `kimi` or `moonshot` model id | Inlines `$ref`; types untyped enums; tuples to an `items` union |
| `xai` | `api.x.ai` or the Grok subscription | Drops `minContains` and `maxContains` |
| `llamacpp` | A local or private host (llama.cpp, Ollama, LM Studio) | Drops `pattern` and `maxLength` of 2000 or more |

Add a transform only with evidence of a provider rejecting the schema.

### Loops and repetition

The loop guard keeps one state per run: a turn, or a subagent, which guards the tools it receives
again, so a parent and its children count apart. A call is its tool plus canonical arguments; no
progress means the same result, text and error flag, again.

For `browser_evaluate` and `browser_press_key`, an action can return the same value while scrolling
or navigating. After a successful call, the guard also compares a private hash of the tab URL,
document scroll coordinates and dimensions, and scrolled nested containers with the previous
observation for that call. A change resets the repeat count. If either observation is unavailable,
the guard compares results alone. The read is bounded in DOM traversal and has a 250 ms deadline.
Neither the observation nor its hash is added to the tool output or diagnostics.

Interactive browser and desktop actions (`browser_evaluate`, `browser_scroll`, `browser_press_key`,
`browser_click`, `computer_scroll`, `computer_key`, `computer_click`, and their siblings) do not
encode the resulting UI state in their text response, so successful repeats skip the 3rd-call note
and 5th-call refusal and only stop after 30 identical calls with no observed progress. Repeated
identical failures on these tools still warn, refuse, and stop on the standard failure schedule.

| Situation | Note on the result | Refused | Stop |
|---|---|---|---|
| Identical call, identical result | 3rd | 5th | Retrying a refused call, or 3 refusals in the turn |
| Identical failure | 2nd | 3rd | 4th |
| Interactive UI actions (`browser_evaluate`, `browser_scroll`, `browser_press_key`, `computer_scroll`…) | — | — | 30 identical results without progress (failures still 2nd / 3rd / 4th) |
| Pollers (`wait_conversation`, `terminal_read`, `browser_wait_for`…) | — | — | 30 identical results |
| Steps with only invalid calls (BYOK) | Error to the model | — | 3 steps in a row |

A successful call to a tool that is not read-only clears the counts of every other call.
Cancellations and permission decisions are not counted.

In the AI SDK loops, a stop ends the turn at the step boundary with a coded error and no continuation;
a subagent fails with the reason, which the parent reads in the `task` result. Claude, Codex, Copilot,
Antigravity and Cursor run their own loop, so there the stop is soft: every later tool call of the
turn is refused with the instruction to stop and report.

Repetitive output is checked once the turn's text or reasoning passes 16,000 characters, then every
4,000: 60-character windows repeated at least five times over half of the text, a dominant line, or
one passage repeated five times in a row. Text whose lines are mostly distinct (tables, code, lists)
skips the first two checks. The BYOK runners abort the request and end with a coded error.

Diagnostics record `tool-call-repaired`, `tool-history-sanitized`, `tool-loop-guard` and
`repetitive-output-stopped` without arguments or output.

Tools still run only after their step finishes. Starting them while the model streams would save
little and would bypass what keeps cut streams, retries and permissions consistent.

## Verifying

- `npm run test:unit --workspace @maestrly/desktop -- test/unit/chat-harness-` runs the harness suites.
- `npm run test:unit --workspace @maestrly/desktop -- test/unit/chat-tool-robustness-` runs the tool-call
  robustness suites.
- `npm run build:desktop` validates the catalog before bundling; an invalid profile names the folder,
  file and field. Profile texts are inlined into the main bundle, so the packaged app never reads `src/`.
- In `npm run dev`, profile files are watched by the main build: adding or editing one rebuilds the main
  process. Changes apply to new executions only; there is no hot reload inside a running turn, and no
  loading of profiles from outside the repository.
