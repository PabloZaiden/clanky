# Architecture and domain boundaries

Use this guide when changing server behavior, persistence, execution hosts,
backends, or realtime. Operational setup belongs in [deployment](../deployment.md),
[harness adapters](../harnesses.md), and [Mesh](../mesh-worker.md).

## Application and layer ownership

Keep Clanky as one Bun application and one binary: `clanky serve` runs the
server and `clanky <subcommand>` runs CLI operations. Do not add a separate
CLI binary, Vite server, or client development server.

The dependency direction is API -> Core -> Persistence:

- API modules validate and authorize requests, map domain outcomes to HTTP,
  and log request outcomes. They do not import persistence or mutate domain
  state directly.
- Core services own validation, state transitions, and orchestration. They
  may use persistence, but not API modules or HTTP response types.
- Persistence owns storage, not transport or request policy.

Browser/server-safe domain types and event contracts belong in `src/shared/`;
public request/response types and schemas belong in `src/contracts/`.
Contracts may depend on shared types, not the reverse. Keep implementation-only
types with their owner and do not add compatibility copies or parallel models.

Local CLI maintenance commands must not initialize the application server or
database unnecessarily. Load the server only for commands that need it and
share the asynchronous route-catalog loader with the Mesh CLI.

## Authorization and route contracts

Application data is private per user; new users start with empty Clanky data.
Declare authorization and same-origin policy on every Clanky route:

| Route | Authorization | Same-origin policy |
| --- | --- | --- |
| Private application route | `auth: "user"` | `sameOrigin: "mutations"` |
| Owner operation | `auth: "owner"` | `sameOrigin: "mutations"` |
| Raw WebSocket upgrade | Intentional user/owner policy | `sameOrigin: "always"` |
| Deliberately public route | `auth: "public"` | `sameOrigin: "never"` |

Public routes require a documented product rationale. Do not apply policy
through a global path allowlist, blanket rewrite, or method-based adapter.
Use Clanky's ownership helpers for additional entity checks. Keep scopes,
schemas, descriptions, tags, and `cliPath` on the route definition; do not
maintain a parallel API/CLI catalog.

### Authentication-method equivalence

API keys, passwords and passkeys are equivalent authentication methods. Authorize the
authenticated account using roles, ownership, credential scopes and explicit
operation/execution policy, not the method that established its session.
Never require WebAuthn provenance, a passkey ID or a passkey-only session kind
for ordinary account operations, including approvals, approval-policy changes,
integration administration and private input. Valid existing browser sessions
do not need a new passkey ceremony to acquire those capabilities.

No authentication method proves human presence, agent absence or stronger authority.
Prevent execution self-approval through canonical automation exclusions and
validated execution authority, not credential-type heuristics. Credential
validation, expiry/revocation and grant ceilings remain required; limited
integration credentials do not become unrestricted account credentials.
Cookie-backed requests retain framework same-origin/CSRF protection, while
explicit bearer credentials use their existing transport policy.

Owner initialization is durable, not inferred from missing passkeys. Existing
accounts migrate without changing account IDs or browser-session epochs, and
credential removal does not reopen anonymous ownership claiming. First-owner
password enrollment is a trusted local CLI operation that atomically publishes
the owner and password, without initializing the application server. Local
preflight through `auth status` reads owner existence, durable initialization
and password presence without creating or migrating the account database.
Local authentication commands and their help are dispatched before loading the
application CLI or route catalog; ordinary device/profile authentication keeps
its existing command behavior.
Password creation/login/change require the framework's exact Origin check. Credential
writes compare both password versions and the account's existing session epoch
to reject concurrent replacement, disable and access reset.

Await API operations before returning their result. Starting a long-running
task may return before completion only when its lifecycle owner handles errors,
persists failed state, and reports progress through public channels. Document
that intentional background lifecycle at the call site.

### Shared application control

Control contracts, direct intents, operation discovery/execution and human
interaction policy belong to the common control core, not Live Voice or a
provider adapter. Canonical Clanky route declarations remain the operation
inventory. Native tools, voice, MCP and deterministic runner IPC adapt that
core; do not duplicate domain transitions or launch an internal MCP server per
execution.

Pass application control as an explicit execution-owned connection, never
derive authority or transport from CLI credentials/environment. The controller
validates the fresh account, active execution source and workspace before
admission and every operation. Local calls use the common owner directly.
Native Mesh calls use a negotiated, signed control-enabled lease over existing
harness events/RPC. Establish its control observation before provider
connection, without awaiting provider initialization or a conversation. Replies
have independent bounded capacity so discovery and waiting operations can
progress. Bind calls to the actual worker and active registration; observation
loss closes the lease without replaying inputs or tool mutations. Keep control
frames out of model/transcript events. Relay header restrictions remain intact;
do not introduce general API forwarding or an independent return route.
See [Mesh control and rollout](../mesh-worker.md#execution-owned-control-tools).

Deterministic `ctx.clanky.call` adapts the same controller-owned authority.
Agent steps reuse Core chat dispatch and cancellation. Typed results use a
step-specific `return_result` tool installed before the provider session.
The selected executor exposes command output and file operations, not ongoing
process stdin: atomic response mailboxes are a host IPC adapter only, never
the control API or its authority. Cleanup owns requests, runner processes and
files; failed delivery aborts the runner. Ordinary project commands and
explicit human CLI/terminal environment retain their contracts.

Authenticated control starts with a fresh user/actor context and
clears inherited workspace and resource-owner state before grant resolution
and dispatch. In-process scheduled executions must not carry their source
workspace restriction into a general control grant; the validated grant owns
the restrictions reapplied by the common control authority.

Resolve internal origin from validated execution metadata, not API-key
associations. Scoped API-key and OAuth authentication remain external adapters.
Optional browser context supplies verified provenance and navigation, never
authority. Workspace grants permit project work, not workspace/access/host
administration. Only admitted native chats may use explicitly classified
workspace presentation operations under a scoped grant, and only in their
own workspace. General grants stay within the real user's in-scope authority,
not wildcard scopes or a fabricated owner. Enforce the immutable grant ceiling
and current source authorization for discovery, referenced resources and every
dispatch, including after approval or private credential entry.
General control uses canonical automation policies, not a second module/tag
allowlist. General-access managed workspace executions are default-allow for
user-facing operations: only verified, currently general-access managed
workspace executions may select a route's execution policy. They can administer
the real user's accounts, integrations, workspace MCP servers, configuration and
transfers, but cannot approve requests, supply private user secrets, or change
approval policy. External integrations keep the default policy. Live Voice
delegates work to its backing chat, subject to that chat's grant.
Every catalogued method must declare a read/write/confirmation policy or an
exclusion reason; missing classification fails initialization instead of
silently hiding a new operation. At the TypeScript level, `policy: "excluded"`
requires an explicit execution decision: either `executionAutomation(...)` to
allow general-access workspace executions or `excludeFromAllAutomation(category,
reason)` with `"infrastructure"`, `"human-only"`, or `"deprecated"` to keep the
route excluded from general-access workspaces too. The running application's
operational catalog is shared with control, including health, configuration and
account administration; private authentication protocols remain outside it.
The compact single-call index uses the same authority as filtered discovery
and execution; abbreviated descriptions never replace exact input contracts.
Internal admission identity stays stable across transport reconnects only for
the same source, permission ceiling and execution-host binding. Domain-owned
pending requests must not be lost merely because a lease reconnects.
Retain the admitted binding separately and reject host, target or revision
changes during live validation, including pending decisions. Live permission
narrowing does not replace that binding or the immutable ceiling.
An ended Automation run cannot authorize further control or pending approvals, even
when its native conversation is retained.
Grant and provenance checks use metadata snapshots, not unrequested transcripts.
Native control has no API-key-expiry reconnect; Mesh lease renewal and owned
conversation recovery remain transport lifecycle responsibilities.

Do not pass deterministic control authority to provider prompts.
Retire old automatic nonterminal API keys and prevent
their reissuance; do not change external integrations, unrelated personal keys
or interactive terminal contracts.

Server control dispatch uses Clanky's authenticated dispatcher with
mandatory operation admission, preserving current account checks and the
application's bound workspace authority. Do not forward unrestricted bearer
credentials or expose arbitrary user-ID impersonation over HTTP. Generic OAuth
and its persistence belong to Clanky; the control core validates workspace/general
selection and owns operation policy. See
[deployment and MCP authorization](../deployment.md#agent-control-and-mcp).

Control sessions own bounded, expiring confirmation requests.
Return pending human interaction without blocking an unattended
agent indefinitely; the session owns detached work, cancellation and cleanup.
Only a separate authorized account interaction can approve frozen work
for execution; its authentication method is irrelevant. A per-user persisted
preference, disabled by default and excluded from execution control writes,
decides whether new confirm-class operations, including those delegated by
Live Voice, need that interaction.
The shared action owner reads it at admission, executes directly when disabled
and reuses the same continuation-aware execution path; it does not create and
auto-decide requests. Existing pending work is untouched. Invalid preference
data fails explicitly rather than disabling approval. Grants, current authority,
target revalidation, private credential entry and provider-specific permissions
remain independent of this preference. Pending requests are single-use and do
not survive restart. Confirmations have a fixed one-hour review deadline; idle
session cleanup retains sessions that own pending requests or running work.
The user-scoped pending collection drives both Settings' Approvals section and Home's
Needs attention through the same user-scoped realtime resource. It excludes
frozen arguments and operation results; individual request reads retain them.
Collection notifications represent pending membership or effective summary
privacy changes, not unrelated work, policy writes or completed-result updates.
Canonical privacy changes, deletions and Trash transitions notify the control
owner, which compares pending privacy before publishing. Initial reads and
reconnect recovery remain authoritative; do not make every browser reread
approvals for generic activity.

Execution-only file transport belongs to the same operation/action owner and
uses the admitted host's executor, never controller-local filesystem access.
Freeze JSON files, raw bytes and declared headers with host-side copying before
approval; retain only file references in public arguments. File/binary responses
(`responseFormat: "file"`) use mode-600 file delivery, staged on the destination
filesystem. Broad configuration reads omit sensitive fields while dedicated
secret-only `GET` endpoints return only their documented JSON secret inline with
`Cache-Control: no-store` and `responseSchema` exposed via discovery. File
transport is revalidated at dispatch and after approval; narrowing
the grant disables it. The action/session owner releases staging on completion,
rejection, cancellation, expiry and graceful shutdown. Pending requests and their
protected staging are not a restart-recovery mechanism.
Private JSON is bounded to 1 MiB and header JSON to 40,000 bytes before copying
and while reading; raw binary input stays streamed. Metadata checks do not hash
contents. No-overwrite responses use the exact-target POSIX `link` utility so a
destination that becomes a directory cannot silently redirect publication.
Mesh read streams release the worker-wide filesystem lock after initialization,
not after consumption, allowing same-host transfer consumers to write. Stream
cancellation and session lifetime remain tracked; mutations remain serialized.

## Execution hosts and workspace paths

Workspace paths refer to the selected execution host, not the Clanky server.
Supported hosts are local and Mesh. Automatic provisioning creates or reuses
a dedicated Mesh worker; its provisioning host can independently be local or
Mesh. Interactive terminal sessions use the same host bindings.
All repository/filesystem operations must use that host's `CommandExecutor`;
local `Bun.file`, filesystem calls, or shell commands are not substitutes.
Prefer the Git service for Git operations and specify the directory explicitly
with `git -C`.

Git command semantics must not depend on transport: local and Mesh execution
share argument, scope and environment validation. Commands start with an
explicit subcommand; managed worktree operations retain their dedicated scope
and supported forms. File selection must preserve literal filenames without
global Git options that could override the selected repository or command
policy. Mesh separately owns authentication, grants, capability negotiation
and bounded RPC delivery; it must not define a different Git dialect.

Workspace IDs provide identity; directories are navigation starting points.
Use names in ordinary UI and show paths only for filesystem work or requested
diagnostics. A workspace directory or explorer root is **not a sandbox**.
Parent navigation, absolute paths, alternate roots, and existing symlink
semantics are intentional, subject to the host account's permissions. Do not
add containment or no-follow restrictions without approval for a separate
restricted-access feature.

This does not weaken authentication, user ownership, host selection, or managed
worktree ownership. Managed `.clanky-*` paths must come from the canonical
Git/worktree domain service, never caller-side concatenation. Construction,
ownership checks, lookup, and cleanup must use the repository directory on
the selected host.

When workspace and execution-host routes offer the same file operation, share
one transport-neutral implementation. Each route resolves its authorization,
executor, root, and response identifiers before delegating; do
not duplicate file logic or substitute local filesystem access.

## Service and backend lifecycles

`ChatManager` is an orchestration facade. Persistence/state writes, lifecycle,
workspace/worktree operations, backend/session ownership, streaming, and
interaction queues belong to their focused services. Do not reintroduce their
mutable maps, transport logic, or transition rules in the facade.

Backend adapters separate process/transport lifecycle, protocol sessions,
event translation, interactions, and provider/capability adaptation.
Backend facades compose these collaborators; they do not own process handles,
protocol/session/run maps or duplicate their logic.
Dependencies are one-way: collaborators must not call back into the facade.

Each mutable resource has one owner. Listeners, timers, subprocesses, requests,
subscriptions, permissions, and session state require deterministic cleanup on
success, failure, timeout, cancellation, process exit, disconnect, and reconnect.
All connection cleanup must be reachable from one teardown path. Bound
accumulated buffers and live connections, and clear losing timeout timers.

Catalog and naming helpers must not borrow a user's chat conversation or
change its working directory. Their conversations use unattended question
policy and retain the same user/host isolation as ordinary execution.

Preserve provider error codes and details. Capability absence must be explicit,
not inferred from a failed request. Keep provider adaptation at its owned
boundary rather than scattering checks through transport/session code.

## Harness execution contracts

Harness events distinguish principal execution from child scopes. Child output
and failures must not enter the parent's transcript or complete its execution;
questions and permissions retain their origin.

Identified native subagent content has its own durable child resource, never
a synthetic Chat row. The existing session-lived Activity observer owns capture
and paginated native-history recovery; browser subscriptions do not own it.
Child reads authorize the visible parent and use the shared transcript SQL,
pagination, lazy tools and versioned realtime. Parent principal filters remain
intact. Child records cascade on final parent deletion and remain hidden in
Trash. Session/host identity separates replaced native generations; unavailable
history or observation must stay explicit rather than becoming empty success.

`message.complete` closes a message, `prompt.complete` closes the principal
prompt, and idle status alone proves neither prompt completion nor descendant
process exit. A native chat's confirmed normal prompt completion remains
nonfatal when individual message completions are missing: checkpoint received
content, retain unconfirmed message identities for reconciliation, and warn
only in server logs. Do not invent message completions or hide transport,
provider or persistence failures. Retained completed-turn messages are separate
from current-turn work, including after recovery: their late content cannot
change the active turn or make an idle disconnect an interruption. Preserve
their active text blocks and use bounded checkpoints, flushing all dirty
messages before observation closes or a recoverable deletion.

Native output and history responses do not inherit composer upload quotas or
fixed byte ceilings. Provider images use validated attachments, not duplicated
Base64 tool output; Copilot's persisted binary references resolve through its
owned event log during recovery. Asset reads can resume after the current end
when later pages reference newly appended assets. History batching targets
create continuations rather than rejecting an otherwise valid large result. Preserve identity,
sequence, MIME/Base64, ownership and interruption checks independently of size.
Shared execution event queues and relay accumulation have no default hard
capacity; consumption-driven transport backpressure still waits for the reader.
This intentionally permits memory growth when output exceeds consumption, so
do not describe the absence of arbitrary caps as immunity to memory exhaustion.

Chats depend on the generic backend contract, not a provider class.
Shutdown records interruption before transport cleanup; native conversation
recovery remains distinct from provider exits outside shutdown.

Session control distinguishes steering from expected-turn admission, unavailable
observation from an empty activity list, and cancellation acknowledgement from
confirmed settlement. Unknown outcomes must not be presented as success.
Checkpoint owned session bindings before observation starts.

Clanky queue input IDs and native admission/delivery references have different
roles. Recovery confirms delivery from matching persisted native user input,
not from an admission reply alone. It must not blindly resend input or create
a replacement conversation. Preserve input correlation across cold recovery,
validate native metadata at the adapter boundary, and fail closed on invalid
persisted input history without overwriting unrelated receipts.

Native executables use the execution host's configured `PATH`, environment,
and directory, not the controller's global CLI installation. Native Copilot
uses attached SDK stdio, not in-process FFI or a detached shared server.
Startup checks authentication and actual CLI/protocol versions; shutdown is
awaited and idempotent. Catalogs query native model/effort metadata, check
transport health, reject unavailable saved choices, and preserve the profile's
reasoning default when no override was requested.

See [harness setup and supported transports](../harnesses.md) for provider
selection. Mesh compatibility changes follow the
[protocol evolution policy](../mesh-worker.md#protocol-evolution).

## Persistence and migrations

Evolve schemas through appended, sequential, idempotent migrations; do not
edit the consolidated base schema for ordinary evolution. Historical no-op
markers preserve deployed version history. Verify significant upgrade and
recovery contracts through the compiled application and public boundaries,
including a second restart when idempotency matters.

### Shared SQL

Write one parameterized SQL statement per application operation where SQLite
and PostgreSQL can preserve the same behavior. Keep necessary dialect
differences at the expression or statement boundary, not in duplicated
repositories. Historical SQLite migrations and engine setup need not be
portable. Do not equate compatible syntax with compatible behavior: preserve
result types, null and case semantics, ordering, and the concurrency guarantees
of each write. In particular, a PostgreSQL transaction at its default
isolation level does not substitute for SQLite's `BEGIN IMMEDIATE` when an
operation checks a condition before writing.

Use `$1`, `$2`, etc. for shared SQL bindings. In an async transaction, pass
its executor through every participating repository call and await those
calls before returning. Do not use the outer connection or a synchronous
SQLite handle inside the callback. The outer connection rejects scoped calls,
and a raw SQLite handle can bypass the queue.

The PostgreSQL Controller holds an exclusive advisory lock from schema
validation through shutdown. Bootstrap and offline import use that same lock.
Connect directly or through session pooling, not transaction pooling. All
protected SQL uses the reserved session; if it is lost, the Controller exits
instead of reconnecting without its lock.

When evolving the logical schema, keep the SQLite upgrade path, PostgreSQL
schema and offline import inventory in sync. Preserve imported credentials,
identities and sequence ordering. This schema is separate from the standalone
relay identity database.

### Upgrade and cleanup safety

Upgrades remove retired Task data rather than converting it into chats.
Historical baseline tables and columns do not imply supported product features.
Cleanup must use the recorded owner and execution host, confirm writer
settlement, and preserve repository roots, shared directories, original or
default/checked-out branches, remote branches and external PRs. Unreachable
hosts, uncertain ownership, unconfirmed writers and resources still in use
remain pending with visible errors; never report them as safely deleted.

Unsupported SSH host bindings and populated retired configuration block
upgrades. Resolve them with the previous application version first; never
silently remap execution to local or discard referenced configuration.
Cleanup and schema retirement must be transactional and restart-safe.

### Persistence safety

Use parameterized SQL and allowlists for dynamic identifiers, including
PRAGMA table names. Do not use `INSERT OR REPLACE`: its delete/insert behavior
can cascade into unrelated data. Use upserts. Decode persisted JSON with
validation and visible warning/error handling so corrupt data does not
silently become valid empty state or prevent unrelated records from loading.

Chat metadata and transcript collections have distinct owners and read paths.
Use metadata-only mutations when transcript bodies are unnecessary; do not
replace transcript counts with an unhydrated collection's length. Writes go
through the controller's state service, preserve execution-host/configuration
fields, and replace changed nested values rather than mutating input snapshots.
Transactional reads must not publish rolled-back cache state. Cache invalidation
must include deletion, ownership/host changes, and reset; external database
edits while Clanky runs are not a supported cache-coherent workflow.

For provisioning and worker updates, commit dispatch intent before a command
can run. After an interruption, a committed intent without a definitive result
means the outcome is unconfirmed, not that the command should be sent again.

For local profiling, the `clanky.chat-metadata-cache` diagnostics channel
publishes operation/count observations without retained history. Keep a
subscriber's channel reference alive; do not expose private cache state as
an API or test contract.

## Application realtime

Use framework resource publications for ordinary entity/collection invalidation
and `useLiveQuery` for reads, or `useRealtimeRefresh` for existing loaders.
Publications, including scheduled/background work, must target the authoritative
current user. Centralize resource names and retained stream classification at
the server realtime boundary.

Custom deltas are reserved for incremental chat/automation-run/provisioning
content where refetching is disruptive. Use bounded, no-history stream adapters,
versioned snapshots/deltas, and authoritative refresh after reconnects or gaps.
Take snapshot content and its position together from the domain owner, not a
delayed persistence checkpoint. Baseline reads follow subscription
acknowledgement; navigation/disconnect invalidate old reads. Supply identity
dependencies when changing entities.

There is no durable global replay log. Internal domain emitters are not a
browser transport or test contract. Do not add a duplicate invalidation path,
independent reconnect timers, fallback polling, or blind mutation replay.
Keep terminal, preview, and Mesh sockets as separate raw transports.

Keep last-loaded UI data during recoverable connection loss and refresh after
reconnection without global/per-resource error noise. Explicit operation
failures and terminal protocol/synchronization errors remain visible.
Remote authentication requests use the same monitored transport as API reads:
a network failure during token renewal must suspend live reads before their
rejection reaches the UI. Authorization rejections retain their existing
session-invalidating behavior; network interruptions do not discard credentials.
Sidebar activity uses compact metadata, not all transcripts. Live transcript
windows stay bounded; older history is explicit. Recovery replaces the loaded
window authoritatively, preserving its coverage rather than unioning stale
records. Public pagination options are in the [API reference](../API.md).

Harness activity and usage publications identify unchanged transcript content.
Chat views refresh their metadata through the summary endpoint for those
notifications, preserving observation freshness without rebuilding history.
Unclassified invalidations and stream recovery still refresh the transcript;
consumers without a metadata reader retain that authoritative fallback.
Summary 404s require confirmation through the authoritative snapshot before
clearing retained state. Successful metadata reads or authoritative snapshot
commits clear obsolete metadata errors.
Unchanged harness projections/checkpoints do not publish changes, but still
validate their current owner and binding. A valid no-op must never be treated
as an invalid session or stop its observers.

## Errors and logging

Classify domain failures by stable typed codes, not human-readable messages.
Preserve causes when wrapping. At HTTP/WebSocket boundaries, map known codes
to intentional safe responses and unknown failures to fixed generic 5xx
responses. Client recovery branches on public codes/status, not message text.
Reuse the shared API response and error-mapping helpers.

Make failures visible without double-reporting them. Transient user feedback
uses framework notifications; persistent page/form failures stay inline.
Do not swallow errors or substitute success-shaped defaults.

Log unrecoverable/unexpected server failures at `error`, expected client 4xx
outcomes and recoverable failures at `warn`, milestones and non-failure
redirects at `info`, control flow at `debug`, and detailed diagnostics at
`trace`. Prefer one failure log at the responsible boundary; lower layers
should add context, not repeat it. Never log credentials or raw secret payloads.

## Proportional concurrency

Clanky is primarily single-user, with occasional collaboration. Before adding
locks, queues, reservations, generations, retries, reconciliation, or a
concurrency review finding, identify independent producers, a plausible
supported overlapping workflow, and its likelihood and user-visible impact.
A possible ordering across an `await` is not enough.

Rare, low-impact conflicts between manual actions may fail visibly and be
retried by the user. Reuse existing lifecycle coordination rather than adding
another queue. Preserve safeguards where provider events, background tasks,
transports, navigation, or shutdown really overlap, especially for data
integrity, authorization, irreversible operations, host identity, and cleanup.

## Avoiding arbitrary numeric limits

Do not invent arbitrary numeric caps or silent truncation on user content,
collection sizes, logs, deterministic output, attachments, terminals,
credentials, invitations, or active resources just to "be safe" or "bound
memory".

A numeric limit is justified only when backed by a concrete constraint:

- **External protocol, provider, or storage limits:** e.g. provider tool-name
  length rules, cryptographic/protocol frame sizes, webhook payload caps, or
  explicitly constrained third-party schemas (such as a question's declared
  `maxLength`).
- **Tight model context budgets:** e.g. Live Voice personal instructions or
  Live Voice operation response budgets where the real-time model has a small
  context window.
- **Security bounds:** e.g. invitation/nonce TTLs, replay-tracking windows,
  upload/transport chunk sizes, or unauthenticated/public request guards.
- **Compact display identifiers or explicit inline budgets with an unbounded
  alternative:** e.g. entity display names, prompt template name/description
  labels, or inline HTML payloads where a file-path alternative exists for
  larger artifacts.
- **Transport chunking and pagination page sizes:** bound each page or chunk
  while allowing callers to paginate or stream arbitrary total volume.

When a feature genuinely needs a new limit, state the specific technical,
external, or security reason in the code or contract rather than choosing an
arbitrary round number.

