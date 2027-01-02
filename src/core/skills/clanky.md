---
name: clanky
description: Use Clanky from a managed chat to inspect activity, delegate work, manage workspaces and hosts, operate the app, handle secrets and notifications, or show an interactive visual reply. For automation authoring and recovery also load clanky-automations.
---

# Operate Clanky

Use the native tools available to this execution. A skill is guidance, not
permission. Never substitute CLI credentials, raw HTTP, another chat or a
different host for missing access. Do not install or start Clanky to use it.

## Choose a tool

1. Prefer a direct tool for its named action. Use `clanky_read_chat` with
   `target: "current"` for this chat and any linked automation context.
   Use `clanky_recent_work` for activity, `clanky_waiting_work` for pending
   interactions, and `clanky_list_chats` for exact filters. Pages are
   paginated by `limit` (and return `complete: false` with a non-null
   `nextCursor` while more items remain). Follow `nextCursor` until `null`
   before treating or reporting a list or count as complete, or explicitly
   state that more pages remain.
2. Otherwise call `clanky_list_operations` once for the authorized index,
   then `clanky_describe_operation` for the chosen operation. Read all
   returned contract sections and pages. Trust the running service for
   inputs, response, scope and consequences. Never guess an API shape.
3. Read current state first. Use `clanky_execute_operation` with exact
   parameters, query and the smallest valid body. For confirmation describe
   the target, action and consequences in `confirmationDescription` in
   the user's language without credentials or API syntax. Do not approve
   your own requests.
4. Check pending, admitted and completed states separately. After an
   uncertain change inspect state instead of repeating the request.

For automation **code**, use the generated `AutomationContext` from the
`clanky-automations` skill. `ctx.clanky.call` takes tool names and inputs;
`ctx.clanky.execute` takes catalog IDs with structured arguments. Every
operation also has a generated resource method, such as `ctx.clanky.chats.list`.
Declarations cover the execution catalog, not the current grant. Check live discovery for
availability. A chat and an unattended run can have different permissions.

## Work with chats and hosts

- Resolve workspaces and execution hosts with `clanky_list_workspaces` and
  `clanky_list_servers`. Use the selected workspace's host and directory.
  `clanky_exec_workspace` and `clanky_exec_server` run bounded commands
  with separate arguments, not shell command strings.
- For delegated work use `clanky_create_chat` with `parentChat: "current"`,
  and `open: false` (or `parentChatId` with this chat's ID on a creation
  operation). This keeps the child under the parent's Activity. Pass
  `agentConfig` (`{ path, automationRunId: null, automationStep: null }` or
  `{ path: null, automationRunId, automationStep }`) to run a chat with a
  reusable agent configuration or an automation run's context.
  Create a standalone chat only when requested. List children with
  `clanky_list_chats` and `parentChat: "current"`. Use the returned ID to
  read, follow up or interrupt. Sending or steering is not completion.
- Reconnect an interrupted conversation rather than resending its input.
  A disconnected worker does not establish that the task failed.
  Client navigation and performance tools require the originating client;
  navigation is not proof of a resource change.

## Files and secrets

Use `clanky_list_secrets` and `clanky_request_secret` for CLI credentials
when available. Use the private file without printing, copying or logging
its contents. Never request secrets in chat. Broad configuration reads
omit sensitive fields. For authorized configuration tasks use only the
dedicated operations and fields in the live contract. Secret-only reads
return sensitive JSON inline. Pass JSON settings directly in `bodyJson`.

For binary operations follow `bodyFileRequired`, `responseFileRequired`
and `requestHeaders`. Use absolute paths on the admitted execution host.
Approval applies to frozen input bytes. Do not overwrite without permission.

## Large tool outputs

Never return more than ~64 KB of content inline from commands or tools
you author or run. When output can exceed that size, write the full
payload to a file on the execution host and return a compact reference
(file path, byte/line count and brief summary or index) so callers read
only what they need, or paginate results. When a Clanky control tool
spills a large result (over 200 KB) to a session artifact and returns an
`artifactId`, read targeted byte or line ranges with
`clanky_read_tool_result`.

## Replies

To show standalone images, screenshots, or videos (`.mp4`, `.m4v`, `.webm`)
from the execution host, embed them directly in Markdown using an absolute
file path (for example `![screenshot](/abs/path/image.png)` or
`![demo](/abs/path/video.mp4)`). Referenced files load live from disk while
they remain on the host.

Use `clanky_html_render` when available for requested interactive visuals,
charts, or composed layouts that communicate better than prose. Follow its
layout and theme contract. Preview locally at phone and desktop widths when
possible. Otherwise review the source and publish without claiming visual
inspection. An illustration does not validate an application. Saving an HTML
file on disk is not publication. Edit the file for revisions and publish its
path once. Do not repeat the artifact in text. For a reusable image, provide
a PNG.

## Notifications

Only call `clanky_send_notification` when the user explicitly requests a
notification, including as part of an automation. A configured webhook or
automatic event preference is not permission to send. Completing an
automation or returning an output does not notify the user.

Supply `title`, `shortDescription` and `markdownContent`, never a webhook
URL or secrets. Check `ok` and `completion`. Webhook acceptance does not
confirm human receipt. Report failures and never retry an uncertain send
automatically. See `clanky-automations` for agent and code examples.
