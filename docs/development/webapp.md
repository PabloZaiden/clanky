# UI and webapp development

Clanky uses `@pablozaiden/webapp` for the shared application foundations.
This guide records Clanky-specific integration and design decisions; consult
the installed framework guides under `node_modules/@pablozaiden/webapp/docs/`
and exports/types under `node_modules/@pablozaiden/webapp/src/` for generic
framework APIs and conventions.
Clanky's Swift/WKWebView wrappers and their app-specific constraints are
documented in the [Apple app guide](../apple-apps.md), not the framework guides.

## Framework ownership

Use public framework primitives for shell/sidebar, routing, settings layout,
realtime, origin protections, assets, health, and server lifecycle. Do not
recreate them in Clanky or add app-local CSS/DOM workarounds for generic
framework behavior.

Keep the [fixed-scale viewport policy](https://github.com/PabloZaiden/webapp/blob/main/docs/server.md#composition)
in Webapp for integrated/static clients and PWAs, not in Clanky touch handlers.

Clanky owns account identity and roles, permissions, credential persistence,
API keys, device sessions, OAuth, account/administration screens, CLI, and
remote-client authorization. Connect those services to the framework's explicit
request, transport, session, and preference interfaces. Passkey verification
uses the optional framework ceremony helpers. Clanky retains its existing signed
browser-session protocol to preserve active sessions. Password credentials use
the optional framework enrollment, verification and change helpers with Bun
Argon2id; Clanky stores encoded hashes and credential versions. Password changes
advance the existing browser-session epoch and renew the caller's cookie without
revoking unrelated API keys or device sessions. Passkeys remain the preferred
hostname login; passwords also work on HTTPS IP addresses and can be created or
changed by authenticated accounts in existing Security settings. There is no
public password signup, recovery or removal. Password attempt admission is
deliberately unrestricted: Clanky does not apply a limiter or lockout. The
framework's 12-character minimum and 1024-byte maximum remain enforced.
Security settings use the authenticated account's passkey status, independently
of the server-wide flag used to offer passkey login.
Do not add Clanky policies or storage to webapp.

All persistence is selected explicitly, including browser preferences.
Clanky's adapters preserve its existing database and credential/preference
namespaces. A framework composition without an adapter remains memory-only.

Use `WebAppRoute` as the canonical client route model and framework navigation
helpers. Do not add app-owned route unions, hash parsers/serializers, conversion
layers, or direct hash mutation. Replace undocumented legacy routing rather
than retaining a translation/redirect layer.

Never query, portal into, observe, or mutate framework-owned shell nodes to
implement titles/actions or infer theme. Use route-backed sidebar data and
documented header APIs; use public `useTheme()` for JavaScript theme state and
CSS variants when JavaScript is unnecessary. Dark is the no-preference default,
not an override of saved Light/System choices.
Webapp owns the visual-theme workflow and Rounded Graphite default. Clanky
injects its account preference adapter and opts into custom CSS; it retains
its theme-file branding, original preset identity and native recovery entry.

Use Clanky's shared account/configuration and effective log-level state.
Configure the framework through that integration; do not fetch parallel copies
of account configuration or maintain a second preference state.
Application state uses [framework realtime](architecture.md#application-realtime),
not app-owned raw WebSocket subscriptions.

Use readable names and aliases in the UI, not opaque IDs, hashes or SSH-key
fingerprints. Keep technical identifiers in machine-readable metadata rather
than using them as user-facing labels or fallbacks.

## Layout and actions

### Responsive layouts and Duo validation

The framework uses the desktop shell above 800 CSS pixels and the mobile drawer
at 800px and below. Compact wide displays can keep the sidebar and content usable
together without changing sidebar width or safe-area clearance for system bars.
Follow the framework mobile mode instead of adding a device-specific threshold
or shell CSS override.

The code explorer places its file tree beside the editor from 768 CSS pixels,
so an unfolded Duo in landscape can use both panels with the app sidebar
collapsed. Narrower views keep the stacked layout.
In the side-by-side layout, drag the gap between the tree and content to resize
the tree; collapsed and stacked layouts are not resizable.

Settings must adapt to the width remaining after the sidebar and safe areas,
without losing the selected category or draft.

Validate the Duo folded and unfolded, in portrait and landscape, with the
sidebar open/collapsed and the keyboard shown/hidden. Do not treat a wide
viewport as a desktop without checking these states. Side system regions must
not remove top-bar clearance, and the keyboard must not cover the composer.
Keep native inset/toolbar behavior in the [Apple shell](../apple-apps.md);
do not compensate with duplicate native and web safe-area padding.

### Actions and settings

Route views use `Page` as their top-level wrapper. Prefer framework panels,
lists, form groups/actions, danger zones, loading/error states, and code values
before custom CSS. Do not recreate main-content spacing or repeat the fixed
title as an app-local heading; `EntityHeader` is for distinct entity headings.

Declare entity actions through route-backed `SidebarNode.actions`. Framework
sidebar context menus and the active title-bar menu share those actions.
Define chat actions for the targeted chat, not the current selection. For chats
with a sidebar entry, do not register actions separately in the title bar.
Marking an action primary changes its placement, not its availability from the
sidebar context menu.
Framework Pin/Unpin actions remain available in both menus, including when
explicit `contextActions` customize the sidebar menu.
Account-backed clients store pins per user on the Clanky server through an
injected Webapp pin provider. Pin/unpin changes propagate through user-scoped
realtime invalidation; old local pins are not imported. Browser-only external
collaboration clients retain their local provider because they have no account
preferences server. Unavailable references stay saved but are hidden until a
current authorized sidebar node exists; pin snapshots never grant access.
Do not add Clanky shell/header menus or hide a single fitting action behind
ellipsis. Use framework dialogs and menus; they own Enter/Escape behavior,
red/last destructive items, and compact status-dot sidebar badges.

Chat sidebar entries and dashboard chat lists (Home **Needs attention**,
**Activity**, and **Done**, workspace **Activity** and **Done**, and worker
**Chats**) expose **Mark as Done** and **Delete** through framework
`swipeActions` / `SwipeActions`. Drag left to reveal the actions without
selecting the chat or closing the mobile drawer. Active, workspace,
execution-host, pinned, and dashboard entries use the same target-aware
lifecycle actions as the chat menu. Mark as Done remains unavailable for
busy/reconnecting or nonstandalone chats and is absent after completion. Delete
keeps the existing confirmation and Trash behavior; deleting another chat does
not leave the current conversation or dashboard. Obscured private entries and
read-only workspaces expose no lifecycle swipe actions. Keep gesture mechanics in
Webapp, not Clanky renderers or CSS.

Declare one primary header action per screen state through a semantic
`HeaderPrimaryAction` descriptor. Reuse its existing callback or form; leave
the slot empty when the screen has no suitable action. The framework renders
the primary action directly in the header whenever it fits and also includes it
in the header menu (whenever other overflow actions exist or the primary
collapses) and in the native iOS Duo `...` menu without duplicating matching
IDs, while preserving native form validation and submission.

The web header's action-menu trigger uses a bulleted-list glyph. Sidebar and
inline menus retain their existing icons. Preserve the shell's contextual
accessible labels. Supply `systemImage` on page actions for the
[iOS system side bar](../apple-apps.md#apple-apps).

The workspace overview and server use **New Chat**; chat screens do not promote
**Delete** as a primary action and keep it as the final destructive menu item.
Assign semantic `group` and optional `groupLabel` values to `ActionMenuItem`
entries so web menus, native desktop context menus, and the iOS Duo overflow
menu merge related actions by group into labeled sections and keep remaining
destructive items red, headerless, and last. Mark the 2–3 highest-frequency
actions on a screen with `quick: true` (and an `icon` for web) to render a
horizontal quick-action row at the top of web popovers and iOS Duo's native
`ControlGroup`, while desktop right-click menus stay vertical. Entity rows retain
their sidebar context actions. Subpages do not inherit their parent's primary.
On macOS and Linux desktop shells, framework `ContextMenu` presentations bridge
through `window.webappNativeContextMenu` to native platform menus (`NSMenu` on
macOS, `gtk::Menu` on Linux) and fall back to the web menu in browsers and on
iOS/iPadOS.

Workspace menus list **New Chat** first, followed by **New Terminal**.
Open **Automations** from a workspace. Use ordinary chats for authoring.
Show dependencies from the selected definition and actual outcomes from
each run's snapshot. Keep the graph read-only and preserve the list view.
Use the server plan for reuse decisions, not a client prediction. Compare
runs by step and item key rather than display name or position.
Run and step links carry data available through `clanky_read_chat` for
`current`; never prefill or send a message on the user's behalf. File-opening
actions use the label **Code Explorer**. Scratchpad opens from its overview
heading, not the workspace menu. Git-backed workspace overviews expose
**Pull Latest Changes** and **Open in GitHub** as page buttons; pulling retains
its busy state and requires work access.

Server **...** menus and sidebar right-click menus also expose **Code Explorer**
for the selected local or Mesh server, without requiring or creating a workspace.
This is a menu-only action, not a standalone page button. It is disabled when
the server does not accept execution or lacks the required file-operation capability.
The full-tree scan skips unavailable subfolders without an alert; errors
still appear when the initial directory or a folder opened explicitly
cannot be listed. If a Mesh server cannot load the full tree but can list the
initial directory, that view loads folders on demand without changing the
saved preference.

The sidebar opens on standalone chats without a heading. When completed chats
exist, a collapsible **Done** section is docked at the bottom of the sidebar
above **Explore** so users can open completed chats across non-archived workspaces and
workers without reactivating them; the inbox-clear state remains visible when
only completed chats remain. Keep saved pins for completed
chats hidden until they resume. **Explore** lists workspaces, archived workspaces,
terminals, workers, Stats and Trash where available. Search across the
authorized snapshot, omitting obscured items and duplicate results.

Opening a workspace from any entry point shows its overview and scopes the
sidebar to its chats, automations and terminals, with its collapsible **Done**
section docked at the bottom above **Explore**. Workers show only their
own chats, docked **Done**, and terminals. Preserve inherited privacy and access rules.
Lists sort by most recent interaction (the newer of a chat user message
or actual status transition, or a terminal connection, falling back to creation).
Chat status-transition times are persisted server timestamps; assistant output,
tool activity, and writes that keep the same status do not reset recency.
Upgraded chats without a recorded transition retain their user-message/creation
fallback until their next status change. Chats and terminals reuse
the same rich rows: workspace/host and textual status above the title, with
relative interaction time and type/provider metadata below. Automations and
workspace/server rows retain their own presentation.

Ordinary actions, including primary actions, are unboxed icons/clickable labels.
Use public subtle/link/primary variants intentionally; reserve solid danger
for irreversible confirmation. Update/restart is not deletion.

Settings use structured `settings.sections[].rows` with explicit user/admin/owner
scope. Selectors/toggles go in `content`, operations in `actions`, and destructive
operations in danger presentation with framework confirmation. Custom `render`
is an escape hatch only when the row model cannot represent the setting; add
a nearby comment explaining the limitation.
For Clanky's custom Settings route, shared `SettingsView` owns category
navigation and the remembered selection; Clanky supplies filtered sections and
account panels.

Account, logging, passkey, session, API-key, user, and server settings are
Clanky-owned compositions. Keep their policy and data loading out of webapp.
Use the public theme state, Settings layout and fields; do not restyle native
selects or duplicate generic layout behavior.
User-access resets require a destructive confirmation naming the account and
its passkey, password, API-key and session revocation consequences.

Settings have two zones with controls/actions vertically centered and
right-aligned. Keep short fields compact, related fields together, and ordinary
validation/status inline. Dialog actions stay in one right-aligned wrapping
row, not reversed or left-aligned mobile columns.

For an individual setting, put the input in `content` and its buttons in
`actions`; do not place a field-plus-action-footer form inside `content`.
When they share a native form, wrap `SettingsFieldRow` in that form so the
framework aligns the input with the setting label rather than a stacked block.
Let the framework wrap controls below the label when the row has insufficient
space; do not force inline controls at the expense of readable labels.
Use the actual available row width, including the space consumed by the sidebar,
category navigation and safe areas. Short labels must not reserve a wide fixed
column. When even the control group cannot fit, fields and actions wrap within
the panel, retaining action order and right alignment; nested forms must shrink
with the panel rather than overflow it. This behavior belongs in webapp defaults,
not Clanky overrides or a device-specific breakpoint.

## Product presentation

Default to no explanatory UI copy. Operational screens show labels, values,
actions and current state, not paragraphs about mechanics, navigation,
persistence or hypothetical caveats. Show actionable errors and warnings when
their condition actually occurs, not permanently "just in case". Add helper
text only when necessary to enter valid/safe input or understand irreversible
consequences.
Do not use setting subtitles or hints as feature documentation. Behavior,
authorization and storage explanations belong in the relevant guides, not
repeated underneath controls. Keep useful input constraints and counters.
Remove unnecessary text rather than shortening it or moving it into tooltips
or collapsed help. Existing explanatory clutter is not precedent for new copy.

Do not show internal IDs as names or default detail fields. Use workspace/host
names rather than directory paths as identity. Preserve IDs in protocols,
storage, APIs, user messages, code, and raw logs; this is a presentation rule,
not data rewriting.

Transcripts use 18px body text and 16px technical output on desktop and mobile.
Check rendered Markdown, raw text, code, and tool descendants, not just inherited
container styles. Across chat and automation transcripts, visible
timestamps for entries before the current local day include the date and time;
same-day entries remain time-only. Keep the existing timestamp visibility
cadence, and refresh the displayed day at local midnight and when returning to
the foreground. Job lists/progress use compact title/date/status composition;
console output combines streams without extra stream-name prefixes.

Selecting a chat opens it at the bottom, including when returning to a chat.
Keep the composer draft when navigating away and back. While the chat stays
open, follow the bottom only until the user scrolls up. Preserve that reading
position through app switching, resizing, orientation and transcript reflow.
Scrolling and minimap navigation must not change the extent of loaded history.

Reuse the sidebar row control for dashboard work items (Home, workspace, and
server overviews): workspace/host name and status, then item name, then relative
interaction time and type/provider. Do not fork the layout or badge rendering
across surfaces.
Chat rows show a known pull request beside their secondary metadata without
replacing the chat's own status. Keep PR detail links in Repository details,
not inside the sidebar row button. Multi-repository rows summarize the known
PRs by state. Obscured private rows do not show or request this metadata.
Treat PR badges as chat-list metadata. The controller owns discovery and
refresh; sidebar visibility and navigation never schedule PR lookups.

Activity opens through framework entity actions while preserving conversation
DOM, scroll, and composer draft.
Saved subagent selection stays inside that Activity composition. Reuse the
normal shared chat transcript presentation and read actions without mounting
the composer, editable chat lifecycle or input-voice gesture. Keep both parent
and Activity list mounted during child navigation. Child element IDs and audio
ownership must not collide with the hidden parent; use the parent's matching
execution-host/file context, not controller-local path guesses.
Steer is a text-style action below queued input. Admission, native delivery,
and model obedience remain separate concepts.

Chat composers place the conversation-options control to the left of the
message textbox and keep the send/queue/interrupt button on the right. Its sliders icon
distinguishes conversation controls and information from sidebar navigation;
the options panel opens above it, aligned to the left.
Keep this trigger borderless in every state; keyboard focus changes the icon
color instead of drawing a ring.
Send/Queue uses a blue circular button with a white up-arrow in both themes;
disabled colors follow the theme, while the existing Talk gesture remains.
Repository details occupy one fixed-height row while loading and after lookup,
so asynchronous results do not resize the panel. Show the branch without a
label, truncate it and copy its full name on activation. A nonshrinking PR
state icon and linked number share the row, without redundant prefixes.
The shared `FloatingPanel` still owns positioning when other content changes.

Template settings include a default-enabled **Prepare a plan** row with
an enablement switch and the same up/down controls as custom templates, but no
edit/delete controls. Persist its position separately from the custom list;
settings and the selector use the same order, including after re-enabling it.
It appears in the existing selector after preferences first load successfully
and prepends editable guidance without discarding a draft or attachments.
Refresh failures retain the last successfully loaded choices. Custom template
behavior is unchanged. The creation checkbox's one-time guidance is part of
the first persisted user message, not hidden prompt context or a synthetic
system message. A rejected queued dispatch retains that guidance for an
eligible retry; later messages remain unchanged.

Transcript message images load when their entries enter the visible conversation;
non-image files load only when downloaded. Keep attachment bytes out of
snapshot/history/live-message projections and defer
tool-preview detail reads until the user expands the tool call. Reuse authenticated resource helpers,
retain loaded unchanged images across transcript updates, and preserve the
existing click-to-enlarge interaction. Originals and provider uploads remain
unchanged; see [Conversation attachments](../attachments.md).

The shared image preview dialog offers **Download** once its image bytes are
ready. It saves the displayed image with its filename and format, without
re-encoding or fetching another copy on click. Browsers use their normal download
behavior; the Apple apps use their native save/export flow. Opening the image
in a new tab and closing the preview remain separate actions.

## Forms, effects, and feedback

Use public unsaved-change handling for composite settings drafts. Save failure
retains the draft, Cancel resets it, and simple autosave preferences show local
saving/saved/error status. Voice saves its settings together and validates each
saved capability separately.

Workspace Settings keeps one draft across General, Execution, and Maintenance.
Workspace archiving and privacy are controlled only by the **Archived** and
**Private** fields in General and are persisted with the same explicit Save.
Metadata-only saves remain available when the configured execution runtime is
unavailable. Validate execution only when its draft changes, and omit unchanged
runtime fields from metadata updates.
Save stays on the page; navigation uses the framework unsaved-change dialog.
Native validation opens the invalid field's category before focus. Independent
icon actions must not reset unrelated edits; keep the draft locked through
persistence, refresh, and saved-state update. Preserve deletion restrictions
and managed-directory confirmation. Use framework checkbox layout on mobile.

Global Settings remembers its category per app/client server; explicit links
win and unavailable categories fall back to General.

Control authorization uses Clanky's `control-request` and `control-consent`
routes. Request pages show the frozen action, expiry and canonical result;
approval uses a separate confirmation.
**Settings → Agents & integrations → Approvals** places the per-user approval
checkbox beside the pending collection. Use a structured settings checkbox row
and render the collection below it. The control-request route without a request
ID redirects to that Settings category; individual detail links remain valid
and their All approvals link returns there. There is no separate sidebar action
or standalone inbox. Pending requests also appear in Home's Needs attention;
both surfaces use the same user-scoped collection and realtime updates,
with local expiry removal during a connection interruption.
Subscribe to pending-collection changes, not generic workspace/chat/host
activity or policy/result updates. Read initially and after a relevant WS
notification or reconnect; keep the loaded empty/nonempty state visible during
background refresh rather than hiding it or showing initial loading again.
Approval summaries carry effective target privacy and use the shared private-row
reveal behavior, including inherited workspace/host privacy. The collection is
loaded for authenticated controller account clients, independent of API-key or
passkey session provenance. Use Clanky's current user and client
capabilities for availability, not passkey configuration or authentication
flags. See [authentication-method equivalence](architecture.md#authentication-method-equivalence).
Clients without controller capabilities see an unavailable Settings collection
instead of an approval-load error on Home.
OAuth consent reads its opaque request handle from the URL search
query, not route fields, and requires an explicit workspace/general selection.
Never pass that query through request-path logging. Scoped service credentials
live under Settings → Agents & integrations; newly issued tokens are shown
once and are not retained after the dialog closes. Authorized OAuth integrations
are listed there separately, with their selected access, scope and expiry.
Human revocation uses Clanky's grant-management API; no OAuth credentials
are displayed or copied into Clanky settings.
Listing and revoking owned integrations also works with a full-scope native
device session or API key; it does not require a separate browser cookie.

Separate lifecycle/realtime state, transcript/display state, and composer/form
state in large interactive views. Effects must be abortable, guard stale reads,
and keep failures visible. Keep loaded data visible during refresh rather than
flashing initial-loading states. Use shared request/action helpers instead of
duplicating request/error handling.

Transient feedback uses framework notifications, not an app-owned toast
provider or wrapper. Reserve success notifications for genuinely useful
outcomes that are not otherwise obvious on screen (such as clipboard copies,
started downloads, or non-obvious remote/background results like pulled branch
names, verified tool counts, or started worker jobs). Do not show success
toasts merely to confirm routine user-initiated actions whose result is already
reflected in the UI (saving settings, adding/editing/deleting items, marking
done, restoring, dismissing, signing in, or connecting/disconnecting).
Persistent failures stay in inline `ErrorState`/validation; do not report one
failure twice. Effects depend on stable notification methods, not the reactive
notification-list service object.

## Upstream framework changes

Missing generic UI behavior belongs in webapp defaults/public compositions,
not an app workaround. Never add dependency patches, `patchedDependencies`,
or manual edits to installed packages.

Accumulate related upstream work on one dedicated pushed branch for one PR.
Consume first-party packages directly from GitHub commits or release
tags, never npm publication. Prefer explicit SHAs and update `package.json` and
`bun.lock` together. Validate Clanky against each consumed revision; intermediate
stable releases are unnecessary.

During development, pin the exact immutable commit from the upstream PR, not a
feature-branch ref. Clanky may be ready and reviewed against that commit while
the upstream PR remains open, with its review complete and all feedback
addressed. The development pin does not need to be reachable from webapp `main`.

Do not merge the upstream PR or enable its auto-merge until the user explicitly
requests merging Clanky. Approval to implement, open a PR, or prepare it for
merge is not that request; completed reviews and green checks are not merge
authorization either.

When the user requests merging Clanky, complete this sequence:

1. Follow the [PR review and merge rules](../development.md#pull-request-reviews)
   and finish merging the upstream PR into webapp `main`, if still needed.
   Wait for the actual merge; queued auto-merge is not sufficient.
2. Confirm the resulting upstream commit. If squash/rebase merging changed the
   consumed SHA, update `package.json` and `bun.lock` together to that commit.
   Verify that Clanky's final pin is reachable from webapp `main`; an unchanged,
   main-reachable SHA needs no repin.
3. Validate Clanky against the final pin, satisfy Clanky's own review, feedback
   and required checks, and only then merge Clanky or enable its auto-merge.

Before merging Clanky, verify the consumed commit in the upstream checkout:

```bash
git fetch origin main
git merge-base --is-ancestor <consumed-sha> origin/main
```

## Visual validation

Follow the [manual validation policy](testing.md#manual-visual-validation).
For unattended local UI work:

```bash
env -i PATH="$PATH" HOME=<disposable-home> \
  CLANKY_DISABLE_PASSKEY=true CLANKY_DATA_DIR=<disposable-data-directory> \
  CLANKY_HOST=127.0.0.1 CLANKY_PORT=<unused-loopback-port> \
  bun --no-env-file --hot src/index.ts serve
```

Use fresh private directories and an unused port for each validation session.
The clean environment keeps inherited configuration, credentials, worker
lifecycle metadata and XDG paths out of the server; default configuration paths
resolve under the disposable home. Follow the
[isolation requirements](testing.md#isolation-synchronization-and-cleanup)
for the server, browser, and any CLI or data-generation subprocesses.
The demo generator can populate one:

```bash
env -i PATH="$PATH" HOME=<disposable-home> CLANKY_DISABLE_PASSKEY=true \
  bun --no-env-file tests/test-data-generation/generate-demo-ui-data.ts \
  --data-dir <disposable-data-directory>
```

Run the generator before starting the server. It adds four Loopline workspaces
with distinct icons, historical conversations, offline Mesh registrations and
a paused automation.
Only Loopline Studio has a local Git repository. Compare `bun check.js` on
`main` and in `loopline-studio/.clanky-worktrees/demo-downbeat` under the
data directory. Serve the latter directory on an unused loopback port to try
the sequencer through **Previews**. Reloading the fixture replaces demo
history but preserves local edits; use a fresh directory to reset the files.

The devcontainer installs SF Pro regular/italic for Apple-platform previews,
not production distribution. Liberation and Noto Color Emoji remain fallbacks.
Rerun `.devcontainer/install-prerequisites.sh` for existing containers. Installed
fonts are reused; download, extraction and installation errors
stop setup. Font files and Apple's license stay outside the checkout and
production images. The installer uses Apple's current official download. Linux
rendering can still differ from Safari despite using the same font family.

### Bun.WebView browser selection

Use Bun 1.4+. On Linux, resolve Chromium with `Bun.which("chromium")`; never
hardcode a browser path. Preserve the default WebKit backend on macOS. Report
actual browser startup output before declaring capture blocked. Root-container
Chrome may require explicit `argv: ["--no-sandbox"]` in the disposable harness;
do not alter product browser or security settings to accommodate validation.

```ts
const path = process.platform === "linux" ? Bun.which("chromium") : undefined;
if (process.platform === "linux" && !path) throw new Error("Chromium unavailable");
await using view = new Bun.WebView({
  width: 1440, height: 1000,
  ...(path ? { backend: { type: "chrome", path, url: false } } : {}),
});
if (path) {
  await view.navigate("about:blank");
  await view.cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await view.cdp("Runtime.enable");
}
await view.navigate(appUrl);
await waitFor("document.querySelector('main') !== null");
await settle();
await Bun.write(".cache/captures/desktop.png", await view.screenshot({ format: "png" }));
await view.resize(390, 844);
await settle();
await Bun.write(".cache/captures/mobile.png", await view.screenshot({ format: "png" }));
```

Implement `waitFor(expression)` with a bounded deadline and animation-frame
progress rather than arbitrary sleeps. `navigate` waits for load, not React or
API work; settle two frames before screenshots. Await each operation (each kind
has one in-flight slot). Chrome CDP is unavailable with WebKit.

Use trusted `view.click`, `type`, `press`, and semantic CSS selectors. `type`
inserts text without `keydown`/`keyup`; `press` sends shortcuts and submits. If
a control center is obscured, inspect geometry and target its visible child or
coordinates instead of `element.click()`. Screenshots capture the viewport
only. Reduced motion avoids paused Chromium view transitions producing blank
captures. Default storage is ephemeral; pass an explicit isolated `dataStore`
only when verifying persistence.

### Markdown rendering

File preview, chat, and logs share `MarkdownRenderer`. Check unsaved edits,
undo across views, diagram errors, raw mode, and theme changes with disposable
WebView tooling. Code-block copy must return the whole block without fences
or trailing whitespace; the upper-right copy control stays visible during
horizontal scrolling. Check actual technical text remains 16px.

When upgrading Mermaid, render the first diagram **after** Monaco initializes
in both development and the standalone binary. A dependency's interaction with
Monaco's AMD loader must not be worked around by changing the global loader.
Keep diagram measurement free of transitions that interpolate SVG geometry.
