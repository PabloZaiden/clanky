# Chat Trash

Deleting a standalone chat moves it to **Explore** > **Trash**.
Workspace chats and direct execution-server
chats are included. Automation-owned conversations keep their existing
permanent deletion behavior.

Clanky confirms the move once the chat and its dependent chats are in Trash.
Session cleanup can finish in the background without blocking moves of other
chats in the same workspace. Restoring or permanently deleting the chat waits
for its cleanup. A retained Mesh session still requires
[confirmation that remote work stopped](mesh-worker.md#controller-reconnection) before the move.

Opening a trashed chat from the Trash list or sidebar shows its full
conversation in read-only mode (messages, expandable tool details, attachments
and HTML renders) without a composer, with **Restore** and **Delete
permanently** available when the user has write access.

## Recover and delete

- **Restore** returns the same chat with its history, original attachments,
  configuration and retained worktree/files. A chat deleted during active work restores stopped; continue it
  manually. Restoration never automatically resumes an agent or queued input.
- **Delete permanently** removes one trashed chat and attempts to clean up its
  managed attachment copies and managed worktree.
- **Empty Trash** permanently deletes the chats owned by this instance,
  including hidden private chats. New deletions during an empty operation are
  not added to that operation.

Manual permanent deletion requires confirmation and cannot be undone. Shared
repository branches are not deleted merely because a chat used them.

**Permanent deletion is not a text erasure operation.** For individual deletion,
emptying Trash, expiration and workspace deletion, Clanky keeps an account-owned
record of the chat title, project and model context, ordered messages (including
questions and answers), tool names, categories and recorded statuses, and available
usage statistics. This includes dependent chats and available native subagent
transcripts. The record cannot be restored or continued as a chat, and has no
dedicated UI screen, but authorized users and workspace collaborators can browse
and search it read-only through `/api/retained-chats`.
Anything pasted into a message remains in its text.

The record excludes attachments, previews, rendered HTML, tool arguments and
results, raw logs and runtime state. Clanky saves it before removing the live
database entries in the same transaction. If that copy fails, the chat remains
in Trash.

Chats remain recoverable until permanently removed. They become eligible for
automatic removal after 30 elapsed days in Trash. Clanky checks at startup and
every 24 hours, processing bounded batches; expiry is not an exact-second
deadline. Restoring clears the retention clock, and deleting again starts a new
30-day period. Repeating Delete on an already trashed chat does not extend it.

## Workspaces, storage and unavailable hosts

Trash retains chat data, attachments and managed worktrees, so they continue using storage.
Trashed chats do not block workspace deletion. Deleting their workspace also
permanently deletes them, even if their 30 days have not elapsed.

Remote resource cleanup uses the original execution host. Explicit permanent
deletion and Empty Trash remove live chat records even if external cleanup
fails, including when a host is unavailable or a resource reference is broken.
Incomplete cleanup is logged; external resources may remain, continue using
storage and need manual removal. Automatic expiration keeps affected chats in
Trash for retry, and restoration still requires safe disconnection.
Pending Continue from history exports are retained while a chat is in Trash;
their existing temporary-export expiration still applies.
Workspace deletion uses the same best-effort external cleanup policy.

Trash is private to the current user and follows the normal private-item
visibility preference. Deleting a workspace or chat does not roll back unrelated
changes to shared repository files. Chats physically deleted before this feature
was installed cannot be recovered.

## HTTP and CLI

| Operation | Endpoint |
| --- | --- |
| Move a chat to Trash | `DELETE /api/chats/:id` |
| List Trash | `GET /api/trash` |
| Read-only chat snapshot | `GET /api/trash/:id/snapshot` |
| Read-only tool-call details | `GET /api/trash/:id/tool-calls/:toolCallId` |
| Read-only original attachment | `GET /api/trash/:id/messages/:messageId/attachments/:attachmentId` |
| Read-only HTML render artifact | `GET /api/trash/:id/html-renders/:artifactId` |
| Restore | `POST /api/trash/:id/restore` |
| Delete permanently | `DELETE /api/trash/:id` |
| Empty Trash | `DELETE /api/trash` |

These authenticated user routes enforce same-origin checks on browser mutations.
Use `clanky api` and `clanky schema` to discover the same operations from the CLI.

Trash listing returns `{ items, nextCursor }`. `limit` defaults to 30 and accepts
1-100; pass `cursor` from the previous page to continue. `includePrivate=false`
omits chats whose chat or workspace is private.
Each item includes `id`, `name`, `workspaceId`, `origin`, `isPrivate`,
`deletedAt` and `expiresAt`.

With [workspace collaboration](workspace-collaboration.md), the same paginated
list also includes authorized shared workspace chats, with opaque remote chat
references and the controller name in their origin. Restore and individual
permanent deletion route to that controller.
`DELETE /api/trash` and **Empty Trash** deliberately remain local, not a
cross-controller bulk mutation. Unavailable origins produce explicit partial
collection metadata, not an offline inventory.

Permanent deletion and emptying accept an optional empty JSON object.
Cleanup failures do not block these explicit operations; actual chat-record
deletion failures are still reported.

Restore does not return or start a provider session. Use the normal chat endpoints
after restoration. Trashed chats are unavailable through ordinary chat reads,
transcript exports and mutations.

Emptying returns `{ success, deletedCount, failedCount, failures }`; inspect `failedCount` before
treating the operation as complete. A chat removed despite incomplete external
cleanup counts as deleted, not failed. Chat-record deletion failures do not
prevent other selected chats from being processed. Details are bounded to the
first 100 failures; the count includes every failure.

## Retained history API

Purged chat records remain queryable read-only through HTTP, `clanky api`, and
Clanky Control:

| Operation | Endpoint |
| --- | --- |
| List and filter retained chats | `GET /api/retained-chats` |
| Search retained titles and messages | `GET /api/retained-chats/search` |
| Read metadata, retained child chats, and native subagents | `GET /api/retained-chats/:id` |
| Paginate retained messages and tool headers | `GET /api/retained-chats/:id/entries` |
| Paginate per-turn timing, model, and usage statistics | `GET /api/retained-chats/:id/turns` |

All retained-chat routes exclude private chats, chats in private workspaces, and
descendants of private chats by default (`includePrivate=false`). Pass
`includePrivate=true` to include them.

- `GET /api/retained-chats` returns `{ items, nextCursor }` (`limit` 1-100,
  default 30) sorted by `deletedAt` (default) or `createdAt`. Filters include
  `workspaceId`, `parentChatId`, `sourceKind` (`workspace` or `execution_host`),
  `scope` (`workspace`, `subagent`, `side_chat`, `all`; defaults to `workspace`,
  or `all` when `parentChatId` is supplied), `harnessAdapter`, `model`, `from`,
  `until`, and title substring `q`.
- `GET /api/retained-chats/search` requires `q` and returns `{ items, nextCursor }`
  matching chat titles and/or message text (`in=all|title|messages`, optional
  `role`, `workspaceId`, `sourceKind`, `scope`, `from`, `until`) with contextual snippets.
- `GET /api/retained-chats/:id/entries` paginates ordered messages and tool
  headers (`order=asc|desc`, `kind`, `role`, `subagentId`, `fromSequence`,
  `toSequence`).
- Workspace-scoped control grants and [shared workspace collaborators](workspace-collaboration.md)
  can query retained history for their authorized workspace(s), with opaque
  remote references and `X-Clanky-Partial: true` when a remote origin is
  unavailable. Account-wide callers also see direct-host chats and chats whose
  original workspace was deleted (with the preserved `workspaceName`).

