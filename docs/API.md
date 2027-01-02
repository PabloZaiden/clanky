# Clanky HTTP and CLI reference

This document describes Clanky's REST API and authenticated CLI.

## Base URL

```
http://localhost:3000/api
```

The port can be configured via the `CLANKY_PORT` environment variable, and the bind host can be configured via `CLANKY_HOST`.

## Message attachments

See [Conversation attachments](attachments.md) for limits and provider delivery.
Each `attachments` entry includes `id`, `filename`, `mimeType`, `size` in bytes
and exactly one of:

- `blobId`: send the `attachment` returned by completing a chunked upload
  for this chat or automation. Use this form for large files.
- `data`: canonical padded Base64 for inline input. `size` is the decoded byte count.

Missing or empty MIME defaults to `application/octet-stream`.
Transcript snapshots and live message events replace `blobId` or `data` with
`resourceUrl`, retaining `id`, `filename`, `mimeType` and `size`. Read that
authenticated URL to retrieve the original bytes. It points to
`messages/:messageId/attachments/:attachmentId` under the conversation's API
base, including saved subagents. Non-image files are fetched only on download,
with attachment disposition and `application/octet-stream`, never rendered
inline. Image reads support private ETag revalidation. Neither read requires
the execution-host file to exist, and transcript pagination is unchanged.

## Chat Trash

`DELETE /api/chats/:id` moves standalone chats to recoverable Trash rather than
destroying their history or worktrees. Use `GET /api/trash`,
`POST /api/trash/:id/restore`, `DELETE /api/trash/:id` and `DELETE /api/trash`
to list, restore, permanently delete or empty it. Retention is 30 days, checked
at startup and daily. Automation conversations retain their permanent deletion path.
After permanent deletion, browse and search retained history read-only with
`GET /api/retained-chats`, `GET /api/retained-chats/search`,
`GET /api/retained-chats/:id`, `GET /api/retained-chats/:id/entries` and
`GET /api/retained-chats/:id/turns`.
See [Chat Trash](chat-trash.md) for pagination, cleanup, retention and recovery semantics.

## Saved subagent conversations

Chat APIs expose saved children under
`/api/chats/:id/subagents`. The collection uses
`{items,nextCursor,childChats?}` with an optional opaque `before` cursor. A
harness subagent child ID is a persistent Clanky resource ID, not the native
Activity ID used by Stop. On page 1 (when `before` is omitted), `childChats`
lists authorized parent-linked subagent chats created with `parentChatId`
(scope `"subagent"`), which render alongside harness subagents in the parent
chat's Activity view as read-only conversations with a Stop button
(`POST /api/chats/:childId/interrupt`).

Under `/:subagentId`, read `snapshot` with the normal transcript `before`,
`since` or `full=1` window, and `tool-calls/:toolCallId` for a full lazy tool
payload. Snapshots return `{subagent,transcript}`, including separate history
coverage and observation state. These reads use saved data and do not require
a connected provider. They inherit the visible parent's authorization; a
trashed, removed or unrelated parent does not expose the child.

`messages/:messageId/speech` accepts a bodyless POST for an existing saved
assistant message, using the normal summary/local-speech policy. There are no child
send, steer, model-change or continuation routes.

Realtime uses the `subagents` state resource and `subagent.transcript` content
events targeted by `subagentId`; the parent `chatId` dimension scopes
list updates. Content carries the shared transcript event and versioned
`streamPosition`. Subscribe before reading the authoritative snapshot and
refresh after epoch/revision gaps; there is no content replay.

## Shared workspace routing

The normal API includes local resources and workspaces shared over Direct or
Relay routes.
Remote references are opaque `clanky.remote.v1.` strings in the existing ID
fields; local IDs remain unchanged. Pass returned references unchanged to
ordinary operations. Requests cannot mix local and remote resource references
or references from different controllers.

Unified collections preserve their existing body shape, including
`{items,nextCursor}` for Trash and retained chats (`/api/retained-chats` and
`/api/retained-chats/search`). `X-Clanky-Partial: true` means an origin could
not be included; do not interpret the result as a complete inventory. Concrete
remote-resource failures never fall back to local content. `DELETE /api/trash`
remains explicitly local; individual restore/delete operations route by chat ID.
`clanky api` keeps its normal JSON envelope: `response` contains that body and
`partial: true` marks an incomplete collection, with an unsuccessful exit code.

Per-user pairing controls are under `/api/collaboration`: `relays`,
`invitations`, `guests` and `connections`. Use normal route/schema discovery
for their current contracts. These administrative controls are not delegated to
workspace guests. `GET /api/collaboration/connections` reports route transport,
realtime and collection-operation failures separately.

Create invitations with `POST /api/collaboration/invitations`. Use
`"transport": "direct"` without `relayName`, or `"transport": "relay"` with a
paired `relayName`; omitting `transport` retains Relay for existing callers.
Direct uses the controller's advertised HTTPS URL, which invitees must be able
to reach with trusted TLS and WSS support. Public Direct metadata uses
`controllerUrl` instead of `relayUrl`/`relayFingerprint`.

The creation response remains `{ invitation, token }`, where `token` is the
signed serialization, not the user-facing exchange format. Save it in a
`.clanky-invite.json` file with this JSON envelope:

```json
{
  "format": "clanky-workspace-invitation",
  "version": 1,
  "invitation": "<signed token from the creation response>"
}
```

Both Connect controller forms require this file and validate its size (at most
72 KiB), envelope, signature and expiration. For API/CLI automation, extract the
envelope's `invitation` string and submit it as `invitation` to
`POST /api/collaboration/connections`; do not submit the envelope itself. Keep
these files and creation responses secret, out of logs and shell history.
Use the selected CLI profile against your own instance and route/schema
discovery for request details.

See [Workspace collaboration](workspace-collaboration.md) for invitation,
permissions, revocation and recovery semantics.

## Authentication

### Browser and CLI credentials

Browser sessions use passkeys. CLI and automation clients can use device
credentials or API keys. Clanky owns its account, credential and authorization
endpoints; the shared server core supplies neutral health metadata.

`clanky auth` uses Clanky's device flow, `clanky api <endpoint>` sends authenticated
REST calls with the selected CLI profile's credentials, `clanky ws` opens an
authenticated JSON-lines websocket session against `/api/ws`, `clanky schema`
exposes discoverability metadata for catalogued Clanky endpoints, and
`clanky update` checks or installs published Clanky release binaries from
GitHub Releases.

Updates use the latest stable release by default. Pass `--pre-release` to
select the latest published prerelease only when it is newer than the latest
stable release; otherwise, the stable release is selected. `--check` reports
the selected update without replacing the installed binary. `--version VERSION`
selects that exact release and takes precedence over `--pre-release`.

## Route security and discovery metadata

Normal private REST routes require an authenticated user and enforce
same-origin protection for browser mutations. Automatic workspace restart,
worker updates (servers and automatic workspaces) and database reset are owner-only.
Preview and terminal WebSocket upgrades require an authenticated user and
always enforce same-origin checks.

Use the [CLI discovery helpers](#cli-discovery-helpers) to inspect route,
request/response and CLI metadata. Public routes are exceptional and are
identified explicitly in the route reference.

Broad configuration `GET` endpoints omit sensitive fields so routine inspection
remains clean, while dedicated single-purpose `GET` endpoints return only the
requested secret as documented JSON (`Cache-Control: no-store`) to authorized
callers and expose their exact `responseSchema` via discovery
(`clanky schema` / `clanky_describe_operation`):
- `GET /api/voice/settings` omits saved API keys; read
  `GET /api/voice/settings/api-key` (`{ "apiKey": string | null }`) or
  `GET /api/voice/settings/live-api-key` (`{ "apiKey": string | null }`).
- `GET /api/preferences/notifications` omits the webhook URL; read
  `GET /api/preferences/notifications/webhook-url`
  (`{ "webhookUrl": string | null }`).
- `GET /api/workspaces/:id/mcp-servers` and
  `GET /api/workspaces/:id/mcp-servers/:serverId` omit stored credentials; read
  `GET /api/workspaces/:id/mcp-servers/:serverId/credentials`
  (`{ "authMode", "transport", "credentials" }`).

API keys and device tokens with limited scopes may access only routes declaring
those scopes. Private routes without scopes and account/key/settings
management require `*`. Browser sessions retain their normal authorization.

Internal native/deterministic control derives from the admitted execution,
not CLI/raw REST credentials, even with general access. Use the provided native
tools or `ctx.clanky.call()`; do not bypass a `403` through CLI, key management
or session endpoints. External control credentials remain explicitly scoped.
For external configuration, automatic OAuth
onboarding, service grants and human approval links, see
[Agent control and MCP](deployment.md#agent-control-and-mcp).

## Deterministic automation execution

Create or edit `.clanky/automations/<folder>/automation.json` in a workspace
chat. Use a stable `id`, a display `name` and exactly one of `prompt`,
`promptFile`, `module` or `steps`. For example, a prompt needs only
`{"id":"classes","name":"Classes","prompt":"Summarize classes.txt"}`.
For code, replace `prompt` with `"module":"./report.ts"`. Modules are Node
24-compatible TypeScript with explicit import extensions and a default
`run(ctx, input)` export returning a JSON value. Use `ctx.run.directory` for
this run's managed artifact directory, `ctx.run.scheduledFor` for the trigger
instant, `ctx.stepKey` for the current invocation, and `ctx.stepInput` in
custom tools for the enclosing step's bound input. Pass file artifacts between
steps as explicit absolute paths in step outputs and `in` bindings so reused
steps remain transparent across partial restarts.

For a workflow, wire named steps with data paths, not executable expressions:

```json
{
  "id": "proof",
  "name": "Exhibition proof",
  "input": {
    "type": "object", "required": ["title"],
    "properties": { "title": { "type": "string" } }
  },
  "steps": [
    {
      "id": "copy", "prompt": "Write a short exhibition caption.",
      "output": {
        "type": "object", "required": ["caption"],
        "properties": { "caption": { "type": "string" } }
      }
    },
    {
      "id": "proof", "module": "./proof.ts",
      "in": { "title": "$input.title", "caption": "$copy.caption" }
    }
  ]
}
```

`input` and `output` accept a closed JSON Schema or a package-relative
schema file. Declare properties, required keys, arrays with items, scalars,
enums and defaults. Input defaults apply to absent fields, not explicit
zero or false. Output defaults never supply missing results: the producer
must return every required field. Without `in`, a step receives the request
or current item.
Paths imply dependencies; use `dependsOn` for ordering without data.
Independent steps can run concurrently. `each: {"from":"$input.locales",
"key":"locale"}` runs one instance per unique key; refer to `$item.locale`
in bindings. Downstream consumers receive results in input order.
An agent uses a separate managed chat. For typed results it must call
`return_result` with the declared object **and** finish normally. Narration
is never a data source. A step whose output is consumed must declare it.

To give an agent a function without listing every tool it already has:

```json
{
  "id": "tickets", "name": "Ticket estimate",
  "customTools": {
    "quote": {
      "module": "./quote.ts", "description": "Calculate the total ticket price in dollars.",
      "input": { "type": "object", "required": ["tickets"], "properties": { "tickets": { "type": "integer", "minimum": 1 } } },
      "output": { "type": "number" }
    }
  },
  "prompt": "Use custom_quote to price admission for three people.",
  "tools": { "add": ["custom:quote"], "deny": ["native:bash", "clanky:clanky_send_notification"] }
}
```

In `quote.ts`:

```ts
import type { AutomationContext, AutomationTools } from "./automation.d.ts";
type Quote = AutomationTools["quote"];
export default function run(_ctx: AutomationContext, input: Quote["input"]): Quote["output"] {
  return input.tickets * 12;
}
```

Declare tools once per package, then select them on the single prompt or
each individual prompt step. Without `tools` the agent keeps its usual tools
and gets no custom functions. `add` extends that set; use `allow` instead to
replace it. `deny` always wins. `allow: []` removes all optional tools but
preserves structured result submission. Use exact names, including the full
Clanky tool name. For `mcp:server-key:tool_name`, verify the workspace server
first and use its normalized harness key. All supported providers (`copilot`,
`claude`, `opencode2`, `codex`) enforce closed lists and native, MCP and
secret-tool rules and fail closed when a referenced server is unverified or
enforcement cannot be guaranteed (including Codex hooks for native rules).

Policies govern tool **names**, not equivalent actions through an allowed
shell, generic API operation or another agent. They cannot expand a grant.
Custom functions run as trusted code steps on the workspace host, with the
run's frozen files and authority. Treat arguments as untrusted and keep secrets
out of arguments and results: calls appear in the run transcript.

`GET /api/automations` reads the cached catalog. Add `includeChatHistory=1`
to include history for jobs run only from a chat or branch. Git sources use the verified
remote default branch, or `init.defaultBranch` for a local-only repository.
Directory workspaces use the live folder. Background source refresh runs every
30 minutes (and on startup, worker reconnect, or merged PRs) only for workspaces
with schedules enabled. Opening the workspace Automations view or calling
`POST /api/workspaces/:id/automations/refresh` refreshes immediately.
In a multi-repository workspace, declare sibling dependencies by directory
name, for example `"repositories":["design"]`. Git runs prepare only the
owning repository and those siblings at their recorded default commits. Chat runs
use the existing group, including its uncommitted changes.
An optional `schedule` specifies `startAtLocal`, IANA `timezone`, `interval`
(`value` and `unit`: `minutes`, `hours` or `days`) and any required `inputs`.
Only enable workspace schedules if you trust future changes. Opt-in, pause,
secrets and history are local; the package travels with the repository.
The previous database-defined automations are not converted or executed.

Under `/api/workspaces/:id/automations`, POST `context` with `chatId` for
the chat's files including uncommitted edits, or `branch` for a local or
remote-tracking ref such as `refs/heads/feature`. For a branch in a group,
specify `repository`; declared dependencies use their default branches.
Use the same selection with `folder` and, for a group, `repository` to POST
`validate`, `plan` or `run`. Pass the listed `source.revision` as
`expectedRevision` to reject changes since inspection. Neither selection
changes schedules. Merging into the default branch publishes the package; call
`POST /api/workspaces/:id/automations/refresh` (or open the workspace
Automations view) for immediate discovery instead of waiting for periodic
background refresh.
Explicit `validate` checks module syntax with the host's Node, without
importing the code. Save its `typescript` field as `automation.d.ts` next
to the module. It includes the package's `AutomationInput`, step inputs and
outputs in `AutomationSteps`, and the complete `AutomationContext`. No SDK
dependency is needed. Validation does not write files or type-check the
project. Regenerate after changing schemas, bindings or Clanky, then refresh
the source revision. For bounded control reads use `?types=all` to page just
the declarations, or `?types=steps` and append the worker skill's
`references/context.d.ts` from the same version.
For the default branch or workspace directory POST `/api/automations/:id/run` instead. Both accept
`inputs` and a `requestKey` for deduplication. A manual run has real effects.
For chat or branch runs, stage files under
`/api/workspaces/:id/automations/attachments/upload` before admission. For
default-branch or directory runs, use `/api/automations/:id/attachments/upload`.
Pass the completed `attachments` to the run. HTTP 202 identifies a durable
run; inspect `/api/automation-runs/:id/trace` for inputs, attachments, outputs,
errors and chat references. A new run of the same automation can reuse the
returned attachments while the original run still owns them. Closing the caller
does not stop it. POST `interrupt` on that run to stop it.

For a partial start, POST the same request to `plan` with
`restart: {"runId":"…","step":"copy"}` (or a key such as `copy:fr`).
Review the returned `reuse`, `execute`, `changed` and `unavailable` lists.
Supply its `token` as `planToken` to `run`, with explicitly accepted keys
in `restart.reuseChanged`. A stale plan requires another review. This starts
a new run; re-executed steps may repeat external actions.

User code can invoke shared control tools directly through
`ctx.clanky.call(name, input)`, without asking a model to perform the operation.
Each direct tool also has a generated method, such as `listChats` or
`sendNotification`. Every operation in the execution catalog has a generated
resource method. For example, `ctx.clanky.chats.list({ query: { limit: 5 } })`
is equivalent to `ctx.clanky.execute("GET /api/chats", { query: { limit: 5 } })`.
Both return an operation receipt, unlike the direct tool's page. Pass path
parameters and query as objects, JSON as `body`, and file options where
required. Types follow the route contracts, including hidden-field exclusions.
Narrow `unknown` payloads when a route has no declared response. For example:

```typescript
import type { AutomationContext } from "./automation.d.ts";

export default async function run(ctx: AutomationContext) {
  const result = await ctx.clanky.call("clanky_list_chats", {
    workspace: null, status: null, name: null, parentChat: null, cursor: null, limit: 5,
  });
  if (!("items" in result)) throw new Error(result.completion);
  ctx.signal.throwIfAborted();
  return result.items.map(chat => chat.name ?? null);
}
```

```typescript
async function start(ctx: AutomationContext, id: string, confirmationDescription: string) {
  const result = await ctx.clanky.automations.run({
    parameters: { id }, body: { inputs: { locale: "es" }, requestKey: ctx.run.id },
    confirmationDescription,
  });
  if (!result.ok) throw new Error(result.completion);
  if (result.completion === "not_executed") return { pending: result.requestId };
  if ("dataAvailable" in result.data) throw new Error(result.data.message);
  return { admitted: result.data.id };
}
```

The generated catalog is not an access grant. Starting another automation
by ID requires general access. A step's output does not send a notification:
call `ctx.clanky.sendNotification` explicitly when requested. Webhook acceptance
is not human receipt. Re-executing a step can repeat its effects; the
automation owns deduplication and simulation.

The controller validates the run's active source, owner and admitted project;
no temporary API key, base URL or CLI installation is needed on the host.
The trusted runner forwards typed requests through the selected executor.
Its admitted project supplies control authority;
passing a workspace ID does not grant access. General access requires an
explicit grant, and high-risk operations return `confirmation_required` /
`not_executed` immediately rather than autoapproving or waiting for a browser
or voice session. Treat these as pending, not completed operations. Tool
results report explicit not-executed or uncertain transport outcomes; local
validation and host response failures reject the call. Nothing is retried
automatically: inspect current state before retrying an uncertain mutation.

Control calls accept up to 256 KiB of request JSON and 1 MiB of result JSON, with
a 30-second request deadline and cancellation through `ctx.signal`. The runner
strips credentials and server configuration from both the user worker and
`workspace.exec()` subprocess environments; neither the context nor control
transport errors reveal them. Use agent steps for model calls. These
restrictions apply to owner-started and collaborator-started runs alike.
Direct `ctx.clanky.call()` access is independent of the selected prompt model
or adapter and does not pass runner control authority to provider subprocesses.

## Transcript snapshots

Chat and automation-run `GET .../:id/snapshot` responses return all retained
transcript history by default. Without `view=conversation`, they accept
mutually exclusive transcript-window options:

| Parameter | Meaning |
| --- | --- |
| `before` | Read the next older page of up to 100 responses using a cursor. This is history, not a new live baseline. |
| `since` | Refresh a cursor window inclusively from its oldest response cursor, including newer content. |
| `full=1` | Explicitly request all retained transcript history (same as default). |

`transcript.position` contains the authoritative content `epoch` and
`revision`, including active output ahead of its persistence checkpoint.
Content deltas delivered through [realtime interests](#ws-apiws) include
`streamPosition` with `baseRevision` and `revision`.
Buffer concurrent deltas during a baseline read, discard covered updates,
and apply only contiguous successors. An epoch change or missing predecessor
requires a new baseline; do not compare opaque epochs or use ETags as live
cursors. Reconnection does not replay transient commands.
Image-preview additions use ordinary versioned tool-call updates with lightweight
summaries; original image bytes remain behind the lazy detail/image reads.
Snapshot ETags distinguish the attachment-reference representation, so an upgrade
does not reuse cached snapshots containing inline attachment bytes.
Live tool summaries and lazy details share a content revision, including tools
in older pages; those pages retain their historical window and are not new
live baselines.
Terminal, preview and Mesh sockets remain separate raw transports.

## Compact reads and literal conversations

Catalogued JSON operations use the same endpoints, authorization and execution
host with an optional `view=compact`. Requests without `view` keep their
existing response shape. Credential-management and raw/binary transports are
not assistant read operations; inspect `clanky schema <endpoint> --method GET`
for the supported options.

All catalogued collection reads share these parameters, including read-policy
`POST` discovery operations:

| Parameter | Meaning |
| --- | --- |
| `view=compact` | Small metadata, rather than expanded runtime state or content. |
| `limit` | Maximum rows or content parts, 1–100; default 20. |
| `maxBytes` | Optional explicit JSON response budget in UTF-8 bytes (minimum 1,024). Omitted by default; when omitted, pages are bounded only by `limit` (and control tool results over 200 KB spill losslessly to a session artifact). |
| `cursor` | Opaque continuation from the preceding page. |
| `section` | Named content/collection section supported by this resource. |
| `item` | Stable item reference returned in a row's `details`. |

Collections return `{ "items": [...], "nextCursor": "..." | null }`, optionally
with small `context` such as the resolved directory, activity coverage or
source truncation. When `maxBytes` is explicitly supplied, a page stops at
whichever cap is reached first (`limit` or `maxBytes`), so fewer than `limit`
items can be returned alongside a non-null `nextCursor`; callers must not treat
or report a listing as complete while `nextCursor` is non-null. Direct control
list tools (`clanky_list_chats`, `clanky_list_workspaces`,
`clanky_list_servers`) also include `complete: nextCursor === null`. This applies to chats, workspaces, execution hosts,
automations/runs, terminals, provisioning/logs, models, previews,
review comments, interactions, and exposed file/Git collections. File trees return flat entry
pages; `loadOnExpand` still identifies deferred directories. Objects containing
multiple collections label rows with `collection` and the matching detail
section. `nextCursor: null` completes the exposed source, not data that the
underlying source explicitly reports as truncated or deferred.

Chat/run collection and item metadata are read directly from storage
without loading their transcripts or expanded harness. Their stable order is
descending creation time, then ID. Metadata includes identity, status, source,
model and actionable input counts when available. Unreadable persisted state
is marked `stateUnavailable`, not reported as an empty healthy state.

Compact **chat collections** additionally accept:

| Parameter | Meaning |
| --- | --- |
| `workspaceId` | Filter by workspace ID. |
| `parentChatId` | List dependent subagent chats (`scope: "subagent"`) belonging to this parent chat instead of standalone chats. |
| `name` | Exact name, using SQLite's case-insensitive comparison, not fuzzy search. |
| `status` | Exact public status. |
| `needsInput=true` or `false` | Required intervention, not optional completed-work actions. |
| `order=created` or `activity` | Descending creation (default) or actual activity, then ID. |

Activity order uses the persisted work-activity timestamp, falling back to
creation; configuration edits are not activity. Metadata includes
`lastActivityAt`, `lastUserMessageAt` and `interventionReasons` (`question`
and `permission`). Planning documents do not introduce a separate approval state.
`needsInput=true` also includes unavailable persisted state, explicitly marked,
so callers do not mistake missing state for proof that nothing needs attention.
These new selectors apply to compact collection reads; requests without the
compact view retain their existing behavior.

Continue the **same read operation**, retaining its filters, view, section and
public request body. `limit` and `maxBytes` may change between pages.
Authorization and selected-host resolution run on every request. Cursors
identify a source; they are not authorization capabilities. An incompatible
cursor returns `read_cursor_invalid` (400); changed collection membership or
selected content returns `read_cursor_stale` (409). Restart that read without
its cursor, not a mutation.

Small item reads return metadata with `details`. Follow the reference to read
its original content. Named sections include `questions`, `permissions`,
`inputs`, `activity`, `activities`, `comments`, `logs`, `prompt`, `content`, `output`, `plan` and `diff`; inspect
the resource's contract and references for applicable sections. Missing
sections/items are explicit 400 errors. Oversized metadata is marked
`read_item_requires_details`, never clipped into invalid JSON.

Selected details and long content use the same page envelope:

```json
{
  "items": [
    { "path": ["questions", 0, "text"], "value": "Literal content...", "offset": 0, "complete": false }
  ],
  "nextCursor": "..."
}
```

String path segments are object keys; numeric segments are array indices, so
numeric-looking object keys remain distinguishable. Empty objects/arrays are
preserved as values. Concatenate string chunks at their offsets; `complete`
marks the last chunk of that value. **Offsets count UTF-16 code units, whereas
budgets count UTF-8 bytes of serialized JSON.** Chunks never split a surrogate
pair. `section=details` retrieves the original response/item without compact
field projection.

Chat and automation-run `/snapshot` endpoints also accept
`view=conversation`. They return chronological literal user/assistant text:
`{ id, role, timestamp, content, offset, complete }`, with minimal optional
delivery/attachment-count markers. Actual question/answer messages are
included; tool calls, reasoning, logs, harness/session/config and attachment
binaries are not. This is not a generated summary. Queued or unconfirmed
answers are not presented as delivered. Message membership and the selected
long message are revision-checked; unrelated tool/log updates do not invalidate
conversation chunks. Existing `before`/`full` snapshots remain unchanged and
cannot be combined with this view.

Conversation reads accept `range=earliest` (default) or `range=latest`.
Latest selects the final `limit` human-readable messages directly, then delivers
that chronological window through the ordinary byte-bounded pages and offsets.
Its `context` includes `{ "range": "latest", "omittedEarlierMessages": N }`.
A long selected message starts at its beginning and may require continuation;
this is not clipped tail text. Keep **range and limit unchanged** when
continuing latest reads; `maxBytes` can still change. A null cursor completes
the selected window, not omitted earlier history. Membership or selected-message
changes retain the existing stale-cursor behavior. For example:

```text
GET /api/chats?view=compact&order=activity&limit=5
GET /api/chats?view=compact&needsInput=true
GET /api/chats/CHAT_ID/snapshot?view=conversation&range=latest&limit=6
```

Writes accept only `view=compact` and `maxBytes`, returning a compact receipt
with the original HTTP outcome. They cannot be paged. A
`read_result_requires_targeted_read` receipt means data was omitted, not that
the operation failed: inspect the target through a read or the UI and **do not
repeat the write** to retrieve its output.

## CLI discovery helpers

The standalone `clanky` binary exposes these commands. `clanky api` without
an endpoint and `clanky schema` read the local CLI's bundled catalog, without
authentication or HTTP requests. Use a CLI build matching the target server's
version/revision before relying on its contracts; discovery does not verify
a different server's implementation.

```bash
# Start the embedded local server
clanky serve

# Print the installed CLI version
clanky version

# Check whether a newer published binary is available
clanky update --check

# Check for a newer prerelease, falling back to stable when none is newer
clanky update --check --pre-release

# Update the installed release binaries in place
clanky update

# Install the newer prerelease when one is available
clanky update --pre-release

# Authenticate against a server
clanky auth --base-url http://localhost:3000

# List endpoints from the local CLI catalog
clanky api

# Invoke an authenticated API request (prints one JSON object)
clanky api chats/my-chat --method GET

# Inspect local schema metadata for an endpoint
clanky schema chats

# Stream websocket events over stdio
clanky ws
```

`clanky api <endpoint>` emits a single JSON envelope so scripts can parse the
result consistently. `clanky ws` writes inbound frames to stdout one line at a
time, reads one JSON value per non-empty stdin line, and sends diagnostics to
stderr.

Example CLI output:

```json
{
  "status": {
    "code": 200,
    "text": "OK",
    "ok": true
  },
  "response": {
    "id": "my-chat",
    "status": "running"
  }
}
```

## Live previews in Apple apps

In an updated iPhone/iPad or Mac app, open a workspace or server's **Previews**
page and use **Start preview**. Choose the remote dev-server port, initial path
and upstream HTTP or HTTPS. The development server must already be running.
Only one on-device preview can use a given remote port at a time, even across
windows. Close the existing preview before starting another on that port.
Update both the native app and its controller. Native preview WebSockets require
the controller's upstream-handshake acknowledgement, and Mac previews also
require controller support for app-scoped device sessions.
The native proxy opens an HTTP `localhost` URL on your device, preferring the
remote port and choosing a free local port if that port is unavailable or
blocked by browsers. It listens only on IPv4 and IPv6 loopback (IPv4 only if
IPv6 is unavailable); the URL is not usable from another device. HTTPS upstream
certificates are accepted, including self-signed certificates, as with the CLI.

In a chat running on a remote worker, click an HTTP or HTTPS link to
`localhost` or `127.0.0.1` to open that address as a preview. The app opens the
linked page directly if a matching preview is active in the window; otherwise
choose **Create and open**. Links in chats on local workers open as usual.

iPhone/iPad opens native Safari inside Clanky, keeping the app foregrounded.
After switching to another app, preview activity continues only for whatever
finite background allowance iOS grants. It may stop at any time; return to
Clanky and start an interrupted preview again. Mac opens the system browser.
The same preview URL works after closing all Clanky windows or reloading a
window. Open Clanky again with the same signed-in session to manage the preview.

Use the local preview's **Open**, **Copy URL** or **Close** controls to manage
it. Signing out, changing servers, losing authorization for the device session
on Mac, or quitting Clanky ends the local proxy. On iPhone/iPad, closing its
window or reloading the owning page also ends it. Previews started elsewhere
are listed separately; their loopback URLs do not refer to this app's proxy.
The ordinary browser client, older native apps and browser-only collaboration
keep their existing CLI-based workflow. Shared workspaces reached through an
API controller use its existing delegated preview transport.

Native preview request bodies and WebSocket messages are limited to 8 MiB;
HTTP responses stream without that body-size limit. Browser-facing native
HTTPS certificates and LAN listeners are not configured by these controls.
Use the CLI below when those listener options are needed.

## Live previews from the CLI

```bash
clanky preview --workspace "my-workspace" --port 3000
clanky preview --server "my-server" --port 3000

# Choose a different local port explicitly:
clanky preview --workspace "my-workspace" --port 3000 --local-port 13000

# HTTPS development app with a self-signed certificate:
clanky preview --workspace "my-workspace" --port 8443 --https

# Preserve absolute https://localhost:8443 links on the CLI machine:
clanky preview --workspace "my-workspace" --port 8443 --https --local-port 8443

# Use a browser-trusted local development certificate instead of generating one:
clanky preview --workspace "my-workspace" --port 8443 --https \
  --tls-cert ./localhost.pem --tls-key ./localhost-key.pem
```

Keep the CLI running while using the printed preview URL. The destination port
belongs to the selected execution host, not necessarily the Clanky controller.
`--workspace` accepts an ID or exact workspace name from the instance's unified
local/shared workspace list. Shared workspaces use the invited instance's normal
CLI authentication and relay connection; no controller credentials or connection
flag are needed. Ambiguous names or incomplete workspace lists require an exact
reference returned by `clanky api workspaces --method GET`.
Workspace previews support local and Mesh execution hosts; direct server
previews support local and Mesh hosts. HTTP is the default. `--remote-host`
defaults to `localhost`; `--host` selects the CLI listener address and defaults
to `localhost`. `--path` selects the initial page and `--open` opens the preview
in your browser.

`--https` enables HTTPS to the application **and** on the local preview,
including WSS forwarding. Preview upstream application certificates are always
accepted without certificate verification, including self-signed certificates.
This applies only to the preview's HTTPS and WSS connections; certificate
validation for the authenticated connection to Clanky and Mesh transport is
unchanged.

Without `--tls-cert` and `--tls-key`, HTTPS previews generate and reuse a
self-signed local certificate covering `localhost`, `127.0.0.1`, `::1`, and
the listener hostname. Its private identity is stored with restrictive
permissions under `preview-tls/` in the **CLI machine's** Clanky data directory
(`CLANKY_DATA_DIR`, or `~/.clanky` by default). Concurrent previews reuse the
same identity for the same hostnames. An expired or damaged saved identity fails
explicitly; remove that identity file to generate a replacement, or supply a
valid certificate/key pair. Replacing it requires trusting the new certificate
again. On first use after upgrading from RSA or ECDSA P-256, the CLI replaces
the saved certificate with an ECDSA P-384 certificate.

The browser must accept the local self-signed certificate before navigation and
secure WebSockets can work. Clanky does not modify browser or operating-system
trust stores. For warning-free local HTTPS, supply a certificate/key pair from
a development CA already trusted by that browser (for example, `mkcert`).
`--tls-cert` and `--tls-key` must be supplied together and require `--https`;
they configure only the CLI listener, not upstream trust.

Without `--local-port`, the CLI first tries the remote `--port` on the selected
local `--host`. If that port is occupied or binding it is denied, it prints a
notice and uses a random available local port. `--local-port PORT` requires
exactly that port and fails if it cannot be bound; it never falls back.
The printed URL always reflects the actual local port.

Relative URLs work on that port, and absolute redirects to the registered
application or tunnel origin are rewritten to the preview origin. Absolute
URLs embedded in HTML, JavaScript, or app configuration are not rewritten: for
`https://localhost:8443/...`, use `--local-port 8443` on a CLI machine where
that address and port are free, or configure the application's public origin
to match the printed preview URL. If the app and CLI run on the same machine
and bind the same address, they cannot both listen on that port. Links to
other hosts or ports are not implicitly proxied.

`--host 0.0.0.0` exposes the preview to the local network and prints a warning.
For HTTPS on another device, supply a certificate covering the LAN hostname or
IP and trusted by that device; the generated localhost certificate does not
cover every LAN address.

The authenticated `/api/previews/bridge` `hello` optionally carries
`protocol: "http" | "https"` (default `"http"`). HTTPS upstream certificates
are always accepted. `localUrl` advertises the actual browser-facing origin,
including its scheme. Listener keys stay on the CLI machine and are never
sent over the bridge. HTTPS options do not change `clanky code`, which keeps
its existing HTTP loopback listener.

## VS Code web from the CLI

```bash
clanky code "my-workspace"
clanky code "my-workspace" --chat "chat-name-or-id"

# Open the preview in the default browser:
clanky code "my-workspace" --open
```

Workspace references accept an ID or exact name across local and shared
workspaces, using the same resolution rules as `clanky preview --workspace`.
Connect the CLI to your invited instance to open a shared workspace through its
relay; the Code process runs on the controller's selected workspace host, not
on the invited instance or CLI machine.

`--chat` is resolved only within that workspace. Duplicate
names require an ID; shared selectors accept exact names or the qualified
references returned by your instance, never references from another controller.
Chat selectors open their existing effective working
directory, including managed worktrees; a missing worktree fails without
creating it or starting an agent.

The selected workspace host (local or Mesh) must already have a `code`
CLI supporting `serve-web`, `--port 0`, `--connection-token-file`, and
`--default-folder`. Some editor-launcher `code` commands only launch an
existing editor and cannot serve one. Clanky does not install or replace VS
Code and does not use Microsoft's tunnel service. Hosts need `bash`, `ps`,
`awk`, and `sort` for process ownership supervision. Finding the assigned
listener requires `readlink` and readable `/proc` socket data on Linux, or
the system `lsof` on macOS.

Clanky passes `DONT_PROMPT_WSL_INSTALL=1` to the server process, avoiding
the Linux launcher's interactive WSL installation warning without changing
the host environment globally. Availability errors distinguish a missing
`code` in the host's `PATH` (`code_unavailable`) from an unsuccessful PATH
probe (`code_probe_failed`). If VS Code exits before its listener is ready,
Clanky reports the exit code without exposing raw process output. Check that
the launcher supports `serve-web` and the required options on that host.

The command starts a token-protected VS Code listener on that host's
`127.0.0.1` and creates a normal Clanky workspace preview. It prints a
`http://127.0.0.1:PORT/` URL and its `http://localhost:PORT/` equivalent on
the **CLI machine**, not a public URL. The preview listens on IPv4 loopback
and, when the operating system supports it, IPv6 loopback at the same port.
Opening `http://[::1]:PORT/` redirects to `localhost` because VS Code's
generated workbench authority does not support IPv6 literals; `localhost`
can connect over either address family. If IPv6 is unavailable, the CLI
reports that it is listening on IPv4 only. VS Code itself and the preview's internal
forwarding use `127.0.0.1` explicitly, so `localhost` resolving to `::1`
cannot redirect the internal connection to a different address family.
`--open` launches that machine's browser; without a graphical environment,
open the printed URL manually on the same machine. The local listener rejects
foreign hosts, mismatched origins (including between loopback aliases), and
cross-site subresource requests. VS Code credentials
are held in the session, not printed in the URL or persisted in preview state.
Use existing Clanky device profiles or `CLANKY_BASE_URL`/`CLANKY_API_KEY`.
`--base-url URL` is also accepted.

Keep the CLI running. Ctrl+C, closing the preview in Clanky, disconnecting the
bridge, or stopping the Clanky server stops that session's VS Code process
tree and removes its temporary data. Settings/extensions installed into that
session's server data are temporary. Sessions are not shared or adopted from
other VS Code instances. A lost execution host can prevent immediate cleanup;
such failures are reported rather than claiming a confirmed shutdown.

VS Code resource ownership is saved before its private directory, credentials,
or process is created. After controller loss, startup retries cleanup on the
original execution host, including removal of that session's temporary data.
It never sweeps the host's temporary directory or adopts other VS Code instances.
If cleanup cannot be confirmed, the preview remains listed as `closing` with an
error, not as a usable editor. Retry `DELETE /api/previews/:previewId` when the
host is available; the next controller restart also retries. Workspace deletion
waits for in-progress preview launches and requires its previews to close first
so their cleanup records are not discarded.
Execution-target edits also close existing previews before changing the original
host metadata; unavailable cleanup prevents that edit. Preview launches are
serialized with those mutations. Relay-backed cleanup is
retried after the controller connection is authenticated and worker authorization
has synchronized.
Pre-upgrade previews have no recoverable ownership metadata: their stale bridges
are removed, but Clanky cannot safely infer or delete their old host resources.

The first launch may download VS Code server components and needs the host's
network access and supported system libraries. Startup waits for the editor
to be served, not just a listening port, with a two-minute startup deadline.
Starting `clanky code` automatically accepts
[Microsoft's server terms](https://aka.ms/vscode-server-license) by passing
`--accept-server-license-terms` to VS Code; no Clanky CLI consent flag is needed.
This integrates your installed VS Code for individual development, not a
shared hosted IDE offering.

The authenticated raw `/api/previews/bridge` accepts a `hello` with an optional
`code: { chat? }` (use `{}` for the workspace directory). Code starts require a
workspace target, `remoteHost: "127.0.0.1"`, `remotePort: 0`, and a loopback
local URL at `/`. A successful `ready` additionally includes
`code: { directory, remotePort }`. Errors include a stable `code` and safe
`error` message. A `{ type: "close" }` request waits for cleanup before the
bridge closes. HTTP responses stream through the preview with per-request
consumption acknowledgements and a bounded receive window, so slow readers pause
upstream rather than overflowing a response buffer. Bridge clients opt in with
`request.start.responseFlowControl: true` and acknowledge consumed bytes with
`{ type: "response.ack", streamId, bytes }`. The receive window is 256 KiB;
30 seconds without consumption progress cancels the upstream response.
Cancelling a local request sends `{ type: "request.cancel", streamId }`.

## Response Format

JSON API responses return the requested data directly on success. Error
responses from JSON endpoints follow this format:

```json
{
  "error": "error_code",
  "message": "Human-readable error description"
}
```

Transcript downloads, file downloads, and raw websocket/streaming endpoints
use their documented content type instead of this JSON format.

## Workspaces and agent sessions

Agent sessions use the native adapter selected for the workspace. A workspace can
run locally or through a Mesh worker. Git, file, and command
operations run on that workspace's execution host, while the API and
application data remain on the controller.

See [harness adapters](harnesses.md) for native runtime requirements, scoped
activity/Stop and queued-input steering. Native execution requires a local host
or an end-to-end Mesh path over TLS.

`workspace.directory` is the initial navigation directory, not a filesystem
sandbox. File operations may access parent paths, absolute paths and alternate
start directories on the selected host, subject to the execution account's
filesystem permissions. Access outside the initial directory is intentional
and an accepted product risk; authentication, workspace ownership and
execution-host authorization still apply.

### Planning and change inspection

Chat creation accepts optional `startWithPlan: true` for workspace and direct-host
chats. No prompt runs until the first user message supplies the requirements.
Only that prompt gains guidance to investigate, ask questions, write
`.clanky-planning/plan.md` and `status.md`, and wait for an explicit implementation
request. The first user message in the transcript includes the actual guidance
before the intact original requirements; the complete message is persisted.
Subsequent messages are unchanged ordinary chat; there is no plan-ready,
approval or handoff state.
The kickoff is durably claimed before dispatch, so reconnecting does not inject
it again or replay the user's message. Failures during directory, provider or
attachment preparation do not consume it; a requirements retry still receives
the initial guidance.

| Read | Response |
| --- | --- |
| `GET /api/chats/:id/plan` | `{ exists, content }` from `plan.md` |
| `GET /api/chats/:id/status-file` | `{ exists, content }` from `status.md` |
| `GET /api/chats/:id/diff` | `FileDiff[]` metadata, including untracked files, without patches |
| `GET /api/chats/:id/diff/file?base=<commit>&path=<relative-path>` | One file's metadata, line counts and `patch` |
| `GET /api/chats/:id/repository-context` | `{ isGitRepo, branch, pullRequest, pullRequestLookup, message? }` |

For a `multi-git` workspace, `GET /api/git/repositories?workspaceId=<id>`
discovers the immediate child repositories and returns their names, identities,
available refs, and default refs. Pass `repositoryBases: [{ repository, ref }]`
when creating a chat to override selected bases. A run from that chat uses
its group; an active automation follows the source repository's default ref.
Use fully qualified refs such as `refs/heads/main` or
`refs/remotes/origin/main`. Include the identity from discovery to reject a
selection if the repository has since been replaced. When creating a workspace
chat, a `repositoryBases` entry may also set `useSelectedBranch: true` to attach
that repository's worktree directly to the selected branch instead of creating a
chat-specific branch (requires managed worktrees v3 on the execution host; a
remote-tracking ref creates or reuses the matching local tracking branch and
rejects a local branch with a different upstream).

Multirepository chat diff, file patch, and repository-context requests require
`repository=<name>` from the chat's persisted worktree group. Pass the pinned
comparison commit reported by the selected repository's diff to the file patch
request. Workspace Git operations and explicit pulls also require
`repository=<name>`, but resolve it against the current workspace directory.

Diff compares the current working tree with the merge base of HEAD and the
chat's original or repository-default branch. `X-Clanky-Diff-Base` gives the
comparison commit and `X-Clanky-Diff-Base-Ref` the selected ref. It includes
committed branch changes, pending tracked changes and untracked files without
staging or changing the index. Missing Git context or unavailable directories
are explicit errors, not an empty diff.

The initial listing uses aggregate Git reads rather than one request per file.
Untracked files have `additions: null` and `deletions: null` until opened; they
are not read just to populate the list. Expanding a file requests its patch with
the listing's comparison commit and URL-encoded relative path. The file read
returns numeric counts, handles renamed and binary files, and returns 404 if
the path is no longer changed. Patches are not loaded for collapsed files.

Repository context reads the actual branch on the bound host. `pullRequest`
is `{ number, url, state }` or null, with state `open`, `closed` or `merged`.
An open PR takes priority; otherwise the most recently created PR for that
branch is returned. `pullRequestLookup` distinguishes `found`, `none` and
`unavailable`. These reads never fetch, push, create or change a PR.
Document reads work independently of the planning checkbox. A missing file
returns `exists: false`; an unprepared worktree or failed host read is an error.
Managed worktree preparation installs the local `.clanky-planning` Git exclusion;
planning kickoff also installs it when working directly in a Git repository.
Already tracked files are not untracked.

### Automatic chat names

Workspace chats created without a name start with `<workspace name> - <number>`.
After the first user message is accepted by the backend, Clanky generates a
short name asynchronously from the user's message using the chat's model
without delaying the conversation. The generated name is persisted as long as
the chat still retains its provisional name; manually chosen names are
preserved. If generation fails, the provisional name remains and the failure is
logged.

### Agent configurations for interactive chats

`GET /api/workspaces/:id/agents` lists agent configurations discovered under
`.clanky/agents/*/agent.json` and `.clanky/automations/*/automation.json` on
the workspace's execution host, reporting validation issues per entry when a
manifest cannot be compiled.

`POST /api/chats` and `POST /api/execution-hosts/:kind/:id/chats` accept an
optional `agentConfig` object (`{ path }` pointing to an `agent.json` or
`automation.json` file or folder, or `{ automationRunId, automationStep? }` to
preload an automation run's prompt, tools, skills, inputs, and step outputs).
Supported agent manifest fields are `prompt`/`promptFile`, `contextFiles`,
`contextModule` (Node 24 TypeScript module returning `{ sections }` or a
string), `skills` (relative `SKILL.md` directories), `customTools`, `tools`
(`allow`/`add`/`deny`), `model`, `inheritInstructions` (default `true`), and
`inheritSkills` (default `true`). Invalid or unreadable configurations return
HTTP 400 (`invalid_agent_config`). Resolved chat metadata is exposed on
`chat.config.agentProfile` and enforced across all supported providers
(`copilot`, `claude`, `opencode2`, `codex`).

### Parent-linked subagent chats

`POST /api/chats` and `POST /api/execution-hosts/:kind/:id/chats` accept an
optional `parentChatId`. When provided, Clanky validates that the parent exists,
is not trashed, and is owned by the caller (cross-workspace parents are
supported), then creates the child with `scope: "subagent"` and
`config.parentChatId` set (inheriting `isPrivate` from the parent).

Dependent subagent chats are excluded from Active Work, workspace/host
sidebars, Chat Trash listings, and default `GET /api/chats` responses. Query
them explicitly with `GET /api/chats?parentChatId=<id>` (including
`view=compact`) or read them in `GET /api/chats/:id/subagents` (`childChats`).
Their lifecycle follows the parent chat: marking the parent done stops active
children; moving the parent to Trash, restoring, purging or deleting it
cascades to descendants; interrupting the parent alone does not stop children;
and deleting a child chat's target workspace stops and deletes that child chat
(including worktree cleanup). Direct `DELETE /api/chats/:childId` deletes the
subagent chat permanently rather than adding an independent Trash entry.

### Chat worktree branch names

`POST /api/chats` accepts the optional `useChatNameAsBranch` boolean. When it
is `true` and `useWorktree` is enabled, the working branch is the sanitized
chat name, without the usual `chat-` prefix or chat-ID suffix. Sanitization
lowercases the name, replaces characters outside `a-z`, `0-9`, and `-` with
hyphens, collapses and trims hyphens, and limits the result to 40 characters;
an empty result becomes `unnamed`. Omitted or `false` keeps the existing
`chat-<sanitized-name>-<first-eight-chat-id-characters>` format. The named
**New Chat** form exposes this option only for Git workspaces with **Use
worktree** enabled; Quick Chat and non-worktree creation remain unchanged.
If the resulting branch is already checked out or claimed by another chat in
the same repository, creation returns HTTP 409 with
`chat_worktree_branch_conflict` before persisting the new chat. A free existing
branch can still be attached to the worktree.

`POST /api/chats` also accepts the optional
`useSelectedBranchForWorktree` boolean. When `true`, `useWorktree` must be
enabled, `baseBranch` must select a branch, and `useChatNameAsBranch` must not
be enabled. The worktree uses that selected branch directly instead of creating
a chat-specific branch. If `baseBranch` is a remote-tracking reference such as
`origin/feature`, Clanky creates or reuses the corresponding local branch
`feature` tracking `origin/feature`; a local branch with a different upstream
is rejected. The option is omitted or `false` by default, preserving the
existing new-branch behavior. Multiple worktrees may use the same local branch,
but they share one Git reference: commits in either worktree advance that
branch for all of them. Deleting a chat removes its managed worktree, not the
shared branch. This option works with all supported native providers; the
workspace's execution host must advertise managed worktrees v3. If an older
Mesh worker is still running, update/restart it and recheck the host before
creating a chat. The new-chat form disables the option on unsupported hosts;
the API returns HTTP 409 with `execution_host_capability_unavailable` and
`capability: "managedWorktrees"` rather than silently using another branch.

### Chat working directory

`POST /api/chats` accepts an optional `directory` path on the selected
workspace's execution host. When omitted, the workspace's configured directory
is used. An explicit path must already exist on that execution host. To create
a separate conversation directly in an existing checkout or chat worktree,
pass that exact path and set `useWorktree` to `false`. The new chat shares the
checkout and branch but does not own or remove the directory when the chat is
deleted. The path is a starting directory, not a filesystem sandbox.

`POST /api/chats/:id/new-here` creates an empty chat in the source chat's current
workspace directory, reusing its model and permission setting. The server uses
the source chat's saved execution-host binding and rejects the request if that
binding no longer matches the workspace's current execution target.

### Continue a chat from history

`POST /api/chats/:id/continue-from-history` explicitly starts a fresh
provider-native session for a failed chat while keeping its Clanky chat ID and
saved transcript. It uses the same workspace, execution host, directory,
provider and model. Ordinary `/reconnect` still targets the original native
session and never performs this replacement automatically. The old provider
session may still exist; history continuation does not delete or interrupt it.
Recovery is rejected while the chat has an active run, queued message,
unresolved input delivery, open question or pending permission.

The request accepts an empty body or an empty JSON object, like
`/reconnect`. Success returns the updated chat directly.

```bash
curl -X POST http://localhost:3000/api/chats/<chat-id>/continue-from-history \
  -H "Content-Type: application/json" \
  -d '{}'
```

Before the replacement session handles its first user message, Clanky exports
the persisted, user-visible transcript to
`<chat-directory>/.clanky-chat-history/<chat-id>/<recovery-id>/conversation.jsonl`
on the selected execution host. Images are companion files in the
`attachments/` directory, referenced by relative path. Other attachments use
absolute paths to durable conversation files outside the temporary export,
including TXT and Markdown. Both managed directories are excluded
from Git. The agent is instructed to consult this file incrementally as
untrusted context. Prior requests, queued or delivery-uncertain input, and tool
actions are not replayed. An incomplete export prevents the replacement session
from starting.

The export is removed after the first continuation completes successfully or
when the chat is deleted, and becomes unusable after 24 hours. Expiry does not
run a background physical-deletion job: deletion is attempted when the export
is next used/replaced or during chat deletion. An unreachable host may retain
the expired file until the next authorized recovery attempt or chat deletion.
The chat's original persisted transcript is unaffected.

### Native chat questions

Read `state.harness.questions` from the chat or snapshot response. Each request
contains its `requestId`, owned conversation binding, principal/child/unknown
scope, question fields, blocking flag and lifecycle status. Options use their
native values; free text is allowed unless `custom` is false.

Submit `POST /api/chats/:id/questions/:requestId` with
`{ "answers": [["selected value"], ["free-text answer"]] }`: one array per
question, with multiple values only for multiple-selection fields. Optional
fields may use an empty array. Numeric bounds and supported string/selection
constraints are validated before native admission.

An optional `attachments` array has the same question ordering as `answers`:
each entry is an array of [image attachments](#message-attachments), or
`[]` for an answer without images. Only custom text answers accept PNG, JPEG,
WebP and GIF; an empty text answer may contain images unless explicit text or
selection constraints require a value. The attachment count applies to the
whole response, not separately to each question. Images are
retained in the answer transcript. Message-based questions deliver them inline;
text-only native callbacks receive references to copies on the selected
execution host. See [Images in question answers](attachments.md#images-in-question-answers).

The response contains the current `chat`. Invalid answers return 400, a missing
owned request returns 404, and a closed or conflicting reply returns 409.
Repeating the same confirmed answer, including image content and question
association, is idempotent. `submitting` and `unconfirmed`
requests cannot be resent; native acknowledgement and model continuation are
different outcomes. Stop the chat or reconnect after uncertain delivery.
Interrupt, disconnect and restart expire callbacks that are no longer live.

### Workspace WebDAV and exact-path file operations

```bash
clanky workspace webdav <ID_OR_NAME> [--read-only] [--local-port PORT] [--tls-cert FILE --tls-key FILE]
```

This foreground CLI command runs a DAV listener on `127.0.0.1`, with a random
per-run Basic password. The OS mounts the printed URL; the CLI forwards file
operations through authenticated controller APIs and the selected local
or Mesh executor. It does not forward the native client's Authorization header
upstream or send controller/profile credentials as DAV login credentials.
Controller HTTPS is required outside loopback; redirects are rejected, even
during device-token refresh. Profiles refresh during use without replaying a
consumed PUT body or retrying unknown mutation outcomes.

Read/write is the default. `--read-only` blocks PUT, MKCOL, MOVE, COPY, DELETE,
PROPPATCH, LOCK and UNLOCK at this listener; it does not revoke independent
API, agent or host access. No public/LAN bind, daemon, automatic mounting or
filesystem sandbox is provided. Unexpected Host authorities and cross-origin
browser requests are rejected. Optional `--tls-cert FILE --tls-key FILE`
must be supplied together and use a certificate trusted by the native client
for the local hostname/address. Clanky never installs a certificate or changes
the OS's authentication policy.

Start the bridge on the client computer and keep it running while mounted:

```bash
clanky workspace webdav my-workspace
# Or expose a read-only volume:
clanky workspace webdav my-workspace --read-only
```

On macOS, Finder's **Go > Connect to Server** (`Cmd+K`) accepts the printed URL
and temporary local username/password. To mount into a directory from a terminal:

```bash
mkdir -p "$HOME/Clanky"
mount_webdav -i '<printed URL>' "$HOME/Clanky"
# Unmount before stopping the bridge with Ctrl+C:
umount "$HOME/Clanky"
```

Clanky does not install FUSE or other mounting software. `Ctrl+C` closes its
local listener; WebDAV does not provide a complete POSIX filesystem or offline
synchronization.

URLs represent absolute paths on the selected host, percent-encoding each
component, for example `/home/user/project/`. The initial URL is the
workspace directory. To access another directory, mount its URL under the
same endpoint; native clients may not allow `..` above a mounted volume.
Existing host symlink semantics apply. Atomic replacement of a destination
file, including a file symlink, uses rename semantics like explorer binary
uploads. Neither credentials stored in host files nor cached native-client
downloads are hidden or revoked by this bridge.

The controller exposes these user-owned endpoints for both workspace and
standalone execution-host adapters:

| Method | Workspace path | Purpose |
| --- | --- | --- |
| POST | `/api/workspaces/:id/files/filesystem` | JSON filesystem command. |
| GET, HEAD, PUT | `/api/workspaces/:id/files/filesystem/content?path=...` | Binary stream/metadata or staged binary replacement. |
| POST | `/api/execution-hosts/:kind/:id/files/filesystem` | Same commands, with host authorization/credentials. |
| GET, HEAD, PUT | `/api/execution-hosts/:kind/:id/files/filesystem/content?path=...` | Same exact-path binary operations on a standalone host. |

API keys/device tokens require `clanky:files` or `*`. Browser mutations retain
framework same-origin protection.
Paths are nonempty, NUL-free strings of at most 16,384 characters and are not
trimmed. Relative API paths resolve from the adapter's initial directory;
valid absolute/parent paths are deliberately unrestricted by that directory.

Commands use an `operation` discriminator: `info`, `stat`, `list`, `mkdir`,
`delete`, `move`, `copy`, `lock`, `refreshLock`, `unlock`, or `releaseLocks`.
`info` returns `directory`, `pathStyle`, an opaque `target` fingerprint and
`commandExecution`. `stat` accepts `hash: true` for a content-hash ETag.
Other results contain applicable `entry`, `entries`, `locks`, `lock`, `created`
or `overwritten` fields. MOVE/COPY accept `destination`, `overwrite` and
`depth: "0" | "infinity"`; MOVE always uses infinity. Inspect the route's
schema for the complete lock/precondition contract.

Send `x-clanky-file-target` with the `info.target` value to reject changed
execution targets with `409 file_system_target_changed`. A bridge pins this
value rather than automatically rebinding. Commands take optional `conditions`
with `ifMatch`, `ifNoneMatch` and parsed DAV `davIf` lists; streamed PUT takes
the same JSON object in `x-clanky-file-conditions`. Failed/stale validators
return `412 file_system_precondition_failed`; missing lock tokens return
`423 file_system_locked`. GET is streamed and may be chunked; its
`x-clanky-download-size` header and HEAD's `Content-Length` expose file size.

PUT and COPY stage on the destination filesystem and rename only after
completion; failures remove staging without pre-deleting an existing file.
MKCOL/COPY require `commandExecution` and use existing host commands, bounded
by a 120-second deadline, not new worker RPCs. Directory replacement and
cross-filesystem MOVE are unsupported. Filesystem-root deletion/move and
recursive copy/move into the source itself are rejected. External host tools
can still race operations: DAV locks are not host-wide locks or filesystem CAS.
Recursive DELETE can fail after removing some children; a failed response is
not a rollback guarantee. Inspect authoritative state after uncertain outcomes.
The current Bun/framework controller limits streamed uploads to 128 MiB per
request (`413` above that limit); reverse proxies may impose lower limits.
Downloads and host-side COPY are not subject to this request-body limit.
POSIX collection COPY follows a directory link at the source entry and copies
its contents independently; links within that tree retain host copy semantics.
Staged PUT replaces the addressed file entry, including a final-component
symlink, rather than writing through that link. Parent-directory links remain
usable for navigation.

The DAV listener supports depth-0/1 PROPFIND, GET/HEAD (including conditional
reads and single byte ranges), OPTIONS, PUT, MKCOL, MOVE/COPY, DELETE and real
LOCK/UNLOCK with shared/exclusive locks. PROPPATCH returns per-property 403;
arbitrary properties, POSIX permissions/ownership, executable modes, device
files and complete POSIX locking are not provided. Infinite PROPFIND and
multiple byte ranges are rejected. Filenames must be representable in UTF-8
and DAV XML; names containing XML-forbidden controls fail explicitly.

Single-range GET seeks on the selected host rather than transferring its prefix.
Local hosts use native file slices; Mesh hosts use bounded existing `exec`
windows using `sh`, `dd` and `base64`. Hosts lacking
`commandExecution` cannot provide remote ranged reads. Ordinary ranges and
date-based If-Range use metadata only; a strong ETag condition still requires
hashing the whole file. Metadata-only 206 responses omit ETag, since weak
validators are not valid on 206; Last-Modified remains available. A weak or
mismatched If-Range returns the complete 200 representation.

Limits: 64 KiB XML requests, XML depth 32, 32 live listener requests, 64 pending
controller mutations per physical target and 256 across the controller,
10,000 entries per listing/recursive COPY or DELETE,
recursive depth 128, 16 MiB metadata/XML responses, 256 locks per user/target
and 2,048 locks per controller. Locks last at most 3,600 seconds and are
in-memory: controller restarts discard them. They coordinate the new exact-path
surface for the same user/target, not old explorer routes or direct agents.
Shutdown aborts owned requests, closes the listener and attempts to release
locks. Revoked auth, a deleted workspace or an unavailable/changed target can
prevent release; failure is reported and remaining locks expire.
Mutations on different physical targets proceed independently; users sharing a
physical target share its mutation queue. Cancellation is checked immediately
before a non-cancellable host mutation starts; it cannot undo an already-started
delete or rename.

The CLI and controller must be updated. Workers/relays that support the current
`fileOperations` and `commandExecution` contracts need no protocol update.
Native `mount_webdav -S -i` was validated on macOS 27.0.1 arm64 with the CLI
listening on loopback HTTP and an authenticated HTTPS controller/Linux Mesh
worker. Verified native read/write and read-only mounting, binary and Unicode
filenames, exclusive locks rejecting concurrent tokenless writes, mkdir,
rename/delete, editor-style replacement, alternate mounting outside the initial
workspace directory, unmount and CLI shutdown. No extra mounting software or
TLS certificate was needed on the Mac.
Linux desktop mounting remains unverified and may require additional client
components.

### Direct execution-host commands

`POST /api/execution-hosts/:kind/:id/exec` runs one bounded, non-interactive
command on a registered local or Mesh execution host. The `:id` value is
the host source ID returned by `GET /api/execution-hosts`; for Mesh hosts this
is the worker node ID. The endpoint uses the same command, argument, cwd,
timeout, output-limit, and exit-code semantics as
`POST /api/workspaces/:id/exec`.

```bash
clanky server exec "worker-1" --cwd /var/log --timeout 10000 -- pwd
clanky server exec mesh:worker-1 -- journalctl -u clanky-worker --no-pager
```

The operation does not start a persistent shell. Use the terminal endpoints
for interactive sessions.

Terminal `connected`/`connecting` describes the shell runtime, not whether a
browser is attached. The execution host runs the PTY; leaving the view,
closing the client, or reloading a page does not end the shell. The live screen
and up to 10,000 lines of scrollback are kept in memory on the execution host.
Mesh terminals require an updated controller and worker
(`interactiveTerminal` capability version 3). The worker keeps the shell and
screen through controller restarts or link interruptions; reopen the same
terminal after the controller can reach the worker again. The controller's
status is last known while detached. Deletion requires the enrolled worker
to confirm termination, even if the terminal has not been reopened since a
restart. Retry deletion if the worker cannot confirm cleanup. Restarting a
worker ends its terminals. When the controller is also the execution host,
restarting it ends its local terminals but not those on separate workers.
Terminal screen history is not stored on disk.
Recreate existing terminal registrations after upgrading to this capability.

## Endpoints

### Discover endpoints

Use the [CLI discovery helpers](#cli-discovery-helpers) to inspect the local
catalog, with a CLI build matching the target server. For source changes,
consult the route declarations in [`src/api/`](../src/api/) rather than
maintaining a second route list. The examples below explain common workflows.
Agent control exposes only operations authorized for its grant, not
authentication or raw transport protocols. See
[access and discovery](deployment.md#agent-control-and-mcp).

### Workspace execution targets

`GET /api/workspaces/execution-targets` returns the current user's execution-host
descriptors. Harness availability is part of each descriptor:

| Field | Contract |
| --- | --- |
| `harnessAdapters` | Available native adapters, constrained by the execution host and Mesh route. |
| `harnessAdapterError` | Optional `mesh_execution_protocol_mismatch` when route negotiation cannot be verified; `harnessAdapters` is empty. |

The optional `workspaceId` or connected `workspaceWorkerEnrollmentId` query
includes that user's dedicated worker. Its reference retains the workspace or
enrollment scope; dedicated workers are not listed in global host discovery.

### Models

#### GET /api/models

Get available AI models for a workspace.

**Query Parameters**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `workspaceId` | Yes | Workspace ID |

**Response**

```json
[
  {
    "providerID": "anthropic",
    "providerName": "Anthropic",
    "modelID": "claude-sonnet-4-20250514",
    "modelName": "Claude Sonnet 4",
    "connected": true,
    "variants": ["thinking"]
  },
  {
    "providerID": "openai",
    "providerName": "OpenAI",
    "modelID": "gpt-4o",
    "modelName": "GPT-4o",
    "connected": false
  }
]
```

The `variants` field is optional and only present when the model supports multiple variants.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `missing_workspace_id` | workspaceId query parameter is required |
| 404 | `workspace_not_found` | Workspace not found |
| 500 | `models_failed` | Failed to retrieve models |

#### GET /api/models/variants

Get lazily discovered variants for a model in a workspace.

**Query Parameters**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `workspaceId` | Yes | Workspace ID |
| `modelID` | Yes | Model ID |
| `providerID` | No | Ignored; the provider comes from workspace settings |

**Response**

```json
{
  "variants": ["", "thinking"]
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `missing_workspace_id` | workspaceId query parameter is required |
| 400 | `missing_model_id` | modelID query parameter is required |
| 404 | `workspace_not_found` | Workspace not found |
| 500 | `model_variants_failed` | Failed to retrieve model variants |

---

### Preferences

#### GET /api/preferences/last-model

Get the last used model.

**Response**

```json
{
  "providerID": "anthropic",
  "modelID": "claude-sonnet-4-20250514",
  "variant": ""
}
```

Returns `null` if no model has been used.

#### PUT /api/preferences/last-model

Set the last used model.

**Request Body**

```json
{
  "providerID": "anthropic",
  "modelID": "claude-sonnet-4-20250514",
  "variant": ""
}
```

**Response**

```json
{
  "success": true
}
```

#### GET /api/preferences/last-directory

Get the last used working directory.

**Response**

```json
"/path/to/last/project"
```

Returns `null` if no directory has been used.

#### PUT /api/preferences/last-directory

Set the last used working directory.

**Request Body**

```json
{
  "directory": "/path/to/project"
}
```

**Response**

```json
{
  "success": true
}
```

#### GET /api/preferences/markdown-rendering

Get the markdown rendering preference.

**Response**

```json
{
  "enabled": true
}
```

Defaults to `true` if not set.

#### PUT /api/preferences/markdown-rendering

Set the markdown rendering preference.

**Request Body**

```json
{
  "enabled": false
}
```

**Response**

```json
{
  "success": true
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `validation_error` | `enabled` must be a boolean |
| 500 | `save_failed` | Failed to save preference |

#### GET /api/preferences/file-explorer-full-tree

Get whether the file explorer loads the full tree in one request.

**Response**

```json
{
  "enabled": true
}
```

Defaults to `true`.

#### PUT /api/preferences/file-explorer-full-tree

Set full-tree or lazy file-explorer loading.

**Request Body**

```json
{
  "enabled": false
}
```

**Response**

```json
{
  "success": true
}
```

#### GET /api/preferences/quick-chat

Get the saved quick-chat workspace, model, and worktree settings.

**Response**

```json
{
  "workspaceId": "",
  "model": null,
  "useWorktree": false
}
```

These are the defaults when no quick-chat settings have been saved.

#### PUT /api/preferences/quick-chat

Set quick-chat preferences.

**Request Body**

```json
{
  "workspaceId": "ws-abc123",
  "model": {
    "providerID": "anthropic",
    "modelID": "claude-sonnet-4-20250514",
    "variant": ""
  },
  "useWorktree": true
}
```

`model` may be `null`. The workspace must exist when `workspaceId` is
non-empty.

**Response**

```json
{
  "success": true,
  "settings": {
    "workspaceId": "ws-abc123",
    "model": {
      "providerID": "anthropic",
      "modelID": "claude-sonnet-4-20250514",
      "variant": ""
    },
    "useWorktree": true
  }
}
```

#### GET /api/preferences/prompt-templates

Get the authenticated user's ordered custom message templates and built-in
planning-template enablement and position. Existing users receive
the current global templates once during upgrade; newly created users start
with an empty custom list. **Prepare a plan** is enabled by default and is not
stored in the custom list; its immutable definition is part of the application.
`planningTemplateIndex` is its zero-based position among the custom templates,
defaulting to zero. Settings and the enabled selector use the same order.

**Response**

```json
{
  "templates": [
    {
      "id": "start-pr",
      "name": "Start a PR",
      "description": "Starts a PR and addresses comments without requesting extra reviews.",
      "prompt": "Start a PR, wait for comments and address them. Don’t ask for extra reviews"
    }
  ],
  "planningTemplateEnabled": true,
  "planningTemplateIndex": 0
}
```

#### PUT /api/preferences/prompt-templates

Replace the authenticated user's ordered message-template list. Add, edit,
delete, and reorder templates by sending the complete updated list. IDs must be
unique. Names are limited to 120 characters and descriptions to 500; prompts
and template count are unbounded.
Optional `planningTemplateEnabled` changes built-in enablement and optional
`planningTemplateIndex` changes its position. Omitted values are preserved,
except that the position is clamped to the custom list's length when it shrinks.
The index must be a non-negative integer. Disabling does not reset position.
These settings are per user, not per workspace or chat. Browser-only
collaboration profiles store them in their scoped device preferences.

**Request Body**

```json
{
  "templates": [
    {
      "id": "start-pr",
      "name": "Start a PR",
      "description": "Starts a PR and addresses comments without requesting extra reviews.",
      "prompt": "Start a PR, wait for comments and address them. Don’t ask for extra reviews"
    }
  ],
  "planningTemplateEnabled": false,
  "planningTemplateIndex": 1
}
```

**Response**

```json
{
  "success": true,
  "templates": [
    {
      "id": "start-pr",
      "name": "Start a PR",
      "description": "Starts a PR and addresses comments without requesting extra reviews.",
      "prompt": "Start a PR, wait for comments and address them. Don’t ask for extra reviews"
    }
  ],
  "planningTemplateEnabled": false,
  "planningTemplateIndex": 1
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `validation_error` | Invalid template list, duplicate IDs, or field limits exceeded |
| 500 | `save_failed` | Failed to save message templates |

#### GET /api/preferences/scheduler-timezone

Get the IANA timezone used for scheduled-automation times.

**Response**

```json
{
  "timezone": "UTC"
}
```

Defaults to `UTC`.

#### PUT /api/preferences/scheduler-timezone

Set the scheduler timezone to a valid IANA timezone, such as
`America/Los_Angeles`.

**Request Body**

```json
{
  "timezone": "America/Los_Angeles"
}
```

**Response**

```json
{
  "success": true,
  "timezone": "America/Los_Angeles"
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `validation_error` | `timezone` is missing or is not a valid IANA timezone |
| 500 | `save_failed` | Failed to save preference |

---

### Workspaces

Workspaces represent projects managed by Clanky. Each workspace is identified by its ID, has its own server connection settings, and can have multiple chats and Automations. The workspace selects an execution host; its configured directory is the default execution location, not a filesystem sandbox.

#### GET /api/workspaces

List all workspaces.

The collection response omits `scratchpad` to avoid returning every note body. Read an individual workspace to retrieve its saved note.

**Response**

```json
[
  {
    "id": "ws-uuid",
    "name": "My Project",
    "description": "Billing API and webhook worker for customer subscriptions",
    "directory": "/path/to/project",
    "workspaceType": "git",
    "allowWorktrees": true,
    "executionTargetRevision": 1,
    "executionHostBinding": {
      "host": {
        "kind": "local",
        "nodeId": "local"
      },
      "targetKey": "local",
      "revision": 1
    },
    "serverSettings": {
      "agent": {
        "adapter": "copilot",
        "provider": "copilot"
      }
    },
    "createdAt": "2026-01-20T10:00:00.000Z",
    "updatedAt": "2026-01-20T10:00:00.000Z"
  }
]
```

#### POST /api/workspaces

Create a new workspace. The directory is validated on the selected execution
host. Git workspaces must point to a repository; directory workspaces may use
any existing directory.

**Request Body**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Workspace display name |
| `description` | string \| null | No | Optional short description of the workspace's purpose and scope |
| `directory` | string | Yes | Path to the directory on the selected execution host |
| `serverSettings` | object | Yes | Native adapter and matching provider, for example `{ "agent": { "adapter": "copilot", "provider": "copilot" } }` |
| `executionHost` | object | Exactly one of `executionHost` or `workspaceWorkerEnrollmentId` | Registered local or Mesh execution-host reference |
| `workspaceWorkerEnrollmentId` | string | Exactly one of `executionHost` or `workspaceWorkerEnrollmentId` | Dedicated Mesh worker enrollment |
| `workspaceType` | string | No | `git` (default) or `directory` |
| `allowWorktrees` | boolean | No | Whether chat and automation worktrees may be created for this workspace (defaults to `true`) |
| `allowClankyContext` | boolean | No | Whether new execution contexts may receive authenticated Clanky CLI access (defaults to `false`) |
| `autoContinueOnProviderLimit` | boolean | No | Default for whether new standalone chats in this workspace automatically schedule continuation on provider limits (defaults to `false`) |

**Response**

Returns the created workspace with status `201 Created`.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `validation_error` | Missing or invalid fields |
| 400 | `validation_failed` | Failed to validate directory on remote server |
| 400 | `not_git_repo` | Workspace directory is not a git repository |
| 404 | `directory_not_found` | Directory does not exist on the remote server |
| 500 | `create_failed` | Workspace creation failed |

#### GET /api/workspaces/:id

Get a specific workspace by ID.

**Response**

Returns the workspace object, including its saved `scratchpad` content. Unsaved browser-local drafts are not included.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 404 | `workspace_not_found` | Workspace not found |

#### PUT /api/workspaces/:id

Update a workspace.

**Request Body**

| Field | Type | Description |
|-------|------|-------------|
| `name` | string | Update display name |
| `description` | string \| null | Update optional short description; send an empty string or `null` to clear it |
| `serverSettings` | object | Update the harness adapter and preset |
| `executionHost` | object | Replace the registered execution host |
| `isPrivate` | boolean | Hide the workspace when private items are hidden |
| `archived` | boolean | UI-only organization: separate the workspace into Archived workspaces and omit its completed chats from top-level Done lists while keeping active work, schedules, and Home auto-routing available |
| `allowClankyContext` | boolean | Allow authenticated Clanky CLI access in new execution contexts |
| `autoContinueOnProviderLimit` | boolean | Enable or disable automatic continuation on provider limits by default for new standalone chats |
| `allowWorktrees` | boolean | Enable or disable creation of chat and automation worktrees |
| `scratchpad` | string | Replace the saved Markdown note; send the complete content, or an empty string to clear it |

**Response**

Returns the updated workspace.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 404 | `workspace_not_found` | Workspace not found |
| 500 | `update_failed` | Update operation failed |

#### DELETE /api/workspaces/:id

Delete a workspace.

**Response**

```json
{
  "success": true
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 404 | `workspace_not_found` | Workspace not found |
| 400 | `delete_failed` | Cannot delete workspace |

#### POST /api/workspaces/:id/exec

Execute one non-interactive command on the host selected by the workspace.
The workspace selects the execution host; it is not a filesystem sandbox.
Commands are invoked with an executable and a separate argument array, without
an implicit shell or environment override.

**Request Body**

```json
{
  "command": "git",
  "args": ["status", "--short"],
  "cwd": "packages/api",
  "timeoutMs": 120000
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `command` | string | Yes | Executable name or path. It is never concatenated into a shell command. |
| `args` | string[] | No | Arguments passed as-is, defaulting to an empty array. |
| `cwd` | string | No | Relative to `workspace.directory`, or an absolute path on the selected host. |
| `timeoutMs` | integer | No | Positive timeout in milliseconds, up to 30 minutes. |

Use an explicit shell command such as `sh -c` when shell syntax is required.
An omitted `cwd` uses the workspace directory. The selected host validates
that the resolved working directory exists.

**Response**

Commands that complete, including commands with a non-zero exit code, return
HTTP `200` with their captured output:

```json
{
  "workspaceId": "ws-abc123",
  "success": false,
  "stdout": "",
  "stderr": "working tree has changes\n",
  "exitCode": 1
}
```

`success` is true only when the process exits with code `0`. `stdout` and
`stderr` are captured independently. Each stream is limited to 8 MiB; the
command is terminated when either limit is exceeded. To handle output larger
than 8 MiB, redirect it to a file on the execution host and use the download
operation below.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `validation_error` | Request body is invalid. |
| 400 | `workspace_exec_cwd_invalid` | The working directory is empty or invalid. |
| 400 | `workspace_exec_cwd_not_found` | The working directory does not exist on the selected host. |
| 401 | — | Authentication is required. |
| 404 | `workspace_not_found` | Workspace not found or not owned by the caller. |
| 413 | `workspace_exec_output_limit_exceeded` | stdout or stderr exceeded 8 MiB. |
| 499 | `mesh_execution_aborted` | The request or remote execution was cancelled. |
| 502 | `mesh_execution_unreachable` | The selected execution host is unavailable. |
| 500 | `workspace_exec_failed` | Unexpected command execution failure. |

#### GET /api/workspaces/:id/files/video-preview

Stream a browser-renderable video inline from the host selected by the workspace.
The route accepts a URL-encoded `path` query parameter and supports MP4
(`.mp4` and `.m4v`) and WebM (`.webm`) MIME types. Codec support depends on the
browser; Clanky does not transcode media. Other file types remain available
through the download route.

Relative paths resolve from `workspace.directory`; absolute paths are used
directly on the selected host. The response is streamed rather than buffered as
a complete browser `Blob`, with `Content-Disposition: inline`,
`Cache-Control: no-store`, `Content-Type`, and `X-Content-Type-Options: nosniff`.
The request is cancellable when the media element stops reading.

A satisfiable single `Range: bytes=...` request returns `206 Partial Content`
with `Content-Range`, `Content-Length`, and `Accept-Ranges: bytes`. Malformed,
multiple, or unsatisfiable ranges return `416` with `Content-Range: bytes */size`.
If the selected execution host cannot perform a ranged read, Clanky streams the
complete video with `200 OK` and `Accept-Ranges: none`; playback can proceed
sequentially, but seeking is not available for that response.

The equivalent route is available under
`/api/execution-hosts/:kind/:id/files/video-preview`.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `invalid_workspace_path` | The requested path is invalid. |
| 400 | `invalid_path_type` | The requested path is a directory rather than a regular file. |
| 400 | `invalid_preview_type` | The requested file is not a supported video type. |
| 404 | `workspace_not_found` | Workspace not found or not owned by the caller. |
| 404 | `file_not_found` | The requested file does not exist on the selected host. |
| 416 | `file_range_unsatisfiable` | A single satisfiable byte range is required. |
| 500 | `workspace_file_error` | Video streaming failed. |

#### GET, HEAD /api/workspaces/:id/files/download

Stream a regular file from the host selected by the workspace. The route
accepts a URL-encoded `path` query parameter:

```text
GET /api/workspaces/ws-abc123/files/download?path=%2Ftmp%2Fapp.tar.gz
```

Relative paths resolve from `workspace.directory`; absolute paths are used
directly on the selected host. There is no application-level file-size limit,
so this route can retrieve files larger than the 8 MiB command-output limit.
The response is binary and streamed; it is not a JSON API response.
Directories return `invalid_path_type`. `HEAD` returns the
same file metadata without transferring bytes.

The response includes `Content-Disposition`, `Content-Type`,
`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and the
authoritative `X-Clanky-Download-Size` metadata header. `HEAD` responses also
include `Content-Length`. A streamed `GET` may use chunked transfer without a
`Content-Length` header when the selected host is reached through Mesh or
another remote stream; clients that need the size should use
`X-Clanky-Download-Size`. Request cancellation aborts an in-progress remote
stream. The other file-explorer operations (listing, reading, writing,
renaming, and deleting) likewise use their active root as a navigation starting
point, not a containment boundary. Their operation-specific path validation,
conflict checks and destructive-operation safeguards still apply.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `invalid_workspace_path` | The requested path is invalid for the file operation. |
| 400 | `invalid_path_type` | The requested path is a directory rather than a regular file. |
| 404 | `workspace_not_found` | Workspace not found or not owned by the caller. |
| 404 | `file_not_found` | The requested file does not exist on the selected host. |
| 500 | `workspace_file_error` | File download failed. |

#### POST /api/workspaces/:id/files/upload

Create a streamed upload session for a regular file on the host selected by the
workspace. The upload is finalized atomically only after all declared bytes
have been received. The selected host may be local or a Mesh execution
peer.

**Request Body**

```json
{
  "directory": "dist",
  "fileName": "app.tar.gz",
  "size": 12582912,
  "overwrite": false,
  "startDirectory": null
}
```

`directory` is relative to `startDirectory` (or `workspace.directory` when it
is omitted), and `fileName` must be a single file name. As with downloads and
execution, an absolute `startDirectory` is used directly on the selected host;
the workspace directory is not a filesystem sandbox. The destination directory
must already exist.

The response is `201` with an `uploadId`. Send the file body in one or more
raw binary requests:

```text
POST /api/workspaces/ws-abc123/files/upload/chunk?uploadId=<UPLOAD_ID>&offset=0
Content-Type: application/octet-stream
```

`offset` must equal the number of bytes already accepted. The server enforces
the declared `size` against the bytes actually consumed from the request body;
it does not rely on `Content-Length`. A chunk that exceeds the remaining size
returns `413 upload_size_exceeded` and does not write beyond the declared
file size. Clients may retry a failed chunk from its original offset.

Complete the upload after the response's `nextOffset` reaches `size`:

```json
POST /api/workspaces/ws-abc123/files/upload/complete

{ "uploadId": "<UPLOAD_ID>" }
```

Use `POST /api/workspaces/:id/files/upload/cancel` with the upload ID to remove
an abandoned temporary upload. The browser and CLI clients use replayable
8 MiB chunks with up to three attempts; 8 MiB is a chunking default, not a
total file-size limit. Mesh forwards each chunk as a binary stream, so uploads
larger than the mesh JSON result limit are supported.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `validation_error` | Upload metadata or chunk parameters are invalid. |
| 404 | `workspace_not_found` | Workspace not found or not owned by the caller. |
| 409 | `file_conflict` | The destination exists and overwrite was not requested. |
| 413 | `upload_size_exceeded` | The request body exceeds the remaining declared upload size. |
| 500 | `workspace_file_error` | Upload, completion, or cancellation failed. |

### Server Settings

Server settings select the native harness adapter and provider for a workspace. The execution host
is configured separately on the workspace through `executionHost`
or `workspaceWorkerEnrollmentId`.

```json
{
  "agent": {
    "adapter": "opencode2",
    "provider": "opencode"
  }
}
```

Supported adapters are `copilot`, `codex` and `opencode2`, with matching
providers `copilot`, `codex` and `opencode` respectively. Public settings
requests must include the canonical adapter field. New workspace creation
defaults to Copilot; generic server defaults use OpenCode 2. See
[workspace configuration](harnesses.md#workspace-configuration) for
native runtime setup and preserved transcript history.

#### GET /api/workspaces/:id/server-settings

Get server settings for a specific workspace.

**Response**

```json
{
  "agent": {
    "adapter": "opencode2",
    "provider": "opencode"
  }
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 404 | `not_found` | Workspace not found |

#### PUT /api/workspaces/:id/server-settings

Update server settings for a workspace.

**Request Body**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `agent.adapter` | string | Yes | `copilot`, `codex` or `opencode2`, supported by the selected host/path |
| `agent.provider` | string | Yes | The adapter's matching provider: `copilot`, `codex` or `opencode` |

**Response**

```json
{
  "agent": {
    "adapter": "copilot",
    "provider": "copilot"
  }
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `validation_error` | Invalid settings payload |
| 404 | `workspace_not_found` | Workspace not found |

#### GET /api/workspaces/:id/server-settings/status

Get connection status for a workspace.

**Response**

```json
{
  "connected": true,
  "provider": "opencode",
  "adapter": "opencode2",
  "transport": "mesh",
  "capabilities": ["createSession", "sendPromptAsync", "abortSession", "subscribeToEvents", "models"],
  "directoryExists": true,
  "isGitRepo": true,
  "executionAvailability": "remote-connected"
}
```

`transport` identifies the selected execution-host kind: `local` or `mesh`.
`serverUrl` is included only when the active agent runtime exposes one.
`executionAvailability` describes whether a remote Mesh host is reachable.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 404 | `workspace_not_found` | Workspace not found |

#### POST /api/workspaces/:id/server-settings/test

Test the current workspace connection, or test a proposed adapter/preset.

**Request Body**

Pass `{}` or no body to use the workspace's current settings. To test a
different adapter, send a server-settings object:

```json
{
  "agent": {
    "adapter": "codex",
    "provider": "codex"
  }
}
```

**Response**

```json
{
  "success": true,
  "message": "Connection successful"
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `invalid_json` | Request body is not valid JSON |
| 400 | `validation_error` | Proposed settings do not match schema |
| 404 | `workspace_not_found` | Workspace not found |

#### POST /api/server-settings/test

Test a server connection before creating a workspace.

**Request Body**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `settings` | object | Yes | Server settings to test |
| `settings.agent.adapter` | string | Yes | `copilot`, `codex` or `opencode2`, supported by the selected host/path |
| `settings.agent.provider` | string | Yes | The adapter's matching provider: `copilot`, `codex` or `opencode` |
| `directory` | string | Yes | Directory path to test against |
| `executionHost` | object | Exactly one of `executionHost` or `workspaceWorkerEnrollmentId` | Registered execution-host reference |
| `workspaceWorkerEnrollmentId` | string | Exactly one of `executionHost` or `workspaceWorkerEnrollmentId` | Dedicated Mesh worker enrollment |

**Response**

```json
{
  "success": true,
  "message": "Connection successful"
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `validation_error` | Missing or invalid fields |
| 500 | — | Connection test failed (returns `{ success: false, error: "..." }`) |

#### POST /api/settings/restart-automatic-workspaces

Start one asynchronous provisioning restart job for each of the current user's
workspaces with a non-empty `sourceDirectory`, matching the existing
per-workspace Restart action. Each job uses the workspace's saved provisioning
host, transport, target directory, and runtime settings. This endpoint starts
jobs; it does not wait for them to finish. Read each returned job ID with
`GET /api/provisioning-jobs/:id` to observe its final state.

The route requires owner authorization and a same-origin mutation. A start
failure for one workspace is returned in `failures` and does not prevent
attempts for other eligible workspaces.

**Request Body**

The request accepts an empty JSON object.

**Response**

```json
{
  "success": true,
  "totalWorkspaces": 2,
  "started": [
    {
      "workspaceId": "workspace-1",
      "workspaceName": "First workspace",
      "provisioningJobId": "job-1"
    }
  ],
  "failures": [
    {
      "workspaceId": "workspace-2",
      "workspaceName": "Second workspace",
      "error": "The execution host is unavailable."
    }
  ]
}
```

`totalWorkspaces` is the number of eligible workspaces. Entries in `started`
represent jobs accepted for processing, not successful restarts. Later runtime
failures are recorded in the provisioning job state.

#### POST /api/settings/reset-all

Delete persisted application data, including chats, workspaces, sessions and
preferences. This operation preserves the installation ID, listener
configuration and managed TLS.

**Response**

```json
{
  "success": true,
  "message": "All settings have been reset."
}
```

### Terminal Sessions

Terminal sessions are persistent sessions backed by a workspace or a direct
execution host. They can use local or Mesh transports.

#### GET /api/terminal-sessions

List terminal sessions. Optionally filter to one workspace.

**Query Parameters**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `workspaceId` | No | Restrict results to one workspace |

**Response**

Returns an array of terminal session objects.

#### POST /api/terminal-sessions

Create a terminal session for a workspace or direct execution host.
Provide exactly one of `workspaceId` or `executionHost`. Direct execution-host
sessions also require `directory`.

**Request Body**

```json
{
  "workspaceId": "ws-abc123",
  "name": "Debug Shell"
}
```

For a direct execution host, replace `workspaceId` with an execution-host
reference and include the working directory:

```json
{
  "executionHost": { "kind": "mesh", "nodeId": "worker-1" },
  "directory": "/workspaces/project",
  "name": "Worker Shell"
}
```

**Response**

Returns the created terminal session object with status `201 Created`.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `invalid_session_configuration` | The workspace cannot open a terminal session with its current setup |
| 400 | `validation_error` | Missing or invalid request fields |
| 404 | `not_found` | Workspace not found |
| 500 | `terminal_session_error` | Failed to create the session |

#### GET /api/terminal-sessions/:id

Get one terminal session.

#### PATCH /api/terminal-sessions/:id

Rename a terminal session.

**Request Body**

```json
{
  "name": "Renamed Shell"
}
```

#### DELETE /api/terminal-sessions/:id

Delete a terminal session.

**Response**

```json
{
  "success": true
}
```

---

### Provisioning

Provisioning jobs create or reuse a remote workspace by cloning a repository
onto a selected execution host, preparing the environment, and creating the
resulting workspace in Clanky. New automatic workspaces use a dedicated HTTPS
Mesh worker.

#### POST /api/provisioning-jobs

Create a provisioning job.

**Request Body**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Provisioning job name |
| `description` | string \| null | No | Optional short workspace description for `provision` mode |
| `executionHost` | object | Yes | Provisioning host reference, such as `{ "kind": "local", "nodeId": "..." }` or `{ "kind": "mesh", "nodeId": "..." }`; new workspaces require an automatic managed worker |
| `channel` | string | No | `default`, `stable`, or `latest` for the dedicated worker. New workspaces inherit the saved global channel in Default; Restart/Rebuild preserve the workspace's channel. Explicit choices persist only for that workspace. |
| `workerEnrollmentRoute` | string | No | `direct` or `relay` for a new worker; when omitted, the controller selects its configured default |
| `workerHostAddress` | string \| null | No | Historical listener-worker input; not used for new outbound workers |
| `workerHostAddressManual` | boolean | No | Historical listener-worker input; not used for new outbound workers |
| `repoUrl` | string | Yes | Repository URL for `provision` mode unless `createNewRepository` is true |
| `basePath` | string | Yes | Parent path used by `provision` mode |
| `devcontainerSubpath` | string \| null | Yes | Optional devcontainer subpath; use `null` when absent |
| `environmentTemplate` | string \| null | No | Language template when no project devcontainer exists |
| `githubUser` | string \| null | No | Optional GitHub account shared with this environment |
| `adapter` | string | No | `copilot` (default), `codex` or `opencode2`; all adapters run on the dedicated worker |
| `provider` | string | Yes | The native adapter's matching provider (`opencode` for `opencode2`) |
| `mode` | string | Yes | `provision`, `rebuild`, `restart`, or `arise` |
| `createNewRepository` | boolean | No | Create a new repository with a language template; defaults to `false` |
| `targetDirectory` | string \| null | Yes | Existing repository path for `rebuild` or `restart`; use `null` otherwise |
| `workspaceId` | string \| null | Yes | Existing workspace ID for `rebuild` or `restart`; use `null` otherwise |

Unknown request fields are rejected. The former `useClankyPrerelease` option
is replaced by `channel`.

```json
{
  "name": "clanky-demo",
  "executionHost": {
    "kind": "local",
    "nodeId": "execution-host-node-uuid"
  },
  "workerEnrollmentRoute": "direct",
  "repoUrl": "https://github.com/example/repo.git",
  "basePath": "/workspaces",
  "devcontainerSubpath": null,
  "adapter": "copilot",
  "provider": "copilot",
  "mode": "provision",
  "createNewRepository": false,
  "targetDirectory": null,
  "workspaceId": null
}
```

`provider` accepts `"copilot"`, `"opencode"` or `"codex"`.
Set `workerEnrollmentRoute` to `"relay"` to connect the new worker
outward through a paired relay, or `"direct"` to connect outward to the
controller. Neither requires `workerHostAddress` or a published worker port.
If the route is omitted, the controller preserves the existing default
selection based on its relay pairing. Existing enrolled listener-based
workers retain their transport during restart/rebuild. The controller must have
`CLANKY_PUBLIC_BASE_URL` configured. For `rebuild` and `restart`, provide
`targetDirectory` and `workspaceId`; `arise` only needs the server context and
mode-specific fields may be `null`.

New worker workspaces persist the requested adapter. The environment provisioning
host uses local or Mesh execution to create the dedicated worker.
Rebuild/restart uses the workspace's current saved adapter/provider, not a stale
selection in the submitted request. Upgrades convert equivalent historical
job selections to native adapters; unsupported historical selections cannot
be retried. See
[automatic runtime installation](mesh-worker.md#automatic-workspace-runtimes)
for durable CLI installation and host-side recovery.

**Response**

Returns the created provisioning job snapshot with status `201 Created`.

```json
{
  "job": {
    "config": {
      "id": "prov-uuid",
      "name": "clanky-demo",
      "executionHostBinding": {
        "host": {
          "kind": "local",
          "nodeId": "execution-host-node-uuid"
        },
        "targetKey": "local:execution-host-node-uuid",
        "revision": 1
      },
      "workerEnrollmentRoute": "direct",
      "repoUrl": "https://github.com/example/repo.git",
      "basePath": "/workspaces",
      "provider": "copilot",
      "createdAt": "2026-01-20T10:00:00.000Z"
    },
    "state": {
      "status": "pending",
      "updatedAt": "2026-01-20T10:00:00.000Z"
    }
  },
  "logs": []
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `validation_error` | Missing or invalid request fields |
| 500 | `provisioning_error` | Failed to start provisioning |

#### GET /api/provisioning-jobs/:id

Get the current provisioning job snapshot.

**Response**

Returns the provisioning job snapshot, including `job`, `logs`, and `workspace` when a workspace has already been created or reused.

Provisioning, automatic-workspace restart/rebuild, and server-update jobs share
these execution semantics:

- Active statuses are `pending`, `running`, and `verifying`. Terminal statuses
  are `completed`, `not_started`, `connection_failed`, `failed`, `cancelled`,
  `interrupted`, and `unconfirmed`.
- `connection_failed` means the selected host could not be reached before the
  next command was dispatched. `failed` preserves a returned command failure.
  `interrupted` requires observed execution and confirmed termination;
  `unconfirmed` means execution may have happened without a confirmed outcome.
- New snapshots include `hasDispatchedCommands` and, once a command is
  attempted, its `execution`: `step`, `state` (`not_started`, `dispatched`, `started`, or
  `finished`), optional `outcome`, and a returned `exitCode` when available.
  Dispatch is not proof of process start. `startedAt` records observed
  execution, not job admission or connection attempts. Earlier commands may
  have completed before the current command fails to connect.
- An uncertain automatic-workspace restart/rebuild enters `verifying`.
  Clanky checks read-only environment status, then the normal worker/backend
  connection. `recovery.status` becomes `confirmed` only after those checks
  pass; an unverified outcome remains `unconfirmed`. The disruptive command is
  never automatically replayed. Server `arise` has no equivalent completion
  proof, so a lost result remains unconfirmed.
- Controller startup does not resume or replay active commands. Affirmative
  no-dispatch evidence becomes `not_started`; other unfinished operations
  become `unconfirmed`. Legacy startup-interrupted records are reconciled
  conservatively without fabricating execution evidence.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 404 | `not_found` | Provisioning job not found |
| 500 | `provisioning_error` | Failed to read provisioning job state |

#### DELETE /api/provisioning-jobs/:id

Cancel a provisioning job.

User cancellation retains status `cancelled` and error code `cancelled`.
Inspect `execution.outcome` separately: losing the controller's connection
cannot prove that its remote command stopped. An unconfirmed
cancellation is not offered the Retry shortcut; inspect the host before starting
another operation.

**Response**

```json
{
  "success": true,
  "job": {
    "config": {
      "id": "prov-uuid"
    },
    "state": {
      "status": "cancelled"
    }
  }
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 404 | `not_found` | Provisioning job not found |
| 500 | `provisioning_error` | Failed to cancel the provisioning job |

#### GET /api/provisioning-jobs/:id/logs

Get the collected log entries for a provisioning job.

**Response**

```json
{
  "success": true,
  "logs": [
    {
      "id": "log-1",
      "source": "system",
      "text": "Cloning repository...",
      "timestamp": "2026-01-20T10:00:01.000Z",
      "step": "clone_repo"
    }
  ]
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 404 | `not_found` | Provisioning job not found |
| 500 | `provisioning_error` | Failed to read provisioning logs |

---

### Mesh worker updates

Worker update routes require owner authorization and same-origin protection for
mutations. `POST /api/worker-update-jobs` accepts an optional channel selection and starts a
separate background job for every active Mesh worker registration, including
`registrationScope: "workspace"` workers. Workspaces without an enrolled
Mesh worker are not targets. Different workers run concurrently; each job checks
for a running service or workspace loop and runs its commands in order:

1. `clanky update`, adding `--channel stable|latest` when forced.
2. `clanky worker channel stable|latest` for a forced choice, then verification.
3. `clanky worker service restart`, only after updating and saving the default succeed.

`channel` accepts `default`, `stable`, or `latest`. Omission uses the saved
maintenance mode, initially `default`. Default preserves each worker's channel;
forcing changes its persistent default as well as the installed binary.
The owner's maintenance mode and last explicit stable/latest choice survive
controller restarts. Default does not reset the inherited channel for future
automatic workspaces, initially stable. `GET /api/preferences/worker-updates`
returns `{ "mode": "default", "defaultChannel": "stable" }` for a new user;
this user-authorized read returns only that user's preferences. Explicit
provisioning choices do not change this global preference. New provisioning
jobs record the resolved `releaseChannel`; update jobs record `config.channel`.

Legacy automatic workers configured for prereleases add `--pre-release` in
Default mode. Forced choices require an installed binary supporting
`worker channel stable|latest`; unsupported operations fail visibly.
In new automatic workspaces the service command controls the persistent local
shell loop; no provisioning-host access or container restart is involved.
Existing one-shot workspace launchers require manual replacement; this operation
does not migrate them. A missing service or loop fails that worker's job before
updating its binary. Individual workspace restart/rebuild and the explicit bulk
restart API retain their provisioning lifecycle behavior.

On macOS, the restart command uses `launchctl kickstart` so a Mesh-issued
command can restart the LaunchAgent that owns the worker without unloading it
before the replacement process starts.

An update failure skips the restart and fails only that worker's job. A
successful admission means the job was created, not that either command
completed. Each worker's execution result and logs remain available on the
Dashboard until its terminal job is dismissed. The restart response wait and
recovery confirmation share a 20-second deadline. Restart uses a host-owned
asynchronous command dispatched only once. Bounded response observation cannot
cancel that process; an acknowledged, still-running command is observed until
it finishes, its connection is lost, or the deadline expires. The job then
polls every second for signed Mesh health and an installed, running worker
service or workspace loop through a fresh execution connection. Runtime metadata
reported by supported workers verifies a new instance and the expected binary
version and, for forced changes, the persisted release channel.
`clanky worker service status` reports `releaseChannel` (`stable`, `latest`,
or a legacy `prerelease`), `binaryVersion` for the executable
on disk and, when invoked through a worker, `instanceId` and `runningVersion`
for that worker process. A lost response
after dispatch does not by itself interrupt the job or cause the restart
command to be resent. Failures before dispatch cannot be confirmed as successful
restarts, including relay setup failures before the command body is sent.
Transient discovery HTTP 502/503/504 and interrupted response bodies are retried;
malformed probe responses, protocol and authorization failures stop verification.
Explicit command failures fail the job; recovery
that cannot be confirmed records an `unconfirmed`
outcome rather than success or interruption. If the restart exit code was lost, a confirmed
recovery succeeds without an invented exit code.

Connection establishment errors before command dispatch use `connection_failed`.
A received nonzero command exit uses `failed`. `interrupted` requires evidence
that execution started and termination was confirmed; lost observation alone
uses `unconfirmed`, since the remote process may still be running.

#### POST /api/worker-update-jobs

Start update jobs for all active server and automatic workspace Mesh worker registrations, or for a single
active registration when `workerNodeId` is provided. The response is `202 Accepted`; `totalWorkers` is
the number of targeted registrations (`1` when targeting a single worker), and `results` contains one
admission result per targeted worker. When `workerNodeId` does not match an active Mesh worker
registration, the endpoint returns `404 Not Found` (`not_found`).

Optional request body:

```json
{ "channel": "latest", "workerNodeId": "worker-1" }
```

The selection is snapshotted into each admitted job; later preference changes
do not alter active jobs. When `workerNodeId` is omitted (bulk update), an empty
channel reuses the last confirmed maintenance mode and confirmation saves the
preference for future automatic workspace creation even when no workers are
eligible. When `workerNodeId` is provided (single-worker update), an omitted
channel defaults to `"default"` and the global worker update preference is left
unchanged.

```json
{
  "success": true,
  "totalWorkers": 2,
  "results": [
    {
      "workerNodeId": "worker-1",
      "workerName": "build-east",
      "channel": "latest",
      "status": "started",
      "jobId": "job-1"
    },
    {
      "workerNodeId": "worker-2",
      "workerName": "build-west",
      "status": "failed",
      "error": "Unable to create worker update job."
    }
  ]
}
```

`status: "failed"` in this response means that the job could not be admitted;
it is distinct from a job that was admitted and later failed while running.
One worker's admission failure does not prevent jobs from being created for
other eligible workers. If that owner already has a `pending` or `running`
update job for a worker, the result for that worker is `not_started` with
`reason: "already_active"`; no duplicate command sequence is admitted.

#### GET /api/worker-update-jobs

List retained worker update jobs for the owner. The collection omits logs;
read an individual job to inspect its output.

```json
{
  "jobs": [
    {
      "config": {
        "id": "job-1",
        "workerNodeId": "worker-1",
        "workerName": "build-east",
        "createdAt": "2026-06-01T12:00:00.000Z"
      },
      "state": {
        "status": "running",
        "currentStep": "update",
        "steps": {
          "update": { "status": "running" },
          "restart": { "status": "pending" }
        },
        "updatedAt": "2026-06-01T12:00:01.000Z"
      }
    }
  ]
}
```

Job statuses are `pending`, `connecting`, `running`, `verifying`, `completed`,
`not_started`, `connection_failed`, `failed`, `interrupted`, and `unconfirmed`.
Each `update` and `restart` step has its own status
(`pending`, `connecting`, `running`, `verifying`, `succeeded`, `not_started`,
`connection_failed`, `failed`, `interrupted`, `skipped`, or `unconfirmed`),
timestamps, optional exit code, and optional error. Optional step `execution`
records evidence: `not_started`, `dispatched`, `started`, or `finished`.
Dispatch and an accepted asynchronous request do not prove process start;
observed command output does. `startedAt` is recorded only when that evidence
is observed, not during connection establishment.

After controller restart, jobs without command dispatch remain `not_started`;
possible execution without a retained result becomes `unconfirmed`. If earlier
steps completed but the pipeline stopped before dispatching the next step,
the job uses `failed` with `worker_update_pipeline_stopped`, preserving completed
step results and the next step's undispatched state. Legacy
interrupted jobs that recorded only a lost observation are reclassified without
inventing execution evidence. Recovery never replays either command.

#### GET /api/worker-update-jobs/:id

Read a job and its retained logs.

```json
{
  "job": {
    "config": {
      "id": "job-1",
      "workerNodeId": "worker-1",
      "workerName": "build-east",
      "createdAt": "2026-06-01T12:00:00.000Z"
    },
    "state": {
      "status": "completed",
      "currentStep": null,
      "steps": {
        "update": { "status": "succeeded", "exitCode": 0 },
        "restart": { "status": "succeeded", "exitCode": 0 }
      },
      "startedAt": "2026-06-01T12:00:01.000Z",
      "completedAt": "2026-06-01T12:00:08.000Z",
      "updatedAt": "2026-06-01T12:00:08.000Z"
    }
  },
  "logs": [
    {
      "id": "log-1",
      "source": "system",
      "text": "Starting clanky update.",
      "timestamp": "2026-06-01T12:00:01.000Z",
      "step": "update"
    }
  ]
}
```

Returns `404 not_found` when the job is not available to the owner.

#### POST /api/worker-update-jobs/:id/dismiss

Permanently remove a terminal job and its logs.

```json
{
  "success": true,
  "dismissed": true
}
```

Returns `404 not_found` when the job does not exist and `409
worker_update_job_active` while it is pending, connecting, running, or verifying.
All terminal outcomes are retained and can be dismissed.

---

### Git

#### GET /api/git/branches

List local branches and cached remote-tracking branches for a workspace. This
endpoint does not contact remotes; its remote entries reflect the last fetch.
Remote branch names include the remote name, such as `origin/feature/auth`.
`currentBranch` identifies the checked-out local branch.

**Query Parameters**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `workspaceId` | Yes | Workspace ID |

**Response**

```json
{
  "currentBranch": "main",
  "branches": [
    { "name": "main", "current": true },
    { "name": "feature/auth", "current": false },
    { "name": "add-tests-1a2b3c4", "current": false },
    { "name": "origin/feature/auth", "current": false }
  ]
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `missing_workspace_id` | workspaceId query parameter is required |
| 400 | `not_git_repo` | Workspace directory is not a git repository |
| 404 | `workspace_not_found` | Workspace not found |
| 500 | `git_error` | Failed to retrieve branches |

#### GET /api/git/default-branch

Get the default branch for a workspace's git repository (e.g., "main" or "master").

**Query Parameters**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `workspaceId` | Yes | Workspace ID |

**Response**

```json
{
  "defaultBranch": "main"
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `missing_workspace_id` | workspaceId query parameter is required |
| 400 | `not_git_repo` | Workspace directory is not a git repository |
| 404 | `workspace_not_found` | Workspace not found |
| 500 | `git_error` | Failed to retrieve default branch |

#### GET /api/git/remote-status

Check whether a named git remote is configured for a workspace. The `remote`
query parameter defaults to `origin`.

**Query Parameters**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `workspaceId` | Yes | Workspace ID |
| `remote` | No | Remote name; defaults to `origin` |

**Response**

```json
{
  "remote": "origin",
  "hasRemote": true
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `missing_workspace_id` | workspaceId query parameter is required |
| 400 | `not_git_repo` | Workspace directory is not a git repository |
| 404 | `workspace_not_found` | Workspace not found |
| 500 | `git_error` | Failed to determine remote status |

#### GET /api/git/github-repository-url

Resolve the normalized GitHub repository URL for a workspace. An explicitly
configured workspace repository URL is preferred; otherwise the URL is read
from the `origin` remote. Non-GitHub repositories return `null`.

**Query Parameters**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `workspaceId` | Yes | Workspace ID |

**Response**

```json
{
  "githubUrl": "https://github.com/example/project"
}
```

`githubUrl` is `null` when no GitHub repository URL can be resolved.

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `missing_workspace_id` | workspaceId query parameter is required |
| 404 | `workspace_not_found` | Workspace not found |
| 500 | `git_error` | Failed to determine the GitHub repository URL |

#### GET /api/git/github-issues

List open GitHub issues for the workspace repository using the repository's
GitHub URL and configured GitHub CLI credentials.

**Query Parameters**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `workspaceId` | Yes | Workspace ID |

**Response**

```json
{
  "issues": [
    { "number": 42, "title": "Improve conversation output" }
  ]
}
```

**Errors**

| Status | Error | Description |
|--------|-------|-------------|
| 400 | `missing_workspace_id` | workspaceId query parameter is required |
| 400 | `not_git_repo` | Workspace directory is not a git repository |
| 404 | `workspace_not_found` | Workspace not found |
| 502 | `github_issues_unavailable` | GitHub issues could not be fetched for this workspace |
| 502 | `github_issues_invalid_response` | GitHub returned an invalid issues response |
| 500 | `github_issues_error` | Failed to list GitHub issues |

---

### Events (WebSocket)

#### WS /api/ws

Authenticated framework realtime endpoint for private resource invalidations and selected
incremental chat, automation-run, and provisioning events. The endpoint is protected by
the framework's same-origin policy.

**Dynamic Interests**

Use one connection without URL filters. An open connection receives no
application events until it has an acknowledged interest. Subscribe and
unsubscribe on that connection as the visible resources change:

```json
{"type":"subscribe","subscriptionId":"chat-content","generation":1,"interest":{"kinds":["content"],"targets":{"chatId":"abc-123"}}}
{"type":"subscribe","subscriptionId":"chat-state","generation":1,"interest":{"kinds":["state"],"resources":["chats"],"ids":["abc-123"]}}
{"type":"unsubscribe","subscriptionId":"chat-content","generation":1}
```

Wait for the matching `subscribed` acknowledgement before loading an
authoritative baseline. A subscription identity and generation distinguish
current interests from obsolete acknowledgements and delivery.

| Interest field | Description |
| --- | --- |
| `kinds` | Required categories: `state` invalidations, `content` deltas, or transient `action` commands |
| `resources` | Resource names such as `chats` or `automation-runs` |
| `ids` | Entity IDs for resource invalidations |
| `scopes` | Resource scopes, such as an automation ID for `automation-runs`, workspace ID for workspace `previews`, or serialized execution-host reference for direct server `previews` |
| `types` | Concrete event names |
| `targets` | Named publication targets, such as `chatId`, `automationId`, `automationRunId`, or `provisioningJobId`, with one or more accepted values |

At least one concrete selector besides `kinds` is required. Interests only
narrow delivery; they cannot override authenticated user ownership. Use
separate interests for metadata and content rather than subscribing the
sidebar to transcript bodies. Compact `chat-activity` state events update
sidebar activity without distributing message, log or tool content.

Chat entities and snapshots expose `state.revision`, a persisted, monotonically
increasing integer scoped to that chat ID. Chat metadata, configuration,
persisted stream checkpoints and harness projections advance it atomically.
Metadata changes invalidate `chats`; the resulting authoritative snapshot
supplies that revision and entity state. Activity and provider timestamps are
presentation data, not state versions, and transcript deltas do not imply a
lifecycle transition. Content uses the separate positions described under
[transcript snapshots](#transcript-snapshots).

Realtime has no replay history. After reconnecting, restore interests, await
activation and read fresh authoritative baselines. Buffer concurrent content
updates and apply only contiguous successors of the snapshot position.
Recover from gaps, changed epochs or bounded-buffer overflow with a new
baseline; persistent failures remain visible. Do not replay non-idempotent
transient commands. Application views use the framework's shared transport,
live-query mutation barriers and versioned synchronization rather than
implementing their own reconnect/read coordinators.

**Connection URL Examples**

```
ws://localhost:3000/api/ws   # Send subscription frames after connecting
wss://example.com/api/ws    # Secure WebSocket
```

**CLI bridge example**

```bash
# Connect using the selected profile and stream JSON frames
clanky ws

# Select another configured destination
clanky --profile production ws
```

`clanky ws` uses the selected framework profile or environment credentials. The command upgrades a websocket connection to `/api/ws`, prints each incoming text frame to stdout unchanged, accepts one JSON value per non-empty stdin line, and exits non-zero on invalid stdin, auth/connection failures, or abnormal websocket termination. It intentionally does not accept Clanky-specific filters or a positional base URL.

**Event Types**

Published events are wrapped in a framework envelope:

```json
{
  "type": "event",
  "subscriptions": [
    { "subscriptionId": "chat-state", "generation": 1 }
  ],
  "event": {
    "type": "chats.changed",
    "resource": "chats",
    "action": "changed",
    "id": "abc-123"
  }
}
```

A publication matching overlapping interests is delivered once, with all
matching subscription identities and generations listed in the envelope.

Resource invalidations use these resource names and actions:

| Event type | Description |
|------------|-------------|
| `chats.changed`, `chats.deleted` | Chat collection or entity changed/deleted |
| `chat-activity.changed` | Compact chat activity timestamp/source update |
| `automations.changed`, `automations.deleted` | Automation collection or entity changed/deleted |
| `automation-runs.changed`, `automation-runs.deleted` | Automation-run collection or entity changed/deleted |
| `terminal-sessions.changed`, `terminal-sessions.deleted` | Workspace terminal collection or entity changed/deleted |
| `provisioning-jobs.changed`, `provisioning-jobs.deleted` | Provisioning-job collection or entity changed/deleted |
| `worker-update-jobs.changed`, `worker-update-jobs.deleted` | Worker update-job collection or entity changed/deleted |
| `previews.changed`, `previews.deleted` | Preview collection or entity changed/deleted |
| `mesh.changed`, `mesh.deleted` | Mesh controller or worker state changed/deleted |
| `execution-hosts.changed`, `execution-hosts.deleted` | Execution-host collection or entity changed/deleted |

Selected incremental events are sent as the nested `event` value. The retained
event types are:

| Area | Event types |
|------|-------------|
| Chats | `chat.message`, `chat.message.delta`, `chat.tool_call`, `chat.tool_call.extra`, `chat.log`, `chat.log.delta` |
| Automation runs | `automation.run.message`, `automation.run.message.delta`, `automation.run.tool_call`, `automation.run.tool_call.extra`, `automation.run.log`, `automation.run.log.delta` |
| Provisioning | `provisioning.step`, `provisioning.updated`, `provisioning.output` |

Provisioning execution/state transitions publish a positioned
`provisioning.updated` job cut and owner-targeted resource invalidation.
Output entries advance the same stream; active command state does not depend
on polling or the next step transition.

**Keep-Alive**

Send a JSON ping message to receive a pong response:

```
// Client sends:
{"type":"ping"}

// Server responds:
{"type":"pong"}
```

**Example Events**

```json
{"type":"event","subscriptions":[{"subscriptionId":"chat-content","generation":1}],"event":{"type":"chat.log","chatId":"abc-123","id":"log-1","level":"info","message":"Sending prompt to AI","timestamp":"2026-01-20T10:15:01.000Z","streamPosition":{"epoch":"conversation-incarnation","baseRevision":0,"revision":1}}}
```

**JavaScript Example**

```javascript
const ws = new WebSocket('ws://localhost:3000/api/ws');

ws.onopen = () => {
  ws.send(JSON.stringify({
    type: 'subscribe',
    subscriptionId: 'chat-content',
    generation: 1,
    interest: {
      kinds: ['content'],
      targets: { chatId: 'abc-123' },
    },
  }));
};

ws.onmessage = (event) => {
  const data = JSON.parse(event.data);
  if (data.type === 'subscribed') {
    console.log('Interest activated; an authoritative baseline can now be read');
    return;
  }
  if (data.type !== 'event' || !data.event) {
    return;
  }
  console.log('Event:', data.event.type, data.event);
};

ws.onclose = () => {
  console.log('Disconnected');
};
```

#### WS /api/terminal

WebSocket endpoint for an interactive terminal session.

**Query Parameters**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `terminalSessionId` | Required | Connect to a terminal session created through `/api/terminal-sessions` |
| `restore` | Optional | Set to `1` to restore the current screen and scrollback before live output |

The terminal socket emits events such as `terminal.connected`,
`terminal.output`, `terminal.clipboard`, `terminal.error`, and
`terminal.closed`. With `restore=1`, first reset the emulator and size it to
the `cols` and `rows` in `terminal.restore`. Then write each
`terminal.restore.output` frame's `data` verbatim. After applying each restore
frame, reply with `{"type":"terminal.restore.ack","sequence":<frame sequence>}`.
Wait for `terminal.connected` before sending input or resizing to fit the client.
Do not replay prior input or clipboard actions.

---

## Data Types

### File Diff Status

| Status | Description |
|--------|-------------|
| `added` | New file |
| `modified` | File changed |
| `deleted` | File removed |
| `renamed` | File renamed |

### Log Levels

Log levels used in `chat.log` events:

| Level | Description |
|-------|-------------|
| `agent` | AI agent activity |
| `user` | User-initiated actions |
| `info` | General information |
| `warn` | Warning messages |
| `error` | Error messages |
| `debug` | Debug/verbose output |
| `trace` | Detailed trace output |

## Example: start with a plan

Create a workspace chat with `startWithPlan: true`, then send the original
requirements through the normal messages endpoint:

```bash
clanky api chats --method POST --payload '{"name":"Project change","workspaceId":"WORKSPACE_ID","model":{"providerID":"PROVIDER","modelID":"MODEL"},"startWithPlan":true}'
clanky api chats/CHAT_ID/messages --method POST --payload '{"message":"Add a project summary page."}'
clanky api chats/CHAT_ID/plan
clanky api chats/CHAT_ID/status-file
clanky api chats/CHAT_ID/messages --method POST --payload '{"message":"Include keyboard navigation in the plan."}'
clanky api chats/CHAT_ID/messages --method POST --payload '{"message":"Implement the revised plan now."}'
clanky api chats/CHAT_ID/diff
```

Planning supplies first-message guidance, not a separate execution state or a
technical write sandbox. Later messages are ordinary chat; there is no plan
acceptance or automatic implementation endpoint.
