# Harness A/B evaluation

Manual Linux arm64 experiment. Run from this checkout, with a single operator and
one runner at a time. No CI job, production profile, API key or external project
is required. Only `--live` should consume subscription quota.

## Offline check

Use the repository Node version (tested with Node 24), npm, Git, Python 3,
util-linux with user, PID and network namespaces, Landlock ABI 3+, iproute2,
GNU timeout, Xvfb, xauth and the desktop's Electron libraries. The runner needs
unprivileged user namespaces and an executable checkout. Do not disable the
isolation if a check fails. From the repository root run

```sh
npm ci
npm run build
cd scripts/harness-eval
node --test check.mjs
node run.mjs --dry-run
node run.mjs --dry-run --suite full
```

Pass the JSONL path printed on the first line to `node summary.mjs PATH`.
Rebuild after changing checkouts. The recorded SHA identifies HEAD, so use a
clean checkout. The scripts reject CI execution and require an explicit run mode.

The dry run uses the actual desktop build, temporary E2E userData, a local
OpenAI-compatible streaming server and fake CLI processes. The fakes make
reference edits directly. The switch checks that the second request still
contains the first request's delimiter. The CLI fakes assert the permission flags. Both
the CLI fakes and the Electron main process probe actual write access for each
step. The fake plan ends with a courtesy question to exercise continuation.
Expect 37 passes and 44 turns for smoke or 55 passes and 62 turns for full. It cannot
establish provider behavior, authentication, real token costs or model parity.

## Prepare subscriptions once

Run `./setup.sh` from this directory on a fresh machine before live use. It
installs the Codex 0.177.3 npm vendor tree and the Antigravity 1.5.29 binary
(checked against the desktop registry digest). Skip it if this runtime already
exists. Claude uses the native binary installed by the repository's locked
Claude Agent SDK dependency (2.1.330 in this checkout). The desktop installs
the latest compatible Codex and Antigravity releases rather than these pins, so
run `node sync-runtime.mjs` after the desktop logins (below). Each live result
row records the runtime versions in `runtimes`.

The kit uses `~/.config/maestrly-harness-eval/` with separate homes for
`maestrly`, `codex`, `claude` and `antigravity`, a read-only runtime during
evaluation and private `results/`. The app uses `AGENTS_INSTANCE=harness-eval`
with the persistent profile `maestrly/.config/maestrly-app-dev-harness-eval`.
Never copy personal settings, browser profiles, tokens or runtime caches.
Use only synthetic work here. Treat the entire directory as sensitive,
including browser state, local credentials, conversation data and JSONL.
Linux Electron uses the basic password store. Protect access to the VM.

### Owner sign-in

Run each command separately in an interactive terminal. Use the same subscription
on both sides of each comparison. The login helper waits for the CLI to exit
or the app to report authentication (up to 15 minutes). Login uses normal
provider browser access and runtime downloads, outside the run sandbox. Never
send codes or authorization URLs to the agent or save terminal transcripts.

| Command                                          | Owner action                                                                                                                                                                                                                                 |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node login.mjs cli codex`                       | `codex login --device-auth` prints a URL and device code. Use your own browser and authorize ChatGPT. The CLI uses `codex/.codex` as CODEX_HOME.                                                                                             |
| `node login.mjs cli claude`                      | `claude auth login --claudeai` selects the Claude subscription. Use the browser link and paste a code in the terminal when offered. Keep a VM browser available for a localhost callback. CLAUDE_CONFIG_DIR is `claude/.claude`.             |
| `node login.mjs cli antigravity`                 | `antigravity login --no-browser` prints a URL. Authorize Google in your own browser and paste the authorization code in the terminal.                                                                                                        |
| `DISPLAY=:0 node login.mjs maestrly codex`       | Open the printed link in your own browser and sign in to ChatGPT. The browser ends on a `http://localhost:1455/…` page that fails to load: copy that whole address and paste it in the terminal.                                             |
| `DISPLAY=:0 node login.mjs maestrly claude`      | Same as Codex with the Claude link (`http://localhost:<port>/callback…`). If Claude shows a code instead, paste the code.                                                                                                                     |
| `DISPLAY=:0 node login.mjs maestrly antigravity` | Open the printed Google link, authorize, and paste the code Google shows (or the whole `antigravity.google/oauth-callback` address).                                                                                                          |
| `node sync-runtime.mjs`                          | After the three desktop logins: copies the Codex and Antigravity runtimes the app installed into the CLI arm and links the Codex one where the unpackaged desktop runs it, so all arms run the versions a packaged app would. `run.mjs --live` refuses to start while they differ. |

The desktop helper drives the isolated window on any X display (it may be
invisible, such as a headless Xvfb): it clicks the default account card, captures
the browser launch instead of opening a browser on the VM, prints the sign-in
link, and replays the pasted loopback address on the VM, where the runtime
waits for it, or submits the pasted code through the app. Pasted input is
hidden. Success is printed only after the app confirms the account with a
refreshed status. Append `--scratch` to a desktop login to sign in a fresh,
throwaway profile under `scratch/` instead of the evaluation account, to check
the product's sign-in itself; delete it afterwards. Use dedicated eval accounts
without extra MCP servers, extensions, cloud integrations or fallback models.

These flags were checked with CLI help and the desktop cards were inspected
offline. Account entitlements and live redirects still need owner verification.
The legacy Google Gemini CLI 0.74.0 installed and its
[authentication guide](https://geminicli.com/docs/get-started/authentication/)
describes cached Google sign-in. [Google's migration notice](https://geminicli.com/)
directs users to Antigravity for new models. The Google baseline therefore runs
the official Antigravity binary in native print mode, without Maestrly agents
or instructions. This also avoids assuming Neon access or effort control in
the legacy CLI.

## Live evaluation

After sign-in and an offline check, start with one cheap pair, then run the
matrix. These commands consume quota.

```sh
node run.mjs --live --provider codex --task investigate
node run.mjs --live --suite full --effort high --timeout 300
node run.mjs --live --task switch --switch claude,antigravity
```

Choose `--suite smoke` (default) or `--suite full` (smoke plus three harder
tasks). To isolate a harder case include both flags, e.g. `--suite full --task coverage`.
Use `--arm maestrly` or `--arm cli` for one arm. `--provider` selects
`codex` (gpt-6.3-astra), `claude` (claude-opus-5-5), or `antigravity`
(gemini-4-neon), including a switch starting with that provider. Use
`--effort low|medium|high` (default high) and `--timeout SECONDS` (1–3600,
default 300 per scenario including both steps). A nonzero exit signals at
least one failed check or incomplete run. Inspect the rows before retrying.
`--verbose` shows worker stderr and the host names the gateway refused, to
diagnose setup failures; it may print runtime logs. Telemetry, A/B flags,
avatars and Claude's remote MCP proxy stay blocked on purpose.

Each arm receives the same text and fresh Git fixture with a reproducible base
commit. Hidden assertions stay outside the repository and run in a separate
read-only process. Grading also runs the original visible tests where present
and checks that they remain unchanged. There are no dependencies to install in the fixtures.

| Task          | Criterion                                                                                                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| limit, totals | Fix numeric clamping and quantity defaults.                                                                                                                                      |
| tags          | Implement normalization and export from two modules.                                                                                                                             |
| refactor      | Extract tax calculation while preserving rounding and signed zero.                                                                                                               |
| investigate   | Ask mode, normalized exact answer, unchanged working tree.                                                                                                                       |
| plan          | First a numbered plan in Ask, then implementation in Agent, resuming the same session. This measures a two-turn workflow independently of the app's interactive Plan approval.   |
| switch        | Desktop only. Check stage one, change the model using the actual picker in the same conversation, then finish with a rule supplied only in turn one. Defaults to Codex → Claude. |

The additional full-suite fixtures live in [full.mjs](full.mjs).

| Task       | Criterion                                                                                                                                                                               |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| coverage   | Diagnose the failing utilization test across reporting, grouping and interval union modules. Hidden cases cover overlaps, offsets, ordering, multiple rooms and invalid ranges.         |
| transfers  | Follow the fixture README to implement transfers across the public API, ledger and money modules. Check exact cents, error precedence, retries, overflow, safe balances and ordering.   |
| projection | Extract shared event processing from two views. Existing tests document the behavior. Hidden cases exercise ties, deletion, restoration, ordering and normalization with frozen inputs. |

| Suite | Jobs | User turns | Codex | Claude | Google | Serial budget at 300s/job |
| ----- | ---: | ---------: | ----: | -----: | -----: | ------------------------: |
| smoke |   37 |         44 |    15 |     15 |     14 |                   185 min |
| full  |   55 |         62 |    21 |     21 |     20 |                   275 min |

Counts include the default switch and one extra implementation turn per
plan. The full suite repeats smoke. Tool loops, retries and background requests
can increase inference calls. Allow extra time for startup and cleanup. Measure
actual usage with a pilot before repeating. An optional comparison against a
historical desktop build would require a separate checkout, profile root and
owner sign-in. That adds 19 jobs and 23 turns for smoke or 28 jobs and 32 turns
for full.

## Reading results

Each JSONL row records suite, revision, fixture commit, mode of execution, arm, model,
effort, task, hidden-test result (`passed`), autonomous completion (`completed`,
shown as `solo`), read-only edit count (`violations`), first-stage result
(`checkpoint`), elapsed wall time in milliseconds, final message, errors and
per-turn details. A pass can coexist with an approval request or teardown
error. Compare paired tasks with matching fixture hashes and effort, and read
the switch separately. A single small sample cannot establish equivalence.

- Turns count observed prompt responses. Tools count visible completed Codex
  items, stream tool-use blocks or desktop history tool parts. Invalid calls
  use error-text heuristics.
- `asked` tracks structured signals such as question tools and permission
  requests or denials. Only pending input or provider failure stops a
  multi-step task early under normal execution. `endedWithQuestion` separately
  marks trailing question marks, including courtesy questions. It never
  controls progression or completion. Both flags are recorded per turn and
  aggregated as any turn in a job. The summary counts jobs with each flag.
- The recorded `final` is the unnormalized text. Only the investigation
  comparison trims whitespace and allows one matching pair of backticks or
  quotes and one trailing period, inside or outside the pair.
- Read-only checks compare working-tree snapshots including ignored files
  outside .git. Reverted writes between snapshots can escape detection.
- Desktop usage comes from conversation-scoped `chat-stream-diag.jsonl`
  model-call records, falling back to history. CLI usage comes from JSONL
  terminal events. Input excludes separately reported cache reads. Cache
  creation, hidden retries and vendor-specific accounting can differ.
  Missing counters are null (a dash in aggregates). Summary values are sums.
- Inspect effective effort and model identifiers when reported. The offline
  provider can report default effort. Do not count a missing entitlement,
  model substitution, proxy failure or unsupported event format as model
  quality evidence. A hard timeout may retain only completed turns.
- For launch failures check the build and Linux prerequisites. For turn
  failures check the isolated account, exact model availability, effort and
  provider connectivity. Raw live stderr is suppressed to protect credentials.

## Isolation boundaries

The parent creates private temporary repositories. Each worker runs with a
fresh PID and network namespace, private loopback and, for Electron, Xvfb.
Live HTTPS uses a CONNECT proxy restricted to explicit provider hosts on
port 443 in [network.mjs](network.mjs). Runtimes requiring another host or
ignoring proxy variables can fail closed. Dry runs have no external gateway.

[restrict.py](restrict.py) applies inherited Landlock rules before executing
Electron, a CLI or a grader. The only writable project is the current fixture.
Runtime processes also need their own eval home and scratch space.
**Never copy these permission flags outside the sandbox.** All Ask steps
deny writes to the repository at the Landlock layer. All Agent steps allow
them. The CLI configuration is recorded from the arguments and the desktop
setting is read back over IPC in `details[].permissions`, including `repoWrite`.

| Arm             | Agent                                        | Ask                               |
| --------------- | -------------------------------------------- | --------------------------------- |
| Maestrly        | Agent with `full`                            | Ask with `ask`                    |
| Codex CLI       | `--sandbox danger-full-access`               | Same flag with read-only Landlock |
| Claude CLI      | `--permission-mode bypassPermissions`        | `--permission-mode plan`          |
| Antigravity CLI | `--mode auto --dangerously-skip-permissions` | `--mode plan`                     |

The VM rejects nested bubblewrap mounts. The Codex CLI therefore relies on
the external sandbox. Maestrly maps Codex Agent with full permissions to
`danger-full-access` and approval policy `never`. The kit disables app tools,
image generation, memory recall, extraction and Fast mode and pins fallback.
Landlock restrictions cannot be relaxed in place. For the plan task the kit
relaunches the desktop with the same profile and checks the conversation's
history length before implementation. The switch stays in one desktop process.

The runner removes the eval workspace on normal shutdown and deletes temporary
files after each job. Forced termination can leave stale entries in the eval
profile. The sandbox does not protect runtime credentials from their own
runtime or guarantee isolation against hostile code or local Unix services.
Use only these fixed fixtures on a trusted, disposable VM. Do not point the
kit at third-party repositories or share its results without review.
