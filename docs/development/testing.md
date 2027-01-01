# Testing and validation

Clanky's automated suite is a fast sanity check of a few common user workflows,
not exhaustive feature coverage or a history of bugs. It must be painless to
run; maximizing coverage is not a goal. Visual-only behavior is validated
manually.

## Build and run

For application changes, build the standalone artifacts and run the suite:

```bash
bun run build && bun run test
```

Use `bun run test`, not `bun test` directly—including for single-file or
filtered runs: the runner enforces `--no-orphans` process reaping, isolated
temporary environments, and the E2E architecture guard.
Do not declare application work complete while required E2E is failing.
Documentation-only changes need link/content review, not an application build
or E2E run.

Useful narrower checks during development:

```bash
bun run typecheck
bun run lint
bun run test tests/e2e/<journey>.test.ts
bun run test tests/e2e/<journey>.test.ts -t "<pattern>"
CLANKY_TEST_MAX_WORKERS=1 bun run test
CLANKY_TEST_MAX_WORKERS=4 bun run test
bun run test:migrations
bun run test:mesh
CLANKY_LOG_LEVEL=info bun run test:mesh
```

The suite requires Bun and Git, with no live provider credentials or
fixture-only system-package installation. Mesh uses the native compiled binary
on both Linux and macOS; it does not require Docker or Homebrew packages.

Managed-environment changes also require `bun run test:environments`, a small
real Docker/Dev Containers CLI journey kept out of default discovery. It checks
non-root tooling, original hooks, private state and host-side shell/recovery.
Install Docker and `@devcontainers/cli@0.90.0` to run it. The PR workflow selects
it for affected environment integration paths; manual workflow dispatch runs it
explicitly. Do not replace it with an exhaustive language/adapter/platform
matrix or add project-devcontainer builds to the default sanity gate.

SSH-key integration changes also select `bun run test:ssh-keys`. It uses
disposable loaded agent keys and compiled controller/worker processes, without
Docker, personal credentials or a live provider. Both optional journeys stay
out of `bun run test`; manual PR-workflow dispatch runs both.

For self-hosting acceptance, use a disposable checkout of the implementation
under test and Clanky's actual `.devcontainer/devcontainer.json`, without
skipping its prerequisite hook. Validate the worker from that same revision,
declared DinD with a real build/run, non-root checkout/state ownership, shell
recovery, restart/update fallback and rebuild persistence. Run the normal build
and sanity suite inside it. Record cold provisioning separately from test time;
cached iterations do not establish cold correctness. Linux and macOS execution
must be reported separately.

Run this expensive acceptance explicitly, as a non-root user with Docker access:

```bash
bun run build
bun run test:self-hosting
```

`test:self-hosting` is manual-only, not a `.test.ts` journey or a PR-workflow
selection. It owns a private controller/home, loaded SSH key, authenticated SSH
repository and new environment. The source must be a clean committed checkout;
use `--source PATH` for a separate implementation checkout. It exercises public
private-clone provisioning, native conversation, selected-key revocation,
restart/update fallback, replacement rebuild, emergency shell, stop/arise and
the normal in-container install/build/sanity suite. It preserves pre-existing
Docker volumes and cleans only its owned containers, image, new attached volumes,
agent and temporary application directory. Private reports remain in the
printed temporary evidence directory. `provenance.json` records the source
revision, the controller's published revision, and both binary digests. The
controller and cloned checkout must match the source revision. For a separate
Linux worker, retain its matching build record too: a digest identifies the
installed artifact, not the source revision it was built from.

On macOS, build the native controller first, then the matching Linux worker:

```bash
bun src/build.ts --target=bun-linux-arm64
bun run test:self-hosting --worker-binary dist/clanky-linux-arm64 --controller-host <container-reachable-host-ipv4>
```

Use `bun-linux-x64`/`dist/clanky-linux-x64` for an x64 Docker engine. The address
must belong to the controller host and be reachable from its containers.
The manual runner exposes only its password-protected HTTPS controller and
key-only disposable repository on ephemeral host ports. Unlike the hermetic
sanity gate, it downloads actual devcontainer/toolchain prerequisites and the
genuine pinned Clanky installer. An external executable supplies the explicitly
selected local Linux artifact and its actual checksum instead of an older
published release; installer verification remains enabled. AI/auth traffic
uses the existing external Copilot provider, while its `--version` still invokes
the installed vendor CLI. No personal provider credentials or paid AI calls are
used. An external release-service outage checks the required cached-worker
warning without breaking controller/Mesh connectivity. Provisioning has its own
manual operation budget; ordinary suite discovery, timeouts and speed budgets
are unchanged. This runner does not replace the separate manual visual and
terminal-reconnection review.

### Speed budget

Target approximately **10 seconds** for `bun run test`; **30 seconds** is the
initial upper budget on a Linux four-worker runner, not a reason to retain
unnecessary work. Apply the same fast-sanity goal to `bun run test:mesh`, measured
with the CI single-worker setting on Linux and macOS. Compare actual timings
on the slower platform instead of increasing its timeouts.

Measure tests separately from dependency installation, compilation, and queue
time. A ten-second suite does not imply a ten-second complete CI job.
Before retaining new coverage, measure its cost against the whole-suite budget.
If the suite grows, simplify or replace less valuable coverage; do not move
expensive journeys into another suite/job, add retries, or buy more concurrency
to preserve exhaustive checks.

## Decide whether a scenario belongs

Add or materially change E2E only when a representative common user/integration
workflow warrants inclusion in the small sanity gate. An important feature or
observable behavior does not automatically need its own journey. Prefer one
ordinary successful path with an observable result over matrices of roles,
providers, transports, restarts, invalid inputs, and failure modes.
An implementation change alone does not justify test churn.

Before changing coverage, record:

1. The real-world user or integration workflow Clanky must support.
2. The public boundary it traverses.
3. The required observable result or external effect.
4. Why it is a common-path sanity check, not already covered or better checked
   manually or with a disposable investigation.
5. Its measured runtime cost and why the suite remains within the speed budget.

Prefer a few short, coherent journeys; do not let an existing journey become
a catch-all to avoid adding a file. Apply the decision gate to **each action
and assertion**: it must advance the common workflow, establish a necessary
precondition, verify its required outcome, or clean up resources. Preserve
basic authorization/isolation boundaries without testing every permutation.

A bug report and approval to fix it do not independently approve a product
scenario. Ask: **if the defect had never existed, would we still require this
workflow and these assertions?** If the rationale depends on the defect, do
not add or retain the coverage. Remove regression-only steps and their
exclusive stimuli, fixtures, and helpers after fixing the defect; do not
rename them or move them into a broader journey.

Reproduce defects with disposable local scripts separately from committed
coverage, and remove those artifacts after investigation. If a missing product
scenario emerges, obtain independent approval and implement its smallest
coherent journey, not the reproduction matrix.

Do not manufacture concurrency barriers, cross-client permutations, repeated
near-limit payloads, exact session comparisons, or no-op lifecycle steps just
to preserve a past failure. Exact output/absence assertions belong only where
required by an external protocol, security, compatibility, validation, or
data-safety contract. Internal refactors, helpers, copy, DOM, CSS, hook plumbing,
and removed implementation details do not independently merit tests.

## Black-box boundaries

All committed automated tests belong under `tests/e2e/` and start or connect to
the compiled `dist/clanky` and its real WebApp server. Interact through public
CLI, HTTP, WebSocket, WebDAV, filesystem/Git effects, or real network protocols.
Assert user-visible outcomes, including restart behavior when persistence or
recovery is the contract.

Do not add unit, component, hook, repository, handler, in-process API/integration,
or browser automation tests. Tests/support must not import application
internals, invoke handlers, inspect SQLite as an assertion surface, inject
managers/executors, use testing hooks, or assert private state/call order.
Do not replace these with another regression layer.

## Real processes and deterministic providers

Committed E2E must not require live AI providers, external credentials, quotas,
or model output. Put deterministic provider executables in an isolated `PATH`
or use an external network service. Clanky must discover and invoke them
through production command resolution, adapters, stdio/RPC, HTTP, or Mesh,
not injected backends or test-only production switches.

Fixtures model only what the retained sanity workflows need. Emit streaming
protocol frames without artificial pacing; realistic wall-clock delays do not
make a fixture more useful. Assert Clanky's public results and effects, not
mock internals/counts. Other unavoidable third-party seams use the same
external-process rule. Use real Git repositories/remotes and Clanky Mesh processes.

Provider waits for future user input belong to the turn lifecycle and end on
input, interruption, deletion, or closure. Do not expire them with a separate
provider timer while the journey prepares input.

Positive local speech synthesis is an optional manual smoke requiring real downloaded
assets, not part of the hermetic gate. Do not fake it by pre-populating a
private cache layout.

## Isolation, synchronization, and cleanup

Each journey owns isolated data directories, homes, repositories, ports,
credentials, sockets, and subprocesses. Use `CLANKY_DISABLE_PASSKEY=true` for
unattended scenarios except those verifying authentication boundaries.
Never modify the developer's data or SSH keys, or contact an external host.

These requirements also apply to development servers and disposable manual
investigations, especially when an installed Clanky is running on the same host.
Invoke the checkout's source entrypoint or an absolute path to its freshly built
`dist/clanky`, never `clanky` resolved from `PATH`. Do not install, update,
restart, stop, reconfigure, or use the real instance, its worker service, or its
credentials as part of development or validation. Stop only processes created
by the current experiment and clean up only its explicitly owned paths.
Wrap disposable manual servers and reproduction scripts in guaranteed exit and
signal cleanup (`trap` in shell or `try/finally` with signal handling), and
after interrupting or finishing manual checks confirm no processes launched
from the current checkout remain running.

Give each experiment a disposable `HOME`, `CLANKY_DATA_DIR`, and XDG
configuration/data/cache/state directories. Do not inherit application API
targets, keys, provider credentials/configuration, SSH agents, or shell startup
hooks from the real account. Set CLI targets explicitly to the experiment's
loopback URL and ephemeral port. Disable automatic `.env` loading for isolated
Bun subprocesses so checkout-local configuration cannot undo isolation.
The canonical test runner starts each file with a disposable environment and
inherits only basic platform/tool-resolution variables and the selected log
level; helpers further select each application's own home and data directory.

Fixed delays are not synchronization. Wait for health, public state, frames,
process completion, or filesystem/Git effects with a bounded named condition
and last-observed-state diagnostics. Do not retain sleeps that cross an old
internal deadline or reproduce a past timeout. Timer-specific investigations
belong in disposable reproductions, not the sanity gate; do not retry or
lengthen sleeps to hide failures.
For terminal commands, wait for the expected execution result, not a marker
also present in echoed input.

| Operation | Budget |
| --- | --- |
| Individual request, command, local poll, or WebSocket operation | 5 seconds |
| Async chat/automation/terminal/provisioning/startup/recovery lifecycle | 10 seconds |
| Mesh E2E operation (`MESH_OPERATION_TIMEOUT_MS`) | 20 seconds |
| Whole journey, final slow-CI backstop | 120 seconds |

The Mesh exception covers bootstrap, enrollment, HTTP/health, and remote
commands. These are failure bounds, not expected execution times or a reason
to let the suite approach them. Keep existing lifecycle/polling, startup,
and whole-journey backstops; do not change production timeouts to speed up tests.

Use shared polling/timeout helpers in `tests/e2e/support/`. Preserve original
errors and report relevant Clanky/provider logs (including before restarts),
last public state, process status, and Git state. HTTP diagnostics include
method/path and causes, not bodies, credentials, or query parameters.
Teardown awaits all cleanup and leaves no child processes, sockets, worktrees,
or temporary directories.

Derive concurrency from discovered E2E files, available CPUs and
`CLANKY_TEST_MAX_WORKERS`. Available workers take the next file instead of
waiting for a fixed alphabetic shard. Start long journeys first only while
alternating four-worker runs show a shorter tail. The required Linux Mesh job
measures the isolated run with info logs, unlike the concurrent suite.
Report each failed file immediately and print the ordered summary without
repeating its diagnostics. Do not maintain per-file runtime weights,
arbitrary shard counts, or retries; serialize only for a documented
resource/isolation constraint.

Discover the current Git branch instead of assuming `main` or `master`.
Keep fixture `HOME`, provider `PATH`, and shell initialization isolated from
the host account.
Never inherit `CLANKY_WORKER_*` lifecycle metadata in E2E processes or manual
experiments. Isolated nodes must not reuse the hosting worker's
supervisor, stop marker, channel or instance identity. Disposable diagnostics
run outside that runner must clear those inherited variables themselves; an
isolated data directory alone does not isolate worker service/channel commands.

## Manual visual validation

Use `Bun.WebView` from Bun 1.4+ as a disposable development tool, not committed
test infrastructure. Validate each UI change on desktop and mobile and review
one screenshot from each; document why if capture is unavailable. Design
dark-first and check light mode while preserving saved Light/System choices.

Use isolated `CLANKY_DATA_DIR` and disable passkeys only for local unattended
flows that are not testing authentication. Keep browser harnesses, screenshots,
manifests, and review notes in ignored/disposable storage, not committed assets.
See [UI validation and demo data](webapp.md#visual-validation) and the
[WebView workflow](webapp.md#bunwebview-browser-selection).
