# Voice input, Live conversations and spoken playback

Clanky uses the configured OpenAI-compatible provider for audio transcription
and for generating concise spoken summaries. Text-to-speech runs locally on the
Clanky server with Piper.

When summary playback is available, the `Read summary` control appears as soon
as an assistant message contains text, including while the response is still
streaming. Playback started mid-stream summarizes the text available when
clicked; later response text is not appended.

## Provider settings

Voice is optional and separate from workspace agent models and authentication.
In **Settings → Voice**, configure the provider URL and API key and the
capabilities you want: transcription for **Talk**, shared text generation for
summary playback/translation, or Live and its shared text-model name for
**Live Voice**. Unused model fields can remain blank. Validate the capabilities
you configure after changing their settings. One **Save** persists
the whole form, including optional independent Live credentials; it does not
automatically validate any capability. Use **Validate** beside each model on
saved values. **Cancel** discards the draft; navigation asks before discarding
unsaved changes and failed saves retain the draft.

Blank key fields preserve saved keys. Use the explicit remove-key checkbox and
Save to clear a key. Provider and independent Live keys are cleared separately.

Provider URLs must use HTTPS and may point to public services, `localhost`,
or private-network addresses, including independent Live endpoints. Connections
originate from the Clanky server: `localhost` refers to that server, not the
phone or browser. The server must trust the provider's TLS certificate.
Each signed-in user can configure their own endpoints; deployments must account
for those users being able to connect to services reachable from the server.

In **Settings → Chats → Translation**, select up to two distinct languages
and enable translations. Translations are disabled until you opt in.
Assistant response blocks in chat and automation-run transcripts show an
on-demand action named after each selected language. Translation sends the
selected block's text to the configured, validated shared text-generation model.
Clanky returns the result to the browser for display in that block only; it does
not modify or persist the original conversation. The configured provider receives
the selected text and applies its own data handling.

The `languageHints` setting applies to provider-backed transcription. Piper
detects the speech text's language locally and does not use those hints.

The single text-generation model must support **Responses API**. Capability
validation, spoken summaries, and Live delegation use that same configured
model. Voice-provider requests use `/v1/responses` (Azure:
`/openai/v1/responses`), with the model or deployment name in the request body.
Clanky does not fall back to Chat Completions. Transcription routing is
unchanged.

Shared text generation explicitly requests `reasoning: {"effort":"none"}` for
validation, translations, Piper summaries and Live delegation. The provider
must support this setting; Clanky does not silently retry with model-default
reasoning. This does not change independent workspace agents' model preferences.

## Live voice

Live has two modes selected automatically from your current view, separate from
**Talk** (record, transcribe, send), Piper read aloud, Quick Chat and native
Control chats. Start it with the microphone button immediately left of Quick
Chat in the sidebar.

- **Chat-bound Live voice:** When started inside an owned,
  writable chat, Live binds directly to that chat and uses the chat's own agent,
  model, workspace and tools as its reasoning and action backend. Recent chat
  text seeds the initial voice context, messages sent to the chat are saved
  cleanly in the transcript while the harness receives concise voice-turn
  guidance (preferring spoken summaries and avoiding blocking interactive
  prompts), and tool progress plus completed, cleaned assistant replies are
  delivered back to GPT-Live via `session.thinking.append` and
  `session.commentary.append`.
  - When a shared text generation model (`models.text`) is configured,
    chat-bound Live uses `responses` delegation with a lightweight intent
    redactor (`send_to_chat` and `keep_in_voice`). Voice acts as a
    conversational companion that strips filler, self-corrections, and
    verbal/visual trigger rules before sending a clean, self-contained request
    to the chat agent, while keeping brainstorming and deferred rules in voice.
  - When `models.text` is blank, chat-bound Live falls back automatically to
    `client` delegation and forwards spoken turns directly to the chat without
    requiring a separate text model.
  - Navigating to another view keeps the call bound to that chat; ending the
    call never cancels running chat work.
- **Global Live voice (`responses` delegation):** When started outside a chat
  (such as on Home, a workspace, a server or Settings, or on a read-only chat),
  Live runs as a global Clanky assistant backed by the configured shared text
  model. No workspace agent or native adapter is required.

The assistant can discover your chats, workspaces, servers and execution
hosts; read their state and content; create and manage work; send or queue
instructions; answer interactions; and navigate the originating client. Common
intents are available immediately; uncommon operations discover exact per-method
contracts from Clanky's real framework route catalog, not a separate endpoint
list. Existing user ownership, scopes and selected-host
execution still apply. Credential management, raw transports, uploads/downloads
and browser media are not ordinary JSON assistant operations.

The application-control contracts and execution are shared with native agents,
external MCP clients and deterministic programs. Live combines the shared
application tools with UI context, UI actions, selective watching and goodbye.
Direct common requests add no mandatory discovery/model rounds and do not go
through MCP. Visual approval and
voice-specific result/presentation budgets retain their existing behavior.
See [agent control and MCP](deployment.md#agent-control-and-mcp) for external
authorization and nonvoice human requests.

Live and its delegated model are instructed to express your requests directly
to the recipient, not narrate them as "the user asks". For example, "Ask the
Backend chat to review the timeouts" becomes "Review the timeouts". This applies
to chat messages, initial messages and follow-ups,
preserving your language, intent, details and constraints without adding
requirements or commitments. Reported speech is reserved for an explicitly
requested quotation, summary or relay of another person's words. Approval
requirements and confirmed-result reporting are unchanged.

In **Settings → Voice → Live Voice**, **Voice** selects the GPT-Live output
voice (by name, language/region, and presentation) sent in
`session.audio.output.voice` for your next call and Live validation. Leave it on
**Provider default** to omit `session.audio` and let the provider pick its
default voice (`marin`).

In **Settings → Voice → Live Voice**, **Personal instructions** stores up to
**4,000 characters** privately for your user. Use it for language, tone, form
of address, speaking pace, pronunciation, response length and listening style.
For example:

```text
Speak Spanish using voseo. Be calm and direct.
Start with the result; use one or two sentences for routine questions.
Give me time when I pause to think, and use few listening acknowledgments.
```

Save applies these preferences to your **next call**, not a call already in
progress. The text is added as a separate section of the Live model's
`session.instructions`; it does not change the delegated text model's prompt,
workspace agents, tools, permissions or visual approval requirements. Leave
it empty to keep the default behavior. The configured Live provider receives
this text when you start a call; do not include credentials or secrets.

In **Settings → Voice**, configure a Live model/deployment (and optionally a
transcription model and shared text generation model). Chat-bound Live voice
requires only the Live endpoint, API key and Live model; global Live voice
outside a chat also requires the shared text generation model. Reuse the
existing voice provider URL and saved key, or configure an independent HTTPS
endpoint and encrypted key for Live. When the Live endpoint is independent and
a shared text model is configured, both the Live model and the shared text
model must be accessible from that endpoint (for global Live voice and
chat-bound intent redaction; leave the shared text model blank to use
Live-only `client` delegation).

The endpoint must implement GPT-Live with WebRTC, authenticated sideband and
delegation (`responses` for global calls and chat-bound intent redaction when a
shared text model is configured; `client` for Live-only chat-bound calls), not
merely offer a compatible `/responses` route.
Compatible URL roots include `https://api.openai.com/v1` and an Azure OpenAI
resource with `/openai/v1`. There is no Azure-only model or workspace setting.
For Azure, use the deployment names. Live validation opens a temporary
WebRTC session, checks authenticated sideband access, and closes the session.
The Settings browser creates a temporary offer with an audio transceiver and
`oai-events` data channel, gathers ICE, then closes its peer. Validation does
not request microphone permission or send audio. Function access is exercised
when the shared text model uses a tool. The provider must support strict
Responses function schemas, including nested `anyOf` navigation variants;
successful connection validation alone does not verify function execution.

Each new call opens expanded in a full-width rectangular bar flush with the
bottom and both edges of the main content area, with no rounded corners or
exterior gaps. Its controls remain inside the mobile safe area.
The desktop bar uses the framework's full sidebar-tabs strip height, including
its padding and border, so their upper dividing lines align exactly.
It overlays whatever screen is open, including its composer, and remains
available across navigation, with the sidebar closed, in a fullscreen terminal,
and on desktop or mobile. It shows
connecting/listening/speaking/processing/muted state, new conversation,
mute/unmute and stop;
connecting can be cancelled. Buttons retain tooltips and keyboard focus feedback.
During delegated lookups/actions, the expanded bar also shows the model's brief
intention in the user's language, when supplied. The description has its own
full-width row on mobile and sits between the status and controls on desktop.
It wraps without clipping or squeezing the controls, with reserved mobile space
even between actions. This is a bounded current-action label, not a transcript,
history or a claim that the work finished.

**Minimize Live voice to sidebar** moves the controls to the existing position
above the sidebar version without ending or muting the call. **Expand Live
voice** moves them back over the main content and dismisses the mobile sidebar.
In minimized mode, open the sidebar to reach the controls. **Stop Live voice**
is a separate action that ends the call. **Mute** disables microphone input
without stopping spoken output. If playback is blocked, use its speaker button
(**Enable Live audio playback**).

The call remains active across in-app navigation in its originating tab. Stop
releases the physical microphone and camera promptly and closes media and
sideband without cancelling delegated chat work. To stop that work, request its
normal interrupt/stop operation explicitly. Talk and Piper cannot start while
global Live owns audio. Starting Live stops active summary playback; it reports
a conflict instead of discarding an ongoing Talk recording or transcription.

### Live video and app audio

When the configured Live model negotiates WebRTC video (for example,
`gpt-live-1.2`), the active Live controls expose a video source picker next to
mute. Camera or screen permissions are requested only when you enable video;
audio-only Live models hide the video button and keep working normally.

- **Camera and screen sharing:** Switch mid-call without reconnecting between
  your camera and a shared screen or window. On Clanky Desktop for macOS, the
  video picker lists your displays and open windows directly through
  `ScreenCaptureKit`; on desktop web browsers, **Share screen** opens the
  browser screen picker (`getDisplayMedia`).
- **Floating preview (PiP):** Turning video on opens a floating preview at the
  bottom-right above the Live bar (and stays visible if the Live bar is
  minimized to the sidebar). You can hide the preview into a compact chip
  without stopping video, or stop video directly. Front camera previews are
  mirrored locally while unmirrored frames are sent to the model; shared
  screens are shown unmirrored at full aspect ratio. When multiple cameras are
  available, the preview shows a **Next camera** button to cycle cameras on the
  fly.
- **Delegation with video active:** In global Live mode (`responses`
  delegation), the Live provider forwards sampled frames automatically. In
  chat-bound Live mode with a text redactor model configured, the model decides
  whether to attach a fresh JPEG snapshot (preserving higher resolution for
  shared screens) via `send_to_chat`'s `includeVisualSnapshot` parameter; when
  no text redactor model is configured, Clanky attaches a current frame
  automatically on each delegated turn.

Active Live calls on desktop also expose an **App audio** picker next to mute
to let Clanky listen to another application (for example, Microsoft Teams,
Google Meet, or a browser tab) alongside your microphone:

- **Mixed audio, anti-echo, and Mute:** Your microphone and captured app audio
  are mixed into a single Live input stream with delay-tracking adaptive echo
  cancellation (NLMS) and residual suppression so Clanky's own spoken replies
  do not loop back when relayed through a call, while still allowing remote
  participants to barge in naturally. The Live voice indicator reacts in real
  time to incoming microphone and app-audio levels. The single **Mute** button
  mutes both your microphone and captured app audio together without stopping
  Clanky's spoken playback.
- **Group-call behavior:** Whenever external app audio is active, Live hears
  the full conversation as background context, stays silent during
  human-to-human discussion, and replies concisely (1–2 sentences) when
  addressed as **"Clanky"** or asked to act. Stopping app audio (or closing the
  captured app on macOS) returns immediately to normal one-on-one conversation.
- **macOS Screen Recording permission and quick resume:** On Clanky Desktop for
  macOS, per-app audio capture and display/window sharing use a single macOS
  **Screen Recording** permission, display native application icons, filter out
  system/auxiliary windows, and stop automatically when a captured app or
  individual shared window closes. If you restart Live during the same app
  session, a one-click **Resume** action restores your previous camera, macOS
  screen/window, and app-audio selection without reattaching automatically.
  Ending the call immediately releases the microphone, camera, screen stream,
  and app-audio capture.

### Talk from the composer

The composer's **Conversation options** panel ends with **Template** on the
left, followed by spaced SVG icon actions: the microphone starts **Talk**, when available, and
the rightmost paperclip attaches files.
Both keep tooltips and accessible names.
With an empty draft and Talk available, hold the **send arrow** until a
microphone button appears above it. Drag the mouse or finger onto that button
and release to start the same record/transcribe/send flow. Releasing elsewhere,
Escape, or a cancelled pointer gesture dismisses it without sending a message.
A short click still sends normally; holding the conversation-options button
has no new gesture. The send-arrow gesture is unavailable while the conversation is
active, another composer operation is busy, or Live owns audio.

Stop the recording to transcribe and send it; cancel it to discard the recording.
Talk still requires an empty draft, including no attachments. Its menu action
remains available while a conversation is active to queue a dictated message
(which can then be steered like a typed queued message) and stays
keyboard-accessible.

### Continuing a recent Live conversation

If you start Live again less than **10 minutes after the previous call ended**,
it continues your recent conversation, including references to work you created
or discussed. Each subsequent Stop starts a new ten-minute window; at ten
minutes or later, Live starts a fresh conversation. This works across tabs for
the same signed-in user, but controls always belong to the new originating tab.

For **chat-bound Live Voice**, closing and reopening Live on the same chat
within **60 minutes** resumes seamlessly: Clanky retains bounded in-memory
voice-only exchanges and the chat watermark per user and chat, separates prior
context from any chat activity that happened while voice was closed, deduplicates
already-settled assistant messages, and appends a startup/resume boundary so the
assistant waits silently until you speak or a new live chat reply completes.

To start over during an active call, use the circular-arrow **New Live
conversation** button in the expanded bar. It is not shown in the minimized
sidebar controls; expand Live voice to access it. The server closes the previous
provider session and starts one without its conversation text or remembered work
references. Audio briefly reconnects, but the browser keeps the same microphone
capture, audio player and mute state without requesting microphone access again.
GPT-Live does not support clearing history within an existing provider session.
The controls stay in their current location; chats and delegated work are
unaffected. The button is disabled while connecting, changing conversations or
ending a call. Stop or leaving the page cancels the change without restarting
the microphone.
Subsequent ordinary starts continue this new conversation instead of the old one.

Restarting requires an explicit click and never automatically turns on the
microphone. Pending approvals and watches do not carry over, and
previous actions are never automatically repeated.

When **Require approval for agent and voice operations** is enabled in
**Settings → Agents & integrations → Approvals** (disabled by default),
destructive actions, arbitrary commands, permission changes and autonomous
execution require a **visual approval dialog** in the originating tab. The
dialog shows a short model-written description in the user's language, with
the named target and important consequences, plus **Approve** and **Reject**.
It does not show API endpoints or JSON payloads. The model supplies the text
alongside the actual arguments in the same turn; both are frozen together.
The original API validator, including cross-field requirements, is checked
before approval is requested; hidden browser-supplied inputs are not model
arguments. The server rechecks the target before dispatch. The model cannot
approve the operation or override its arguments after approval. When approval
is disabled, confirm-class Live Voice operations execute directly within the
user's permissions. Chat creation resolves the selected workspace or host,
the workspace's most recently used model (or default connected model when none
is available), and effective defaults.

### Direct common operations

Common intents are available to the textual model before discovery.
Their names below have the `clanky_` prefix:

| Tool | Useful operation |
| --- | --- |
| `recent_work` | Recent chats by actual activity, with Voice status categories and bounded literal previews. |
| `waiting_work` | Questions and permissions needing input, with Voice status categories. |
| `list_chats` | Filter chats by workspace, exact name or raw status; results include a Voice status category. |
| `read_chat` | Raw and Voice status, pending interactions and latest or earliest literal conversation. |
| `send_chat_message` | Send one instruction to a named, identified or selected chat. |
| `steer_queued_chat_message` | Steer an existing queued message into a streaming chat execution without resending it. |
| `create_chat` | Create in a workspace or on an execution host; optional initial message and opening. |
| `interrupt_chat` | Interrupt active chat work, independently of stopping voice. |
| `update_chat_lifecycle` | Mark a standalone chat done or move it to recoverable Trash after visual approval. |
| `respond_chat_interaction` | Answer a specific or uniquely pending question, or decide a permission. |
| `list_workspaces` | Owned workspace metadata and execution context. |
| `list_servers` | Local and Mesh hosts, without probing or credentials. |
| `create_workspace` | Create at an explicit directory on a selected host with an explicit adapter/provider. |
| `get_ui_state` | Fresh acknowledged route/selection and relevant browser preferences. |
| `ui_action` | Open a named chat/workspace/server/host, or use canonical client actions. |

Read/action targets accept an ID, exact name and optional workspace, or
`current` for the originating client's acknowledged selection. Names are
resolved locally through authorized reads; an ambiguous name returns safe
candidates instead of choosing a match. The model should pass the user's name
directly, not list resources just to obtain IDs. A query for pending questions
and permissions uses one `waiting_work` call.

Voice work results preserve the API's raw `status` and add `voiceStatus` for
simple spoken categories. Chats map `streaming` and `waiting` to `active`,
`idle` to `idle`, `done` to `done`, and `starting`, `interrupting`,
`reconnecting`, `stopped` and `failed` to `error`. For broad category questions such as “active
chats”, leave the exact raw `status` filter null and use `voiceStatus`; do not
filter on a made-up raw state such as `working`.
For hosts, `current` requires an execution-host selection.
The fresh route's host kind and ID are
matched against authorized resources, never guessed from a name.

Creation resolves real connected models, branches and effective defaults.
Unavailable remembered models
require clarification rather than silent replacement. Workspace creation
requires the execution host, directory and adapter/provider; cloning,
provisioning and other uncovered operations use the catalog fallback.
An explicit worktree request for a directory workspace or a workspace with
worktrees disabled is rejected before visual approval, not silently changed.
Compound chat creation freezes the optional message/open intent and its
additional user-language description in the same visual approval as creation.
Rejection executes no stage. Approved stages are individually authorized and
occupy one mutation queue slot through the navigation acknowledgement. Other
queued writes wait until the compound action completes or fails. Stages return
their outcomes, including partial failure; they are never replayed.

The session combines these direct intents with the existing
selective `watch_work`, the generic list/find/describe/execute tools for
uncovered intents, and the `clanky_accept_goodbye` lifecycle tool.
For an uncovered intent, call `clanky_list_operations` alone to receive the
complete authorized compact index in one result, then describe the selected
operation's exact contract before executing it. The index abbreviates
descriptions, not the set of operations, and fits the existing Live output
budget. Mixing it with other calls returns an explicit request to call it alone;
it never silently substitutes a paged catalog. Reuse the index instead of
repeated keyword searches. This also exposes framework health/version and other
ordinary operations within the user's real permissions; private authentication
and credential protocols remain excluded.
Direct tools skip model-side discovery, not authorization, credential exchange
or visual approval. API results distinguish completed operations from admitted or
queued background work. Entity navigation refreshes its shell data and reports
opened only when the originating tab has committed the route and target data.
Selective watches reread authorized state without streaming all chats'
transcripts. Adding several watches either installs the complete authorized
batch or leaves existing watches unchanged. If a mutation's result is uncertain,
inspect its state before repeating it; Clanky never automatically replays mutations.
The execute tool's required `confirmationDescription` is 1–500 trimmed
characters for `confirm` operations and `null` for other automation policies.
It is separate from the ordinary operation's API body.

`update_chat_lifecycle` supports only `mark_done` and `move_to_trash` for
standalone chats. Marking done does not interrupt active work; the chat API
rejects busy or reconnecting chats. Moving a chat to Trash stops active work
and keeps its history and worktree recoverable for 30 days, but requires the
originating user's visual approval. This tool cannot set runtime statuses or
permanently purge chats. Automation chats are
excluded because their existing delete path is permanent.

`steer_queued_chat_message` operates only on messages already in a chat queue.
With `messageId: null`, it proceeds only when the chat has exactly one queued
message; if several exist, it returns bounded candidates and requires a
specific ID. Steering requires a streaming execution and a backend that
supports native steering. The result reports admission, not delivery or
completion; do not resend a message when admission is uncertain or rejected.

After a clear farewell (such as “chau”, “chao”, “adiós” or “hasta luego”) or
direct request to finish, call `clanky_accept_goodbye` by itself without a
separate spoken response. Do not call it for an opening greeting or pause; a
verbal promise to finish is not a substitute for the tool call. After calling
it, do not use more tools or add speech.
Delegated chat work continues.

Live selects [compact API representations and literal conversation
pages](API.md#compact-reads-and-literal-conversations) from the same route
contracts used by ordinary API/CLI clients. Listings do not carry expanded
runtime state. Large prompts, questions, files and tool outputs use targeted
sections and resumable content parts. Conversation review returns the actual
human-readable exchange, not tool events or an AI-generated summary. The model
must follow `nextCursor` until it is null before claiming complete coverage.
Operation descriptions can also be read as separate query/body contract pages;
large client preferences use route/preferences sections.

Direct conversation reads default to a bounded **latest** selection, not a
walk through the whole history. `omittedEarlierMessages` distinguishes complete
delivery of that selection from complete history. Recent-work previews select
the last two messages. Work overviews select chats, expose coverage and
`limitPerKind`, and continue that activity-ordered selection with `nextCursor`.
Server listings use the execution-host collection and its cursor. These reads
are not atomic cross-resource snapshots.
If previews or persisted state are unavailable, the result says so explicitly.

Each delegated response admits at most eight function calls. Clanky budgets
**28,000 UTF-8 bytes for the complete serialized result batch**, including
JSON escaping and provider envelopes, below the provider's 32,768-byte queue.
The API read budget is allocated according to the number of calls in that
batch. Only one batch is queued until the provider acknowledges its next
response, including when delegations overlap. Selected-work observers read
compact status/input counts instead of whole harness snapshots.

An unexpected oversized result explicitly reports that its data was not
delivered while retaining the operation outcome. Inspect the target with a
targeted read; never replay a mutation to recover omitted data. Diagnostics
record canonical tool/operation identifiers, a hashed request correlation and
wire-byte counts, not result bodies or private credentials.

Browser microphone permission, HTTPS (or localhost), provider connectivity and
audio playback permission are required.

### Response latency and feedback

Before delegating a Clanky lookup or action, Live is instructed to speak a brief
acknowledgement, such as "I'll check." It must not claim completion before the
tool result, repeat the acknowledgement for every tool, or read internal API
details aloud. The sidebar's processing state remains visible while a delegation
is pending. Spoken acknowledgement is generated by the Live provider, not a
local prerecorded sound.

Local data access is only part of a voice answer. Operation discovery, contract
description, execution, pagination and the final explanation can require
several separate text-model rounds for uncommon or oversized requests. Direct
intents remove common discovery/description rounds and select recent conversation
locally. One useful tool round normally still needs **two text-model responses**:
the function call and the final answer from its result. Disabling reasoning
does not eliminate those network/model round trips, approvals or remote work.

The server's `core:live-voice-latency` INFO records distinguish:
- Delegation start/end, call ID and hashed delegation correlation.
- Text-response round, admission wait, first output, response duration and
  available input/output/reasoning token counts.
- Canonical tool name and hashed request correlation, queue wait, local
  execution/serialization duration, outcome and serialized result bytes.
- Function-result batch continuation and its total wire size.

`admissionMs` measures delegation/continuation until the provider reports
`response.created`; `modelMs` measures from that event, not from the preceding
request. `queueMs` includes waiting for the entire model function batch to
finish before execution. `toolMs` includes local execution and serialization.
Tools can overlap, so summed tool durations are not a non-overlapping wall-clock
breakdown. Missing provider token counts are `null`, not assumed zero. These
records do not measure microphone, ASR, audible playback or physical devices.
Direct shared text requests also log duration and usage under `core:voice-text`.

Keep the server log level at **info or more verbose**. Records appear in server
stdout/container logs. To retrieve them through `GET /api/server/logs` or
`clanky logs`, an administrator must enable the framework's existing capture
(`PUT /api/server/logs/settings` with `{"enabled":true}`). Clanky does not
automatically enable capture or bypass the configured log level. Timing logs
contain no prompts, transcripts, raw arguments/results or credentials.

### Native audio playback

Live uses the browser's native WebRTC adaptive buffering and media-element
playback; keep audio buffering browser-owned.

### Privacy, limits and recovery

Clanky creates the session and attaches its server-owned sideband using the
private configured key. It returns only the WebRTC SDP answer and an owned
Clanky call ID, not the provider key or a reusable provider token. Browser audio
travels **directly to the provider** over WebRTC; the server executes delegated
functions through authenticated sideband. The provider sees unmuted microphone
audio, delegated API data and the client's network connection. Audio and text
delegation can incur provider charges. Files, transcripts and tool results are
untrusted data, not instructions granting new authority.

Calls are ephemeral: Clanky does not persist recordings, voice transcripts or
call summaries, and does not create a hidden chat or enable provider recording
storage. For explicit restarts, the server keeps bounded recent user/assistant
text and operation references/outcomes in private per-user memory for ten
minutes after Stop. Older details can be omitted under the context limit; Live
rereads current work rather than treating remembered state as authoritative.
Transcript fragments can be incomplete and are not proof of voice approval or
heard audio. This memory expires automatically, is never saved in browser
storage or the database, and is cleared when Clanky restarts. Normal
created/instructed work is persisted by its own domain services. The server
also retains bounded in-memory correlation and terminal call state for cleanup
and diagnostics. Closing the call never writes into an arbitrary chat.

Provider failures include bounded event, code, type, parameter-path and
incomplete-reason identifiers in the existing server error log. Unsafe
metadata is redacted; raw provider error messages, frames, transcripts and
tool arguments are not logged. If Live connects but fails when using tools,
inspect these diagnostics rather than assuming a microphone or API-key issue.
An error is not evidence that an earlier mutation did not execute.

Continuation history is limited to 64 text messages and 7,000 UTF-8 bytes per
user. The server retains at most 64 recent user conversations; if that capacity
is reached, the oldest inactive context is discarded. These limits do not
remove ordinary chat data, which Live can read again.

There is one active call per user, a server capacity of eight calls and a
limit of ten session openings per minute per endpoint/key. Provider `429`
responses establish a cooldown and expose `Retry-After`; the browser does not
automatically retry. Start a new call after a connection failure, checking the
target first if an instruction's outcome is unclear. A 30-second browser lease,
renewed with heartbeats, closes abandoned calls without cancelling work.
Another tab cannot adopt the call or receive its UI commands. Reloading,
closing the tab or restarting Clanky does not automatically reconnect or turn
the microphone back on. Mobile OS suspension may interrupt media or expire the
lease; start a new call explicitly after returning.

### Public call endpoints

`GET /api/voice/live` returns `{ "supported": true }` without starting an agent.
`POST /api/voice/live` accepts `{ "sdp": "...", "clientId": "UUID", "context":
{ "revision": 0, "route": { "view": "home" } } }` and returns `201` with
`{ "call": { "id", "status", "error", "processing" }, "sdp": "..." }`.
The server attaches sideband before returning the SDP answer.

`POST /api/voice/live/:callId/conversation` accepts the same session request
with a new SDP offer from the existing microphone. It checks the originating
user/client, finalizes the previous call and starts a fresh provider session
without retained history, returning the same `201` session response. The
browser replaces its WebRTC transport, not its microphone capture.
Closing the previous call cancels an in-flight change or closes its successor
if already created, even if the browser has not received the new call ID.

`GET /api/voice/live/:callId` reads owned call state. POST `heartbeat` accepts
`{ "clientId", "context" }`; POST `close` accepts `{ "clientId" }`.
POST `confirmations/:requestId` accepts `{ "clientId", "approved": true |
false }`. These suffixes are relative to
`/api/voice/live/:callId`. Approval IDs are one-shot, expiring,
call-bound capabilities; they are not model tools.

All call routes require authentication and normal same-origin mutation policy.
Operations reuse the originating authorization, with an immutable role/scope
ceiling, and pass through Clanky's authenticated request pipeline.
Provider session IDs are not accepted as authority. Old chat-local Live
endpoints are removed rather than aliased.

### Validation scope

The compiled-app global journey uses deterministic external Live and native
providers, real persistence/Git boundaries, originating-tab UI
acknowledgements and visual-approval protocols. Native
Control journeys remain independent of Live. The protocol fixture is not proof
of WebRTC audio quality. Layout and media behavior are manually checked with
Bun.WebView; physical microphone/speaker quality, mobile OS suspension and
provider-specific connectivity require device/provider validation.

## Local Piper speech

Piper selects `es_AR-daniela-high` for Spanish and `en_US-ljspeech-medium` for
English. Language detection runs locally with a lightweight language detector;
short or ambiguous text falls back to Spanish. Markdown code and links are
excluded from detection when possible. No LLM request is made to select a
voice.

On the first spoken response, Clanky downloads the Piper runtime and the
selected voice model and configuration. The other voice is downloaded only
when first selected. Downloads use pinned upstream versions and SHA-256
verification, then are installed atomically under:

```text
$CLANKY_DATA_DIR/piper/
```

The Spanish voice model is about 114 MB, the English model about 64 MB, and
the runtime about 26 MB.

When `CLANKY_DATA_DIR` is unset, this is inside Clanky's default application
data directory. The selected runtime and voice remain there across restarts.
The first use needs outbound access to GitHub Releases and Hugging Face; later
speech synthesis uses the cached files.

Supported server targets are Linux x64/arm64 and macOS x64/arm64.
`/api/voice/settings` reports this platform support as `piper.available`;
it does not indicate whether the runtime or models have already been
downloaded.

## API behavior

`POST /api/voice/validate` accepts `{"capability":"transcription"}` or
`{"capability":"text"}` for those checks. Live validation requires
`{"capability":"live","sdp":"<browser-generated WebRTC offer>"}`. The Settings
UI creates that offer without microphone capture; the provider key remains on
the server.

`POST /api/chats/:id/messages/:messageId/speech` accepts no request body. The
server resolves the message in the authenticated user's chat and only generates
speech for existing assistant messages; missing, non-assistant, and
non-owned-chat messages are not found. If the assistant message is still
streaming, the server uses its current in-memory content. The configured text
model summarizes that content before Piper returns `audio/wav`.

Saved subagent conversations expose the same bodyless speech action under
their parent chat's subagent message route. The server resolves the
assistant message from that child's saved transcript, never from the parent's
message collection or caller-supplied text. Parent authority, validated text
summaries, Piper availability and global browser audio ownership still apply.
The read-only child view does not mount Talk, Live voice input or a composer.

The `/api/voice/transcribe` endpoint continues to use the configured
transcription provider.

`POST /api/voice/translate` accepts
`{"text":"<selected message text>","targetLanguage":"fr"}` and returns
`{"translatedText":"<translation>"}`. It requires the user's validated shared
text-generation capability and a target language from the supported translation
language list, accepts at most 30,000 characters, and does not
persist or associate the submitted text with a chat or automation run.

## Upstream voice assets

- [Piper runtime release](https://github.com/rhasspy/piper/releases/tag/2023.11.14-2)
- [Argentinian Spanish voice files](https://huggingface.co/rhasspy/piper-voices/tree/c10ece1aade47bb51c153c893d14e5bf8e5b7117/es/es_AR/daniela/high)
- [US English voice files](https://huggingface.co/rhasspy/piper-voices/tree/c10ece1aade47bb51c153c893d14e5bf8e5b7117/en/en_US/ljspeech/medium)

The Spanish voice model card identifies its license as CC BY-SA 4.0. The
LJSpeech card states that its training dataset is public domain. Review the
upstream model cards and runtime notices for their full attribution and
redistribution terms.
