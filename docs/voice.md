# Voice input, Live conversations and spoken playback

Clanky uses the configured OpenAI-compatible provider for audio transcription
and for generating concise spoken summaries. Text-to-speech runs locally on the
Clanky server with Kokoro-82M (American English) and Canora Spanish (Argentine
Spanish).

When summary playback is available, the `Read summary` control appears as soon
as an assistant message contains text, including while the response is still
streaming. Playback started mid-stream summarizes the text available when
clicked; later response text is not appended.

## Provider settings

Voice is optional and separate from workspace agent models and authentication.
In **Settings → Voice**, configure the provider URL and API key and the
capabilities you want: transcription for **Dictate**, shared text generation for
summary playback/translation and optional Live intent redaction, or Live for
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

The `languageHints` setting applies to provider-backed transcription. Local
speech detects the summary's language locally and does not use those hints.

The single text-generation model must support **Responses API**. Capability
validation, spoken summaries, and Live delegation use that same configured
model. Voice-provider requests use `/v1/responses` (Azure:
`/openai/v1/responses`), with the model or deployment name in the request body.
Clanky does not fall back to Chat Completions. Transcription routing is
unchanged.

Shared text generation explicitly requests `reasoning: {"effort":"none"}` for
validation, translations, spoken summaries and Live delegation. The provider
must support this setting; Clanky does not silently retry with model-default
reasoning. This does not change independent workspace agents' model preferences.

## Live voice

Live runs over a workspace chat in two scopes selected automatically from your
current view, separate from **Dictate** (record an editable draft), local read
aloud and Quick Chat. Start it with the waveform button immediately left of
Quick Chat in the sidebar.

- **Chat-bound Live voice:** When started inside an owned, writable workspace
  chat, Live binds directly to that chat and uses the chat's own agent, model,
  workspace and tools as its reasoning and action backend.
- **General (global) Live voice:** When started outside a chat (such as on
  Home, a workspace, a server or Settings, or on a read-only chat), Live
  requires **Quick Chat** (a writable, non-archived workspace on this
  controller and a model) to be configured in
  **Settings → Chats → Quick Chat**. Clanky creates and reuses one isolated,
  ephemeral context (`scope: "live_voice"`) backed by a private temporary
  directory on the Quick Chat workspace's execution host, syncing its model
  when Quick Chat's model changes.
  - The ephemeral context stays alive for **60 minutes of inactivity** across
    Live sessions so you can hang up and resume seamlessly, and stays completely
    hidden from **Active Work**, workspace chat lists, Home **Activity**, and
    **Trash**.
  - It receives Clanky application-control tools (including UI inspection,
    delegation to standalone chats in any workspace, and inline HTML visuals)
    without workspace repository files, workspace MCP servers, or workspace
    secrets. Work that needs repository access, MCP servers, or secrets is
    delegated to a standalone chat.
  - While a global Live call is open, you can toggle the **Live Voice
    conversation panel** from the Live Voice controls to inspect the live
    transcript, tool activity, and inline visuals. Closing Live Voice closes
    the panel; starting a **New Live conversation** or letting the 60-minute
    TTL expire hard-deletes the ephemeral context and its temporary directory.
  - Use **Continue in chat** in the conversation panel to promote the active
    global Live conversation into a new standalone chat in your Quick Chat
    workspace seeded with the transcript, close the global Live call, and
    discard the ephemeral context.

In both scopes, recent chat text seeds the initial voice context, messages sent
to the chat are saved cleanly in the transcript while the harness receives
concise voice-turn guidance (preferring spoken summaries, checking
`clanky_get_ui_state` when screen context helps, and avoiding blocking
interactive prompts), and tool progress plus completed, cleaned assistant
replies are delivered back to GPT-Live via `session.thinking.append` and
`session.commentary.append`.

- When a shared text generation model (`models.text`) is configured, Live uses
  `responses` delegation with a lightweight intent redactor (`send_to_chat`,
  `send_as_side_chat` in chat-bound calls when explicitly requested by the user,
  and `keep_in_voice`). Voice acts as a conversational companion that strips
  filler, self-corrections, and verbal/visual trigger rules before sending a
  clean, self-contained request to the chat agent or a new background Side chat,
  while keeping brainstorming and deferred rules in voice.
- When `models.text` is blank, Live falls back automatically to `client`
  delegation and forwards spoken turns directly to the backing chat without
  requiring a separate text model.
- Navigating to another view keeps the call bound to its chat; ending the call
  never cancels running chat work.

For workspace chats with **Clanky context** enabled, the backing chat agent
shares Clanky's standard application-control tools (including `clanky_get_ui_state`,
which returns `{ status: "unavailable", reason: "no_originating_client" }` when
no browser tab is attached, `clanky_ui_action`, direct chat/workspace/server
operations, and the catalog-backed API tools). See
[agent control and MCP](deployment.md#agent-control-and-mcp) for authorization
and approval details.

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
transcription model and shared text generation model). Both chat-bound and
general Live voice require only the Live endpoint, API key and Live model
(plus Quick Chat settings for general Live voice outside a chat). Reuse the
existing voice provider URL and saved key, or configure an independent HTTPS
endpoint and encrypted key for Live. When the Live endpoint is independent and
a shared text model is configured, both the Live model and the shared text
model must be accessible from that endpoint for intent redaction; leave the
shared text model blank to use Live-only `client` delegation.

The endpoint must implement GPT-Live with WebRTC, authenticated sideband and
delegation (`responses` for intent redaction when a shared text model is
configured; `client` otherwise), not merely offer a compatible `/responses`
route.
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
The desktop bar uses the framework's full sidebar dock height, including
its padding and border, so their upper dividing lines align exactly.
It overlays whatever screen is open, including its composer, and remains
available across navigation, with the sidebar closed, in a fullscreen terminal,
and on desktop or mobile. It shows
connecting/listening/muted state, new conversation,
mute/unmute and stop;
connecting can be cancelled. Buttons retain tooltips and keyboard focus feedback.
While listening, the indicator keeps a stable waveform animation and fixed
dimensions even when background delegation or chat work is processing internally.

**Minimize Live voice to sidebar** moves the controls to the existing position
above the sidebar footer without ending or muting the call. Selecting the
minimized Live bar (**Expand Live voice**) moves them back below the main
content and dismisses the mobile sidebar.
In minimized mode, open the sidebar to reach the controls. **Stop Live voice**
is a separate action that ends the call. **Mute** disables microphone input
without stopping spoken output. If playback is blocked, use its speaker button
(**Enable Live audio playback**).

The call remains active across in-app navigation in its originating tab. Stop
releases the physical microphone and camera promptly and closes media and
sideband without cancelling delegated chat work. To stop that work, request its
normal interrupt/stop operation explicitly. Dictation and local speech cannot start while
global Live owns audio. Starting Live stops active summary playback; it reports
a conflict instead of discarding an ongoing recording or transcription.

### Live video and system audio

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
- **Delegation with video active:** With a text redactor model configured, the
  model decides whether to attach a fresh JPEG snapshot (preserving higher
  resolution for shared screens) via `send_to_chat` or `send_as_side_chat`'s
  `includeVisualSnapshot` parameter; when no text redactor model is configured,
  Clanky attaches a current frame automatically on each delegated turn.

Active Live calls in **Clanky Desktop for macOS** (macOS 14.2+) also expose a
**System audio** toggle next to mute to let Clanky listen to audio playing on
your computer (for example, FaceTime, Microsoft Teams, Google Meet, or a
browser tab) alongside your microphone (this control is macOS-only and is
hidden in regular web browsers and on iOS, while screen sharing in place of
camera remains available across platforms):

- **macOS system audio excluding Clanky:** Toggling **System audio** captures
  global macOS output through a Core Audio Process Tap while excluding Clanky
  and its WebKit audio processes (including dynamically updating exclusions if
  WebKit restarts a helper). Because capture runs at the system mix level
  instead of filtering a single app PID, call audio rendered by system daemons
  (such as FaceTime) is included automatically.
- **Mixed audio, anti-echo, and Mute:** Your microphone and captured system
  audio are mixed into a single Live input stream with delay-tracking adaptive
  echo cancellation (NLMS) and residual suppression so Clanky's own spoken
  replies do not loop back when relayed through speakers or a call, while still
  allowing remote participants to barge in naturally. The Live voice indicator
  reacts in real time to incoming microphone and system-audio levels. The single
  **Mute** button mutes both your microphone and captured system audio together
  without stopping Clanky's spoken playback.
- **Group-call behavior:** Whenever external audio is active, Live hears the
  full conversation as background context, stays silent during human-to-human
  discussion, and replies concisely (1–2 sentences) when addressed as
  **"Clanky"** or asked to act. Turning off system audio returns immediately to
  normal one-on-one conversation.
- **macOS permissions and quick resume:** On Clanky Desktop for macOS, system
  audio capture uses macOS **System Audio Recording Only** permission
  (`NSAudioCaptureUsageDescription`), while display and window sharing use
  **Screen Recording** permission, display native application icons, filter out
  system/auxiliary windows, and stop automatically when a shared window closes.
  If you restart Live during the same app session, a one-click **Resume** action
  restores your previous camera, macOS screen/window, and system-audio state
  without reattaching automatically. Ending the call immediately releases the
  microphone, camera, screen stream, and system-audio tap.

### Dictate from the composer

Choose **Dictate** (the microphone). Choose **Stop** to transcribe the
recording into the editor (appending a new paragraph after existing text) for
review, or **Send** to transcribe and send it directly. Your attachments stay
in place. Cancel to discard only the recording. If transcription fails, you can
retry. While the agent is working, sending queues the message just like a typed
draft. Live Voice and dictation cannot use audio at the same time.

Alternatively, hold the **send arrow** until a
microphone button appears above it. Drag the mouse or finger onto that button
and release to start dictation. Releasing elsewhere,
Escape, or a cancelled pointer gesture dismisses it without sending a message.
The gesture is unavailable while the conversation is active, another composer
operation is busy, or Live owns audio.

For a free-text answer to an agent's question, use **Dictate answer** beside
the field. Choose **Stop** to append the transcription without sending, or
**Send** to transcribe and submit the answer directly when the form is ready.

### Continuing and resetting a Live conversation

Closing and reopening Live on the same chat (including the persistent general
`Live Voice` chat) within **60 minutes** resumes seamlessly: Clanky retains
bounded in-memory voice-only exchanges and the chat watermark per user and
chat, separates prior context from any chat activity that happened while voice
was closed, deduplicates already-settled assistant messages, and appends a
startup/resume boundary so the assistant waits silently until you speak or a
new live chat reply completes. Even after 60 minutes, the underlying chat
transcript remains intact.

To start a fresh general Live conversation during an active call, use the
circular-arrow **New Live conversation** button in the expanded bar. It is not
shown in the minimized sidebar controls; expand Live voice to access it. The
server closes the previous provider session, moves the previous persistent
`Live Voice` chat to recoverable Trash, creates a brand-new persistent
`Live Voice` chat in the configured Quick Chat workspace, and reconnects audio
without dropping microphone capture or mute state. You can also delete the
persistent `Live Voice` chat directly from its workspace; the next general
Live Voice session creates a new one automatically.

Restarting requires an explicit click and never automatically turns on the
microphone. Previous actions are never automatically repeated.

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
details aloud. Spoken acknowledgement is generated by the Live provider, not a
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

A user can run multiple concurrent Live calls across different chats, with no
server-wide call cap. Starting a new Live call on a chat that already has an
active or connecting call for the same user automatically closes the previous
call and activates the new one (the newest request always wins). Session
openings are rate-limited to ten per minute per endpoint/key. Provider `429`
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
The server starts attaching the sideband WebSocket concurrently as it returns
the SDP answer so browser WebRTC negotiation overlaps the provider sideband
handshake; early outbound sideband events are queued until the socket opens,
and a sideband attach failure transitions the call to `failed` after a bounded
cleanup attempt. Content-free connection phase timings are logged under
`core:live-voice-latency`.

`POST /api/voice/live/:callId/conversation` accepts the same session request
with a new SDP offer from the existing microphone. It checks the originating
user/client, finalizes the previous call and starts a fresh provider session
without retained history, returning the same `201` session response. The
browser replaces its WebRTC transport, not its microphone capture.
Closing the previous call cancels an in-flight change or closes its successor
if already created, even if the browser has not received the new call ID.

`GET /api/voice/live/:callId` reads owned call state. Relative to that path,
POST `heartbeat` accepts `{ "clientId", "context" }` and POST `close` accepts
`{ "clientId" }`. POST `camera` updates camera or screen sharing, POST `media`
updates video and application audio state, and POST `snapshot` supplies a
requested JPEG frame. Review agent operations through the backing chat's
[control approval flow](control-chats.md#what-the-agent-can-do), not the call.

All call routes require authentication and normal same-origin mutation policy.
Operations reuse the originating authorization, with an immutable role/scope
ceiling, and pass through Clanky's authenticated request pipeline.
Provider session IDs are not accepted as authority. Old chat-local Live
endpoints are removed rather than aliased.

### Validation scope

The compiled-app journeys use deterministic external Live and native providers
to exercise chat-bound and Quick Chat-backed calls, delegation, camera frames,
continuity and reset. Agent approvals are checked separately in the control
journeys. The protocol fixture is not proof
of WebRTC audio quality. Layout and media behavior are manually checked with
Bun.WebView; physical microphone/speaker quality, mobile OS suspension and
provider-specific connectivity require device/provider validation.

## Local speech

Local speech uses **Canora Spanish** (`mateo`) with Rioplatense sheísmo and
embedded English (`en-us`) IPA pronunciation for technical loanwords in Spanish,
and **Kokoro-82M** (`af_heart`) for American English. Language detection runs
locally with a lightweight language detector; short or ambiguous text falls
back to Spanish. Markdown code and links are excluded from detection when
possible. No LLM request is made to select a voice.

On the first spoken response, Clanky downloads the local ONNX/eSpeak runtime
and the selected language's model and voice embeddings. The other language is
downloaded only when first selected. Downloads use pinned upstream versions and
SHA-256 verification, then are installed atomically under:

```text
$CLANKY_DATA_DIR/local-tts/
```

Each FP32 ONNX voice model is about 311 MB (plus a 0.5 MB voice embedding), and
the extracted runtime takes about 60 MB on disk (only the host platform's
native ONNX Runtime library is extracted).

When `CLANKY_DATA_DIR` is unset, this is inside Clanky's default application
data directory. The runtime and voice models remain cached there across
restarts. The first use needs outbound access to the npm registry and Hugging
Face; later speech synthesis uses the cached files.

Supported server targets are Linux x64/arm64 and macOS x64/arm64.
`/api/voice/settings` reports this platform support as `localSpeech.available`;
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
model summarizes that content before local speech returns `audio/wav`.

Saved subagent conversations expose the same bodyless speech action under
their parent chat's subagent message route. The server resolves the
assistant message from that child's saved transcript, never from the parent's
message collection or caller-supplied text. Parent authority, validated text
summaries, local speech availability and global browser audio ownership still
apply. The read-only child view does not mount Talk, Live voice input or a
composer.

The `/api/voice/transcribe` endpoint continues to use the configured
transcription provider.

`POST /api/voice/translate` accepts
`{"text":"<selected message text>","targetLanguage":"fr"}` and returns
`{"translatedText":"<translation>"}`. It requires the user's validated shared
text-generation capability and a target language from the supported translation
language list, accepts at most 30,000 characters, and does not
persist or associate the submitted text with a chat or automation run.

## Upstream voice assets

- [ONNX Runtime for Node (`onnxruntime-node@1.23.2`)](https://www.npmjs.com/package/onnxruntime-node/v/1.23.2)
- [eSpeak NG Emscripten (`@echogarden/espeak-ng-emscripten@0.3.5`)](https://www.npmjs.com/package/@echogarden/espeak-ng-emscripten/v/0.3.5)
- [Canora Spanish (`mateo`)](https://huggingface.co/empiriolabsai/canora-spanish/tree/37d88fb270e7501cf2796ee78306d06afbf67877)
- [Kokoro-82M v1.0 ONNX (`af_heart`)](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/tree/1939ad2a8e416c0acfeecc08a694d14ef25f2231)

Both Canora Spanish and Kokoro-82M are distributed under the Apache-2.0
license. Review the upstream model cards and runtime notices for their full
attribution and redistribution terms.
