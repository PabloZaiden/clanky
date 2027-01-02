---
name: clanky-automations
description: Create, edit, validate, run, monitor or debug Clanky automations in a workspace. Use for prompts, Node TypeScript, schedules, manual inputs, parallel workflows, structured results and partial retries.
---

# Workspace automations

Use the Clanky skill for tool discovery and permissions. Read the current
chat with `clanky_read_chat` for its ID and optional `automationContext`
(folder or run and step). Inspect the existing workspace before editing.
Use the authorized operation catalog, not a local Clanky checkout or CLI.

## Write a package

Use `.clanky/automations/<folder>/automation.json` in the current checkout.
See [the manifest schema](references/manifest.schema.json) and
[complete examples](references/examples.json). Each example maps relative
filenames to file contents. Serialize the manifest as JSON. `workflowInputs`
is sample run data, not part of the package. Generate `automation.d.ts` for
the code examples as described below.

- Give the automation a stable `id`, display `name` and exactly one of
  `prompt`, `promptFile`, `module` or `steps`. Keep referenced files in the
  package. Never store secrets in files, prompts or results.
- Each step needs a unique `id` and one prompt, prompt file or module.
  IDs start with a letter and use letters, digits, underscores or hyphens.
  Step IDs `input` and `item` are reserved.
- Use Node 24 TypeScript with explicit import extensions and a default
  export `run(ctx, input)` returning JSON. Use `ctx.signal`, `ctx.stepKey`,
  `ctx.run.directory`, `ctx.run.scheduledFor`, `ctx.stepInput` (in custom
  tools) and `ctx.clanky.call(name, input)` as needed.
- Make every step and custom tool self-contained: consume exclusively the
  explicit inputs it receives (`input`, and `ctx.stepInput` for custom tools).
  Never assume files from previous steps exist in the current working
  directory, environment, or the new run's `ctx.run.directory` / `ctx.run.id`.
  Write new step artifacts under `ctx.run.directory` and pass their absolute
  paths through step outputs and `in` bindings so partial restarts reuse
  prior steps transparently.
- `input` and `output` accept inline JSON Schemas or relative schema files.
  Inputs and agent results must be objects. Declare producer outputs before
  consuming them. A typed agent must call `return_result` with the object
  and finish successfully. Transcript text is not a result.
- Map `in` fields to paths like `$input.title` or `$copy.caption`.
  Bindings add dependencies. Use `dependsOn` for ordering without data.
  Independent steps can overlap. Without `in`, steps get the request or item.
- `each` takes an array of objects and a unique string or numeric key field.
  Bind `$item.field` inside it. Downstream `$stepId` is the array of results
  in input order. Combine outputs by binding multiple fields in one consumer.
- Declare sibling names in `repositories` for multi-repo workspaces.
  Schedules need a local start, IANA timezone, interval and required inputs.
  Only default-branch or workspace-directory files feed schedules, subject
  to workspace opt-in and local pauses. Background source polling runs every
  30 minutes only when workspace schedules are enabled; call the workspace
  automations refresh operation (or open Automations) for immediate discovery.
- Shared agent configurations under `.clanky/agents/<folder>/agent.json` can
  be referenced via `"agent": ".clanky/agents/<folder>"` at the automation
  root or on individual prompt steps, and prompt steps also accept
  `contextFiles`, `contextModule`, `skills`, `inheritInstructions`, and
  `inheritSkills`. Interactive chats can load any `agent.json`,
  `automation.json`, or completed automation run via `agentConfig`.

## Give an agent tools

Declare `customTools` by ID at the package root. Each entry needs a
`description`, `module`, object `input` and `output` schema. Use the same
default function as a code step, typed with `AutomationTools["glossary"]`
as in the workflow example. Declaring a tool does not expose it.

On a prompt or prompt file, `"tools":{"add":["custom:glossary"],
"deny":["clanky:clanky_send_notification"]}` keeps the usual tools except
the named exclusion and adds `custom_glossary`. Use `allow` **instead of**
`add` for a closed list. `allow: []` leaves only `return_result` if needed.
`deny` wins. Use exact IDs, never wildcards. `native:bash` and `mcp:server-key:tool_name` use the provider name and
verified workspace MCP server key respectively. All supported providers
(`copilot`, `claude`, `opencode2`, `codex`) enforce closed lists, native,
MCP and secret-tool filters and fail closed when a referenced server is
unverified or an enforcement requirement is unavailable (such as Codex
hooks). On Codex, built-in tools without a configuration toggle remain
blocked at execution time by `PreToolUse` hooks. These lists restrict the
agent's tool calls, not the actions of trusted code or other tools. Inspect
tool inputs and results in run history.

Keep custom tool and agent-facing step outputs compact: never return more
than ~64 KB inline. When a tool or code step can produce larger data,
write the full payload to a file inside `ctx.run.directory` and return a
compact reference with its absolute path (plus size and summary or index)
so downstream steps, custom tools (via `ctx.stepInput`), or agents with
file tools read that exact path regardless of whether the producer ran in
this run or was reused from a prior run. If the agent uses a closed
`tools.allow` list without filesystem tools, provide paginated or
filtered custom tool queries reading the trusted absolute path from
`ctx.stepInput` instead of returning the whole file or accepting arbitrary
paths from the agent, and include `clanky:clanky_read_tool_result` when
the agent may need to read spilled Clanky tool artifacts by byte or line
range.

## Type a code step

Use the workspace validation operation with the same chat or branch and
folder. Set query `types=steps`. Save the returned `typescript` text and
append [the worker SDK](references/context.d.ts) to make `automation.d.ts`
beside the module. Copy the SDK file directly; do not transcribe the catalog.
If the worker and controller differ, use `types=all` instead and assemble
the complete `typescript` value from its content parts by offset, following
`nextCursor`. Validation itself writes nothing. Refresh after schema, binding
or Clanky changes and read the new source revision after editing files.

```ts
import type { AutomationContext, AutomationSteps } from "./automation.d.ts";

export default async function run(ctx: AutomationContext, input: AutomationSteps["proof"]["input"]) {
  const chats = await ctx.clanky.listChats({
    workspace: null, status: null, name: null, parentChat: null, cursor: null, limit: 5,
  });
  if (!("items" in chats)) throw new Error(chats.completion);
  return { credit: input.credit, chatNames: chats.items.map(chat => chat.name ?? null) };
}
```

`listChats` is generated from `clanky_list_chats`; the equivalent raw call is
`ctx.clanky.call("clanky_list_chats", { workspace: null, status: null, name: null, parentChat: null, cursor: null, limit: 5 })`. Catalog operations have
generated resource methods. For example `ctx.clanky.chats.list({ query: { limit: 5 } })`
returns an operation receipt; check `ok` before reading `data.items`.
Equivalently use `ctx.clanky.execute("GET /api/chats", { query: { limit: 5 } })`.
Use objects, not `bodyJson` or name/value arrays. To start another automation
with general access, use `ctx.clanky.automations.run({ parameters: { id }, body: { inputs, requestKey }, confirmationDescription })`.
A pending confirmation is not execution. On `admission`, inspect the run by ID; do
not report completion. Narrow `unknown` data before using it. Never assume
an operation is authorized just because its declaration exists.

## Outputs and external actions

Clanky runs steps according to their dependencies and records their results.
The Ticket alert example returns `{ "alert": true }` above 80 sales. That
value is data for the trace or another step, not a notification. Sending a
message, writing a file or updating another service requires an explicit
action by the automation.

If the user asks to be notified above 80 sales, choose one sender:

- **Agent:** include the condition and action in the prompt, for example:
  "If more than 80 tickets have sold, call `clanky_send_notification` with the
  sales count." No code step is required.
- **Code:** check the condition in TypeScript and call
  `await ctx.clanky.sendNotification({ title, shortDescription, markdownContent })`.
  Check `ok` and `completion` before reporting success. Follow the `clanky`
  skill's notification rules in either case.

For a hybrid workflow, an agent can return structured findings and a
separate code step can decide whether to act. This lets you inspect or
test the analysis independently of the action.

## Validate and test before merging

1. Read workspace automation context by `chatId` for uncommitted worktree
   files or `branch` (full Git ref) for a commit. Include `repository` for
   a group's branch. Keep the same selection and folder for validation,
   planning and execution. Use `source.revision` as `expectedRevision`.
2. Validate the package and module syntax. Validation does not execute
   modules or type-check the project. Use the returned TypeScript declarations.
3. Manual execution can have real effects, even in a worktree. For a
   simulation, define an input such as `dryRun` and make every affected
   step honor it. Clanky does not interpret that field.
4. Supply `inputs` and a unique `requestKey`. Inspect run status and trace
   by ID after admission.
   Check actual inputs, outputs, errors and managed chats by step and key.

## Recover a run

After fixing the files, plan with `restart: {runId, step}` from the same
automation. Select a single key such as `translate:it` when appropriate.
Inspect `reuse`, `execute`, `changed` and `unavailable`. Start earlier for
missing results. Review changed results with the user before adding approved
keys to `restart.reuseChanged`.

Reuse restores JSON without running that step again. It does not copy files
into the new run's `ctx.run.directory` or undo external actions: each step
must read prior artifacts from the explicit absolute paths passed in its
inputs (`input` or `ctx.stepInput`), and write its own new outputs into
its own `ctx.run.directory`. Any step in `execute` can repeat its effects.
The automation owns idempotency and deduplication: a `requestKey` identifies
a run request, not a notification or other action across runs. Check the
receiving service before repeating an action whose outcome is uncertain.

For chat or branch runs, stage new attachments under the workspace's
`automations/attachments/upload` path, even before the first run. To keep
original inputs, pass the `attachments` from that run's trace. These are
not files produced by previous steps.

Run with the same selection, inputs, attachments and restart, including
`planToken`. Review stale plans again. Never retry an uncertain mutation.
Compare the new trace against the original by step and item key.
