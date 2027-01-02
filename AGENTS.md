# Working on Clanky

Start with the [development guide](docs/development.md). Before making changes,
read only the [guides for your task](docs/development.md#choose-a-development-guide)
and the applicable [rules below](#rules-by-task). Write repository content
in [English](docs/development.md#repository-language).

## Workflow

1. **Agree on the goal.** Write verifiable goals in `.clanky-planning/plan.md`.
   Present the plan and wait for explicit approval before implementation.
   Get approval again for material changes. If useful, give complexity levels,
   never time estimates.
2. **Make the smallest change that meets the goal.** Follow existing patterns,
   check definitions and callers, and preserve unrelated work. Avoid speculative
   abstractions or coordination. Work directly unless another model is essential
   or independent parallel work clearly helps.
3. **Verify the result.** Use the final Todo to compare observable results
   with every approved goal and record completion. Resolve failed
   [required checks](docs/development/testing.md) and unmet goals first.

Track work with Todos. After each task and before ending each response, update
`.clanky-planning/status.md` so another agent can resume: what changed, what
you found, what remains and what to do next.

## Rules by task

- **Bug fixes:** Reproduce locally first with a disposable script unless the
  user explicitly waives it, and remove reproduction artifacts afterward. Do not
  keep regression tests for fixed bugs.
- **Tests:** Do not add or expand automated tests by default, even for new
  features or bug fixes; follow the
  [coverage decision gate](docs/development/testing.md#decide-whether-a-scenario-belongs).
  Committed tests are only small black-box E2E sanity checks of common user
  workflows, never regression, unit, script, internal-behavior, or edge-case
  matrix tests. Obtain explicit approval before adding a new journey or
  broadening an existing one.
- **Review findings:** Before investigating or fixing, show a concrete trigger
  and observable impact. Distinguish regressions from existing behavior.
  Include plausible failures and operator mistakes in supported workflows;
  no incident is required. Skip claims that depend on unsupported inputs,
  deliberately broken setups or authority already granted by the trust model.
- **Implementation:** Use typed signals or authoritative state, never message
  text, to decide behavior. Do not introduce arbitrary numeric caps on user
  content, collection counts, logs, or active resources; follow
  [avoiding arbitrary numeric limits](docs/development/architecture.md#avoiding-arbitrary-numeric-limits).
  Implement harness and provider features consistently
  across all supported providers (`copilot`, `claude`, `opencode2`, `codex`);
  never ship a single-provider feature unless explicitly requested. Add
  compatibility only with explicit approval or an established policy such as
  [Mesh protocol evolution](docs/mesh-worker.md#protocol-evolution).
  For persistence, follow [shared SQL](docs/development/architecture.md#shared-sql).
- **Development hosts:** Use explicitly assigned or mentioned hosts for
  everyday work, including investigations, builds, tests and native UI checks.
  Never use other environments or servers that were not explicitly mentioned or
  assigned for the task or tests. If additional environments or servers are
  needed, propose them and wait for confirmation first. Check availability of
  assigned hosts before declaring a platform blocked. On every host, respect
  approval, credential and publication rules.
- **Running Clanky:** [Isolate servers, tests and experiments](docs/development/testing.md#isolation-synchronization-and-cleanup)
  before running application commands. Never use an installed instance as a fixture.
- **UI:** Read [product presentation](docs/development/webapp.md#product-presentation)
  before writing copy. [Inspect the rendered UI](docs/development/testing.md#manual-visual-validation)
  before finishing. Justify each new subtitle, paragraph and hint under that
  policy or remove it.
- **Documentation:** Follow the [documentation policy](docs/development.md#documentation-policy).
  Ask before adding sections to the root README or making major changes to it.
- **Pull requests:** Follow the [review and merge rules](docs/development.md#pull-request-reviews).
- **GitHub builds and releases:** Use only `bun run build:github [auto|core|full]`
  (defaulting to `auto`, with `core` or `full` as manual overrides) and
  `bun run release`, respectively. Follow the [release procedure](docs/development.md#creating-a-github-release).
  Ask for `major`, `minor` or `patch` if unspecified. Get user approval of
  the proposed version and target before publishing.
