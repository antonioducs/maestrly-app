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
```

Pass the JSONL path printed on the first line to `node summary.mjs PATH`.
Rebuild after changing checkouts. The recorded SHA identifies HEAD, so use a
clean checkout. The scripts reject CI execution and require an explicit run mode.

The dry run uses the actual desktop build, temporary E2E userData, a local
OpenAI-compatible streaming server and fake CLI processes. The fakes make
reference edits directly. The switch checks that the second request still
contains the first request's delimiter. A healthy run shows 37 passes and 44
turns. This exercises plumbing, grading, diagnostics and the picker. It cannot
establish provider behavior, authentication, real token costs or model parity.

## Prepare subscriptions once

Run `./setup.sh` from this directory on a fresh machine before live use. It
installs the Codex 0.177.3 npm vendor tree and the Antigravity 1.5.29 binary
(checked against the desktop registry digest). Skip it if this runtime already
exists. Claude uses the native binary installed by the repository's locked
Claude Agent SDK dependency (2.1.330 in this checkout). The desktop manages
its own subscription components. Use its Settings to check the installed
versions and record any difference from the CLI versions with your results.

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
| `DISPLAY=:0 node login.mjs maestrly codex`       | In the isolated window use Settings → Accounts → ChatGPT, Install & connect or Sign in with ChatGPT. Use the VM browser for the local callback. The local card defaults to browser login even though the runtime also supports device codes. |
| `DISPLAY=:0 node login.mjs maestrly claude`      | Use Settings → Accounts → Claude → Sign in with Claude. The manual link can be opened remotely. Paste the result in Authorization code and choose Continue, or use the VM browser.                                                           |
| `DISPLAY=:0 node login.mjs maestrly antigravity` | Use Settings → Accounts → Google AI → Install & connect or Sign in with Google. Complete the local OAuth callback in the VM browser.                                                                                                         |

The helper clicks through the default account card for you. Keep the VM display
available for all three desktop logins. If the system browser does not launch,
open the displayed link in a browser **on that VM** for loopback redirects.
Finish any component installation or retry in that window. Close any remaining
login browser windows before running. Use dedicated eval accounts without
extra MCP servers, extensions, cloud integrations or fallback models.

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
node run.mjs --live --effort high --timeout 300
node run.mjs --live --task switch --switch claude,antigravity
```

Use `--arm maestrly` or `--arm cli` for one arm. `--provider` selects
`codex` (gpt-6.3-astra), `claude` (claude-opus-5-5), or `antigravity`
(gemini-4-neon), including a switch starting with that provider. Use
`--effort low|medium|high` (default high) and `--timeout SECONDS` (1–3600,
default 300 per scenario including both steps). A nonzero exit signals at
least one failed check or incomplete run. Inspect the rows before retrying.

Each arm receives the same text and fresh Git fixture with a reproducible base
commit. Assertions stay outside the repository and run in a separate read-only
process. There are no dependencies to install in the fixtures.

| Task          | Criterion                                                                                                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| limit, totals | Fix numeric clamping and quantity defaults.                                                                                                                                      |
| tags          | Implement normalization and export from two modules.                                                                                                                             |
| refactor      | Extract tax calculation while preserving rounding and signed zero.                                                                                                               |
| investigate   | Ask mode, exact answer after trimming, unchanged working tree.                                                                                                                   |
| plan          | First a numbered plan in Ask, then implementation in Agent, resuming the same session. This measures a two-turn workflow independently of the app's interactive Plan approval.   |
| switch        | Desktop only. Check stage one, change the model using the actual picker in the same conversation, then finish with a rule supplied only in turn one. Defaults to Codex → Claude. |

One full pass costs 36 paired-arm jobs plus one switch, **44 user turns**
(15 Codex, 15 Claude, 14 Google by default). Tool loops, retries and background
requests can increase inference calls. A five-minute limit gives about 185
minutes of serial task budget plus startup and cleanup. Measure actual usage
with a pilot before repeating. The optional historical desktop baseline is
excluded. Repeating the desktop half on another build would add 19 jobs and
23 turns and requires a separate checkout, profile root and owner sign-in.

## Reading results

Each JSONL row records revision, fixture commit, mode of execution, arm, model,
effort, task, hidden-test result (`passed`), autonomous completion (`completed`,
shown as `solo`), read-only edit count (`violations`), first-stage result
(`checkpoint`), elapsed wall time in milliseconds, final message, errors and
per-turn details. A pass can coexist with an approval request or teardown
error. Compare paired tasks with matching fixture hashes and effort, and read
the switch separately. A single small sample cannot establish equivalence.

- Turns count observed prompt responses. Tools count visible completed Codex
  items, stream tool-use blocks or desktop history tool parts. Invalid calls
  use error-text heuristics. Questions include pending requests, denials,
  question tools and replies ending in a question mark. Review ambiguous cases.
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
Runtime processes also need their own eval home and scratch space. CLI Ask
gets read-only fixture access. The VM rejects nested bubblewrap mounts, so
Codex CLI uses its full-access flag **inside** this external sandbox only.
Never copy that flag into a standalone command. Maestrly sets Auto only on
the fixture conversation, disables app tools, image generation, memory recall,
extraction and Fast mode, and pins model fallback. The app enforces Ask.

The runner removes the eval workspace on normal shutdown and deletes temporary
files after each job. Forced termination can leave stale entries in the eval
profile. The sandbox does not protect runtime credentials from their own
runtime or guarantee isolation against hostile code or local Unix services.
Use only these fixed fixtures on a trusted, disposable VM. Do not point the
kit at third-party repositories or share its results without review.
