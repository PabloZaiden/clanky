import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { JPEG_IMAGE_RECEIPT } from "./providers/image-input";
import { E2EApplication } from "./support/application";
import { createLocalChat, createLocalWorkspace } from "./support/local-chat";
import { getMeshTestTls } from "./support/mesh-tls";
import { pollUntil } from "./support/polling";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";

interface RecordedCallRequest {
  callId: string;
  transport: { type: string; sdp: string };
  session: {
    model: string;
    instructions: string;
    audio?: { output: { voice: string } };
    input: Array<{ role: string; content: Array<{ text: string }> }>;
    delegation: {
      type: string;
      responses?: { model: string; tools: Array<{ name: string; description?: string }> };
    };
  };
}

interface RecordedSidebandEvent {
  callId: string;
  event: {
    type: string;
    event_id?: string;
    delegation_id?: string | null;
    content?: string;
    item?: { call_id: string; output: string };
  };
}

interface Chat {
  config: {
    id: string;
    name: string;
    workspaceId?: string;
    directory?: string;
    scope?: string;
    parentChatId?: string;
    model: { providerID: string; modelID: string; variant?: string };
  };
  state: {
    status: string;
    harness?: { questions?: Array<{ status: string; secretIdentifier?: string }> };
  };
}

interface Snapshot {
  transcript: {
    messages: Array<{
      id: string;
      role: string;
      content: string;
      attachments?: Array<{ id: string; filename: string; mimeType: string; size: number }>;
    }>;
  };
}

interface LiveSessionResponse {
  call: {
    id: string;
    mode: "global" | "chat";
    chatId: string | null;
    chatName: string | null;
    status: string;
    paused: boolean;
  };
  sdp: string;
}

const FAKE_OFFER_SDP = [
  "v=0",
  "o=- 0 0 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 127.0.0.1",
  "a=rtpmap:111 opus/48000/2",
  "a=setup:actpass",
  "",
].join("\r\n");
const FAKE_ANSWER_SDP = FAKE_OFFER_SDP.replace("setup:actpass", "setup:active");

async function startLiveSession(
  application: E2EApplication,
  clientId: string,
  revision: number,
  route: { view: "home" } | { view: "chat"; chatId: string },
) {
  return (await application.json<LiveSessionResponse>("/api/voice/live", {
    method: "POST",
    body: JSON.stringify({ sdp: FAKE_OFFER_SDP, clientId, context: { revision, route } }),
  }, 201)).data;
}

async function closeLiveSession(application: E2EApplication, callId: string, clientId: string) {
  const closedCall = (await application.json<{ status: string; error: string | null }>(
    `/api/voice/live/${callId}/close`,
    { method: "POST", body: JSON.stringify({ clientId }) },
  )).data;
  expect(closedCall.status).toBe("closed");
  expect(closedCall.error).toBeNull();
}

async function startFakeLiveVoiceServer() {
  const tls = await getMeshTestTls();
  const calls: RecordedCallRequest[] = [];
  const cancelledCallIds: string[] = [];
  const sidebandEvents: RecordedSidebandEvent[] = [];
  const sockets = new Map<string, ServerWebSocket<{ callId: string }>>();
  let attachGate: Promise<void> | null = null;
  let attachRejectStatus: number | null = null;
  let attachRejectCount: number | null = null;

  const server = Bun.serve<{ callId: string }>({
    hostname: "127.0.0.1",
    port: 0,
    tls: {
      cert: Bun.file(tls.certificatePath),
      key: Bun.file(tls.privateKeyPath),
    },
    async fetch(request, srv) {
      const url = new URL(request.url);
      const attachMatch = /^\/v1\/live\/sessions\/([^/]+)\/attach$/u.exec(url.pathname);
      if (attachMatch && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const callId = decodeURIComponent(attachMatch[1]!);
        if (attachGate) {
          await attachGate;
        }
        if (attachRejectStatus !== null && (attachRejectCount === null || attachRejectCount > 0)) {
          if (attachRejectCount !== null) attachRejectCount -= 1;
          return new Response("Sideband unavailable", { status: attachRejectStatus });
        }
        if (srv.upgrade(request, { data: { callId } })) {
          return undefined;
        }
        return new Response("Upgrade failed", { status: 400 });
      }

      if (url.pathname === "/v1/live/sessions" && request.method === "POST") {
        const { session, transport } = await request.json() as RecordedCallRequest;
        const callId = crypto.randomUUID();
        calls.push({ callId, session, transport });
        return Response.json({
          session: { id: callId },
          transport: { type: "webrtc", sdp: FAKE_ANSWER_SDP },
        });
      }

      return new Response("Not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.set(ws.data.callId, ws);
      },
      message(ws, raw) {
        const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
        const parsed = JSON.parse(text) as RecordedSidebandEvent["event"];
        sidebandEvents.push({ callId: ws.data.callId, event: parsed });

        const { type, event_id } = parsed;
        if (["session.thinking.append", "session.commentary.append", "session.context.append"].includes(type)) {
          ws.send(JSON.stringify({ type: `${type}ed`, event_id }));
        } else if (type === "session.close") {
          cancelledCallIds.push(ws.data.callId);
          ws.send(JSON.stringify({ type: "session.closed" }));
          ws.close(1000, "Session closed");
        }
      },
      close(ws) {
        if (sockets.get(ws.data.callId) === ws) {
          sockets.delete(ws.data.callId);
        }
      },
    },
  });

  return {
    baseUrl: `https://127.0.0.1:${String(server.port)}`,
    certificatePath: tls.certificatePath,
    calls,
    cancelledCallIds,
    sidebandEvents,
    async waitForSideband(callId: string) {
      return pollUntil(
        () => sockets.get(callId) ?? null,
        (socket): socket is ServerWebSocket<{ callId: string }> => socket !== null,
        { description: `sideband socket for ${callId}` },
      );
    },
    sendToSideband(callId: string, event: Record<string, unknown>) {
      const socket = sockets.get(callId);
      if (!socket) throw new Error(`No active sideband socket for ${callId}`);
      socket.send(JSON.stringify(event));
    },
    setAttachBehavior(options: { gate?: Promise<void> | null; rejectStatus?: number | null; rejectCount?: number | null }) {
      attachGate = options.gate ?? null;
      attachRejectStatus = options.rejectStatus ?? null;
      attachRejectCount = options.rejectCount ?? null;
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
    },
  };
}

function subscribeSnapshots(application: E2EApplication, clientId: string, callId: string) {
  const socket = new WebSocket(`${application.baseUrl.replace(/^http/u, "ws")}/api/ws`, {
    headers: { origin: application.baseUrl },
  } as unknown as string[]);
  const requestIds: string[] = [];
  let subscribed = false;
  let failure: unknown;
  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({
      type: "subscribe",
      subscriptionId: "live-snapshots",
      generation: 1,
      interest: { kinds: ["state", "content", "action"], targets: { clientId }, types: ["voice.snapshot_request"] },
    }));
  });
  socket.addEventListener("error", () => { failure = new Error("Snapshot socket failed"); });
  socket.addEventListener("message", (message) => {
    try {
      const { type, event } = JSON.parse(String(message.data)) as {
        type: string; event?: { type: string; callId: string; requestId: string };
      };
      if (type === "subscribed") subscribed = true;
      if (type === "event" && event?.type === "voice.snapshot_request" && event.callId === callId) {
        requestIds.push(event.requestId);
      }
    } catch (error) {
      failure = error;
    }
  });
  function state() {
    if (failure) throw failure;
    if (socket.readyState === WebSocket.CLOSED) throw new Error("Snapshot socket closed unexpectedly");
    return { subscribed, requestId: requestIds[0] };
  }
  return {
    requestIds,
    ready: () => pollUntil(state, (value) => value.subscribed, { description: "snapshot subscription" }),
    async submit() {
      const { requestId } = await pollUntil(state, (value) => Boolean(value.requestId), {
        description: "Live Voice snapshot request",
      });
      const data = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString("base64");
      const result = await application.json<{ accepted: boolean }>(`/api/voice/live/${callId}/snapshot`, {
        method: "POST",
        body: JSON.stringify({ clientId, requestId, mimeType: "image/jpeg", data }),
      });
      expect(result.data.accepted).toBe(true);
    },
    async [Symbol.asyncDispose]() {
      socket.close();
      await pollUntil(() => socket.readyState, (status) => status === WebSocket.CLOSED, {
        description: "snapshot socket closure",
      });
    },
  };
}

test("Live Voice runs chat-bound and Quick Chat-backed ephemeral global sessions with reset and promotion", async () => {
  await using fakeLive = await startFakeLiveVoiceServer();
  const application = await E2EApplication.create();
  await using _cleanup = { [Symbol.asyncDispose]: () => application.cleanup() };

  try {
    await application.start({
      env: {
        NODE_EXTRA_CA_CERTS: fakeLive.certificatePath,
      },
    });

    // Configure Live voice with NO separate text model configured.
    await application.json("/api/voice/settings", {
      method: "PUT",
      body: JSON.stringify({
        baseUrl: "",
        models: {
          transcription: "",
          text: "",
        },
        live: {
          useVoiceProvider: false,
          baseUrl: fakeLive.baseUrl,
          apiKey: "fake-live-key",
          model: "gpt-live-1.1",
          voice: "calandria",
          personalInstructions: "Keep replies crisp.",
        },
      }),
    });

    const initialSettings = (await application.json<{
      live: { configured: boolean; globalConfigured: boolean; voice: string };
    }>("/api/voice/settings")).data;
    expect(initialSettings.live.configured).toBe(true);
    expect(initialSettings.live.globalConfigured).toBe(true);
    expect(initialSettings.live.voice).toBe("calandria");

    const clientId = crypto.randomUUID();

    // Validating Live capability works without models.text using client delegation.
    const validation = (await application.json<{
      success: boolean;
      settings: { capabilities: { live: { configured: boolean; validated: boolean; state: string } } };
    }>("/api/voice/validate", {
      method: "POST",
      body: JSON.stringify({ capability: "live", sdp: FAKE_OFFER_SDP }),
    })).data;
    expect(validation.success).toBe(true);
    expect(validation.settings.capabilities.live.validated).toBe(true);
    expect(validation.settings.capabilities.live.state).toBe("valid");
    expect(fakeLive.cancelledCallIds).toContain(fakeLive.calls[0]!.callId);

    // Starting Live Voice outside a chat fails cleanly while Quick Chat is unconfigured.
    const blockedGlobal = await application.json<{ error: string; message?: string }>("/api/voice/live", {
      method: "POST",
      body: JSON.stringify({
        sdp: FAKE_OFFER_SDP,
        clientId,
        context: { revision: 1, route: { view: "home" } },
      }),
    }, 409);
    expect(blockedGlobal.data.error).toBe("voice_live_quick_chat_required");

    // Create a workspace and chat with an existing turn to seed into Live Voice.
    const { workspace, connected } = await createLocalWorkspace(application, {
      name: "Voice project", adapter: "copilot", provider: "copilot", allowClankyContext: true,
    });
    const { id: chatId, name: chatName } = await createLocalChat(application, workspace.id, connected, "Voice test chat");

    const waitChatIdle = async () => {
      const state = await pollUntil(
        async () => (await application.json<Chat>(`/api/chats/${chatId}`)).data,
        (value) => ["idle", "failed", "stopped"].includes(value.state.status),
        { description: "chat idle", timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: JSON.stringify },
      );
      expect(state.state.status).toBe("idle");
      return (await application.json<Snapshot>(`/api/chats/${chatId}/snapshot?full=1`)).data;
    };

    await application.json(`/api/chats/${chatId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Initial setup turn before voice." }),
    });
    await waitChatIdle();

    // Start chat-bound Live Voice from the chat route (still with blank models.text).
    const chatSession = await startLiveSession(application, clientId, 2, { view: "chat", chatId });
    expect(chatSession.call.mode).toBe("chat");
    expect(chatSession.call.chatId).toBe(chatId);
    expect(chatSession.call.chatName).toBe("Voice test chat");
    expect(chatSession.call.paused).toBe(false);

    const createdChatCall = fakeLive.calls.at(-1)!;
    const providerChatCallId = createdChatCall.callId;
    expect(createdChatCall.transport).toMatchObject({ type: "webrtc", sdp: FAKE_OFFER_SDP });
    expect(chatSession.sdp).toBe(FAKE_ANSWER_SDP);
    expect(createdChatCall.session.model).toBe("gpt-live-1.1");
    expect(createdChatCall.session.delegation.type).toBe("client");
    expect(createdChatCall.session.audio?.output.voice).toBe("calandria");
    expect(createdChatCall.session.instructions).toContain(chatName);
    expect(createdChatCall.session.instructions).toContain("Keep replies crisp.");

    await fakeLive.waitForSideband(providerChatCallId);

    // Initial chat history was seeded in the session.input array and ends with a developer boundary.
    const seededInput = createdChatCall.session.input;
    expect(seededInput.some(
      (item) => item.role === "user"
        && item.content.some((part) => part.text.includes("Initial setup turn before voice.")),
    )).toBe(true);
    expect(seededInput.at(-1)?.role).toBe("developer");

    // New Live conversation reset is rejected in chat mode.
    await application.json(`/api/voice/live/${chatSession.call.id}/conversation`, {
      method: "POST",
      body: JSON.stringify({
        sdp: FAKE_OFFER_SDP,
        clientId,
        context: { revision: 3, route: { view: "chat", chatId } },
      }),
    }, 409);

    // A spoken request reaches chat without the voice instructions.
    const expectedSpokenRequest = "List our workspaces.";
    fakeLive.sendToSideband(providerChatCallId, {
      type: "session.input_transcript.delta",
      event_id: "evt-in-1",
      delta: expectedSpokenRequest,
      start_ms: 1000,
      end_ms: 1300,
    });
    fakeLive.sendToSideband(providerChatCallId, {
      type: "session.delegation.created",
      delegation: {
        id: "del-chat-1",
        target: "client",
      },
      offset_ms: 1300,
    });

    const delegatedReply = await pollUntil(
      () => fakeLive.sidebandEvents.filter((entry) =>
        entry.callId === providerChatCallId && entry.event.delegation_id === "del-chat-1"),
      (events) => events.some((entry) => entry.event.type === "session.commentary.append"),
      { description: "delegated chat commentary over sideband", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    expect(delegatedReply.some((entry) => entry.event.content?.includes(workspace.id))).toBe(true);
    const afterVoiceSnapshot = await waitChatIdle();
    const spokenUserMessage = afterVoiceSnapshot.transcript.messages.findLast((message) => message.role === "user");
    expect(spokenUserMessage?.content).toBe(expectedSpokenRequest);
    const lastAssistant = afterVoiceSnapshot.transcript.messages.findLast((message) => message.role === "assistant")!;
    expect(lastAssistant.content).toContain(expectedSpokenRequest);
    expect(lastAssistant.content).toContain(workspace.id);

    {
      await using snapshots = subscribeSnapshots(application, clientId, chatSession.call.id);
      await snapshots.ready();
      await application.json(`/api/voice/live/${chatSession.call.id}/media`, {
        method: "POST",
        body: JSON.stringify({
          clientId,
          videoSource: "screen",
          videoLabel: "Main Display",
          appAudioActive: true,
          appAudioLabel: "Microsoft Teams",
        }),
      });
      await pollUntil(
        () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerChatCallId),
        (events) => events.some(
          (entry) => entry.event.type === "session.thinking.append"
            && entry.event.content?.includes("Microsoft Teams")
            && entry.event.content.includes("Main Display"),
        ),
        { description: "group-call app audio and screen share context over sideband" },
      );

      // Group-call mode preserves the conversation preceding the request.
      const contextBeforeRequest = "We agreed to keep the header dark.";
      const screenPrompt = "Clanky, check the build error on my shared screen.";
      fakeLive.sendToSideband(providerChatCallId, {
        type: "session.input_transcript.delta",
        event_id: "evt-in-chatter-1",
        delta: `${contextBeforeRequest} `,
        start_ms: 2150,
        end_ms: 2400,
      });
      fakeLive.sendToSideband(providerChatCallId, {
        type: "session.input_transcript.delta",
        event_id: "evt-in-screen-1",
        delta: screenPrompt,
        start_ms: 9000,
        end_ms: 9400,
      });
      fakeLive.sendToSideband(providerChatCallId, {
        type: "session.delegation.created",
        delegation: {
          id: "del-chat-screen",
          target: "client",
        },
        offset_ms: 9400,
      });
      await snapshots.submit();
      await pollUntil(
        () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerChatCallId),
        (events) => events.some(
          (entry) => entry.event.type === "session.commentary.append"
            && entry.event.delegation_id === "del-chat-screen",
        ),
        { description: "screen-attached chat commentary over sideband", timeoutMs: LIFECYCLE_TIMEOUT_MS },
      );
      const afterScreenSnapshot = await waitChatIdle();
      expect(snapshots.requestIds).toHaveLength(1);
      const expectedCombined = `${contextBeforeRequest} ${screenPrompt}`;
      const screenUserMessage = afterScreenSnapshot.transcript.messages.find(
        (message) => message.role === "user" && message.content === expectedCombined,
      );
      expect(screenUserMessage?.content).toBe(expectedCombined);
      expect(screenUserMessage?.attachments?.length).toBe(1);
      expect(screenUserMessage?.attachments?.[0]?.filename).toMatch(/^live-screen-.*\.jpg$/u);
      const assistantAfterScreen = afterScreenSnapshot.transcript.messages
        .filter((message) => message.role === "assistant")
        .at(-1);
      expect(assistantAfterScreen?.content).toContain(JPEG_IMAGE_RECEIPT);

      await application.json(`/api/voice/live/${chatSession.call.id}/media`, {
        method: "POST",
        body: JSON.stringify({
          clientId,
          videoSource: "off",
          videoLabel: null,
          appAudioActive: false,
          appAudioLabel: null,
        }),
      });
    }

    // If a chat turn triggers a private secret form, voice directs the user to the screen.
    fakeLive.sendToSideband(providerChatCallId, {
      type: "session.input_transcript.delta",
      event_id: "evt-in-3",
      delta: 'Secret request: {"identifier":"voice-cli-token","label":"CLI token","reason":"Authenticate CLI."}',
      start_ms: 9500,
      end_ms: 9800,
    });
    fakeLive.sendToSideband(providerChatCallId, {
      type: "session.delegation.created",
      delegation: {
        id: "del-chat-2",
        target: "client",
      },
      offset_ms: 9800,
    });

    await pollUntil(
      () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerChatCallId),
      (events) => events.some(
        (entry) => entry.event.type === "session.commentary.append"
          && entry.event.delegation_id === "del-chat-2"
          && entry.event.content?.includes("CLI token"),
      ),
      { description: "on-screen secret form guidance over sideband", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );

    // Closing Live Voice leaves the private form pending in chat.
    await closeLiveSession(application, chatSession.call.id, clientId);
    expect(fakeLive.cancelledCallIds).toContain(providerChatCallId);
    const chatAfterClose = (await application.json<Chat>(`/api/chats/${chatId}`)).data;
    expect(chatAfterClose.state.status).toBe("waiting");
    expect(chatAfterClose.state.harness?.questions?.some((question) =>
      question.status === "pending" && question.secretIdentifier === "voice-cli-token")).toBe(true);

    // Configure Quick Chat so global Live Voice can create and reuse its ephemeral context.
    await application.json("/api/preferences/quick-chat", {
      method: "PUT",
      body: JSON.stringify({
        workspaceId: workspace.id,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
        useWorktree: false,
      }),
    });

    // Global Live Voice works even without models.text (using client delegation) and creates an isolated ephemeral context.
    const globalClientSession = await startLiveSession(application, clientId, 4, { view: "home" });
    expect(globalClientSession.call.mode).toBe("global");
    expect(typeof globalClientSession.call.chatId).toBe("string");
    expect(globalClientSession.call.paused).toBe(false);
    const ephemeralChatId = globalClientSession.call.chatId!;

    const ephemeralChat = (await application.json<Chat>(`/api/chats/${ephemeralChatId}`)).data;
    expect(ephemeralChat.config.scope).toBe("live_voice");
    expect(ephemeralChat.config.workspaceId).toBe(workspace.id);
    expect(ephemeralChat.config.directory).toContain("clanky-live-voice-");
    expect(ephemeralChat.config.directory).not.toBe(chatAfterClose.config.directory);

    // Ephemeral Live Voice context is hidden from standalone chat listings, while remaining readable via snapshot.
    const allCompactChats = (await application.json<{ items: Array<{ id: string }> }>("/api/chats?view=compact")).data;
    expect(allCompactChats.items.some((entry) => entry.id === ephemeralChatId)).toBe(false);
    expect(allCompactChats.items.some((entry) => entry.id === chatId)).toBe(true);

    const createdGlobalClientCall = fakeLive.calls.at(-1)!;
    expect(createdGlobalClientCall.session.delegation.type).toBe("client");
    await fakeLive.waitForSideband(createdGlobalClientCall.callId);

    // Send a spoken turn in global Live Voice and confirm it persists in the ephemeral transcript.
    fakeLive.sendToSideband(createdGlobalClientCall.callId, {
      type: "session.input_transcript.delta",
      event_id: "evt-global-in-1",
      delta: "Remember the codename lantern for our next voice call.",
      start_ms: 1000,
      end_ms: 1400,
    });
    fakeLive.sendToSideband(createdGlobalClientCall.callId, {
      type: "session.delegation.created",
      delegation: { id: "del-global-turn-1", target: "client" },
      offset_ms: 1400,
    });
    await pollUntil(
      async () => (await application.json<Snapshot>(`/api/chats/${ephemeralChatId}/snapshot?full=1`)).data,
      (snapshot) => snapshot.transcript.messages.some((message) =>
        message.role === "user" && message.content.includes("lantern"))
        && snapshot.transcript.messages.some((message) => message.role === "assistant"),
      { description: "ephemeral global Live Voice turn persisted", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    await application.json(`/api/voice/live/${globalClientSession.call.id}/close`, {
      method: "POST",
      body: JSON.stringify({ clientId }),
    });

    // Configuring models.text switches global Live Voice to redactor delegation while reusing the same ephemeral context.
    await application.json("/api/voice/settings", {
      method: "PUT",
      body: JSON.stringify({
        baseUrl: fakeLive.baseUrl,
        apiKey: "fake-live-key",
        models: {
          transcription: "",
          text: "gpt-5.4-mini",
        },
        live: {
          useVoiceProvider: false,
          baseUrl: fakeLive.baseUrl,
          model: "gpt-live-1.1",
          voice: "",
          personalInstructions: "Keep replies crisp.",
        },
      }),
    });
    // Reopening from Home within TTL should reuse the same ephemeral chat and sync the new Quick Chat model.
    await application.json("/api/preferences/quick-chat", {
      method: "PUT",
      body: JSON.stringify({
        workspaceId: workspace.id,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "high" },
        useWorktree: false,
      }),
    });

    const globalSession = await startLiveSession(application, clientId, 5, { view: "home" });
    expect(globalSession.call.mode).toBe("global");
    expect(globalSession.call.chatId).toBe(ephemeralChatId);
    expect(globalSession.call.paused).toBe(false);
    const syncedEphemeralChat = (await application.json<Chat>(`/api/chats/${ephemeralChatId}`)).data;
    expect(syncedEphemeralChat.config.model.variant).toBe("high");

    const createdGlobalCall = fakeLive.calls.at(-1)!;
    const globalDelegation = createdGlobalCall.session.delegation;
    expect(createdGlobalCall.session.input.some((item) =>
      item.role === "user" && item.content.some((part) => part.text.includes("lantern")))).toBe(true);
    expect(globalDelegation.type).toBe("responses");
    expect(globalDelegation.responses?.model).toBe("gpt-5.4-mini");
    expect(globalDelegation.responses?.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["send_to_chat", "keep_in_voice"]),
    );
    expect(globalDelegation.responses?.tools.map((tool) => tool.name)).not.toContain("send_as_side_chat");
    expect(createdGlobalCall.session.audio).toBeUndefined();

    await fakeLive.waitForSideband(createdGlobalCall.callId);

    for (const paused of [true, false]) {
      const type = paused ? "session.paused" : "session.resumed";
      fakeLive.sendToSideband(createdGlobalCall.callId, { type, event_id: crypto.randomUUID() });
      await pollUntil(
        async () => (await application.json<{ paused: boolean }>(`/api/voice/live/${globalSession.call.id}/heartbeat`, {
          method: "POST",
          body: JSON.stringify({ clientId, context: { revision: 5, route: { view: "home" } } }),
        })).data.paused,
        (observed) => observed === paused,
        { description: `global call ${type}` },
      );
    }

    // Restore valid Quick Chat variant before resetting so the fresh ephemeral chat and promoted Quick Chat can execute turns.
    await application.json("/api/preferences/quick-chat", {
      method: "PUT",
      body: JSON.stringify({
        workspaceId: workspace.id,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
        useWorktree: false,
      }),
    });

    // Resetting the Live conversation hard-deletes the old ephemeral context (not Trash) and binds a fresh one.
    const resetSession = (await application.json<LiveSessionResponse>(`/api/voice/live/${globalSession.call.id}/conversation`, {
      method: "POST",
      body: JSON.stringify({
        sdp: FAKE_OFFER_SDP,
        clientId,
        context: { revision: 7, route: { view: "home" } },
      }),
    }, 201)).data;
    expect(resetSession.call.mode).toBe("global");
    expect(typeof resetSession.call.chatId).toBe("string");
    expect(resetSession.call.chatId).not.toBe(ephemeralChatId);

    const newEphemeralChatId = resetSession.call.chatId!;
    const newEphemeralChat = (await application.json<Chat>(`/api/chats/${newEphemeralChatId}`)).data;
    expect(newEphemeralChat.config.scope).toBe("live_voice");
    expect(newEphemeralChat.config.workspaceId).toBe(workspace.id);
    expect(fakeLive.calls.at(-1)!.session.input).toEqual([]);

    await application.json(`/api/chats/${ephemeralChatId}`, {}, 404);
    const trashedChatsAfterReset = (await application.json<{ items: Array<{ id: string }> }>("/api/trash")).data;
    expect(trashedChatsAfterReset.items.some((entry) => entry.id === ephemeralChatId)).toBe(false);

    // Send one spoken turn on the fresh ephemeral context so we can verify promotion to Quick Chat later.
    const resetProviderCallId = fakeLive.calls.at(-1)!.callId;
    await fakeLive.waitForSideband(resetProviderCallId);
    fakeLive.sendToSideband(resetProviderCallId, {
      type: "session.delegation.created",
      delegation: { id: "del-global-promote-1", target: "responses" },
    });
    fakeLive.sendToSideband(resetProviderCallId, {
      type: "response.event",
      delegation_id: "del-global-promote-1",
      event: { type: "response.created", response: { id: "resp-global-promote-1" } },
    });
    fakeLive.sendToSideband(resetProviderCallId, {
      type: "response.event",
      delegation_id: "del-global-promote-1",
      event: {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "fc-global-promote-1",
          name: "send_to_chat",
          arguments: JSON.stringify({
            message: "Escalate the billing fix into a Quick Chat.",
            intention: "Escalating billing fix",
            includeVisualSnapshot: false,
          }),
        },
      },
    });
    fakeLive.sendToSideband(resetProviderCallId, {
      type: "response.event",
      delegation_id: "del-global-promote-1",
      event: { type: "response.completed", response: { id: "resp-global-promote-1" } },
    });
    await pollUntil(
      async () => (await application.json<Snapshot>(`/api/chats/${newEphemeralChatId}/snapshot?full=1`)).data,
      (snapshot) => snapshot.transcript.messages.some((message) =>
        message.role === "user" && message.content.includes("billing fix"))
        && snapshot.transcript.messages.some((message) => message.role === "assistant"),
      { description: "fresh ephemeral global Live Voice turn persisted before promotion", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );

    // The same user can hold concurrent Live calls on different chats simultaneously.
    const secondClientId = crypto.randomUUID();
    const concurrentChatSession = await startLiveSession(application, secondClientId, 8, { view: "chat", chatId });
    expect(concurrentChatSession.call.mode).toBe("chat");
    expect(concurrentChatSession.call.chatId).toBe(chatId);
    const concurrentProviderCallId = fakeLive.calls.at(-1)!.callId;
    await fakeLive.waitForSideband(concurrentProviderCallId);

    const activeGlobalHeartbeat = (await application.json<{ status: string }>(`/api/voice/live/${resetSession.call.id}/heartbeat`, {
      method: "POST",
      body: JSON.stringify({ clientId, context: { revision: 8, route: { view: "home" } } }),
    })).data;
    const activeChatHeartbeat = (await application.json<{ status: string }>(`/api/voice/live/${concurrentChatSession.call.id}/heartbeat`, {
      method: "POST",
      body: JSON.stringify({ clientId: secondClientId, context: { revision: 8, route: { view: "chat", chatId } } }),
    })).data;
    expect(activeGlobalHeartbeat.status).toBe("active");
    expect(activeChatHeartbeat.status).toBe("active");

    // Starting a new Live call on the same (user, chat) supersedes and closes the previous call automatically.
    const thirdClientId = crypto.randomUUID();
    const replacementChatSession = await startLiveSession(application, thirdClientId, 9, { view: "chat", chatId });
    expect(replacementChatSession.call.id).not.toBe(concurrentChatSession.call.id);
    expect(replacementChatSession.call.chatId).toBe(chatId);
    expect(replacementChatSession.call.status).toBe("active");
    expect(fakeLive.cancelledCallIds).toContain(concurrentProviderCallId);

    const supersededHeartbeat = (await application.json<{ status: string; error: string | null }>(
      `/api/voice/live/${concurrentChatSession.call.id}/heartbeat`,
      {
        method: "POST",
        body: JSON.stringify({ clientId: secondClientId, context: { revision: 9, route: { view: "chat", chatId } } }),
      },
    )).data;
    expect(supersededHeartbeat.status).toBe("closed");
    expect(supersededHeartbeat.error).toBeNull();

    // The call on the other chat remains active and unaffected.
    const stillActiveGlobalHeartbeat = (await application.json<{ status: string }>(`/api/voice/live/${resetSession.call.id}/heartbeat`, {
      method: "POST",
      body: JSON.stringify({ clientId, context: { revision: 9, route: { view: "home" } } }),
    })).data;
    expect(stillActiveGlobalHeartbeat.status).toBe("active");

    await application.json(`/api/voice/live/${replacementChatSession.call.id}/close`, {
      method: "POST",
      body: JSON.stringify({ clientId: thirdClientId }),
    });

    // Promoting while a Live Voice delegation is still unsettled returns 409 and preserves the active call.
    await application.json(`/api/voice/live/${resetSession.call.id}/promote`, {
      method: "POST",
      body: JSON.stringify({ clientId }),
    }, 409);

    // Finish the delegated response continuation and add a voice-only spoken exchange before promoting.
    await pollUntil(
      () => fakeLive.sidebandEvents.filter((entry) => entry.callId === resetProviderCallId),
      (events) => events.some((entry) => entry.event.type === "response.create"),
      { description: "delegation continuation response.create sent", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    fakeLive.sendToSideband(resetProviderCallId, {
      type: "response.event",
      delegation_id: "del-global-promote-1",
      event: { type: "response.created", response: { id: "resp-global-promote-2" } },
    });
    fakeLive.sendToSideband(resetProviderCallId, {
      type: "response.event",
      delegation_id: "del-global-promote-1",
      event: { type: "response.completed", response: { id: "resp-global-promote-2" } },
    });
    fakeLive.sendToSideband(resetProviderCallId, {
      type: "session.input_transcript.delta",
      event_id: "evt-global-voice-only-in",
      delta: "And remember invoice INV-9042.",
      start_ms: 4000,
      end_ms: 4300,
    });
    fakeLive.sendToSideband(resetProviderCallId, {
      type: "session.output_transcript.delta",
      event_id: "evt-global-voice-only-out",
      delta: "Got it, keeping INV-9042 in mind.",
      start_ms: 4350,
      end_ms: 4700,
    });
    await pollUntil(
      async () => (await application.json<Chat>(`/api/chats/${newEphemeralChatId}`)).data.state.status,
      (status) => status === "idle",
      { description: "ephemeral Live Voice chat settled to idle before promotion", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );

    // Promoting the active Global Live Voice conversation creates a standalone Quick Chat, closes the call, and hard-deletes the ephemeral context.
    const promoted = (await application.json<{
      chatId: string;
      workspaceId: string;
      chat: Chat;
    }>(`/api/voice/live/${resetSession.call.id}/promote`, {
      method: "POST",
      body: JSON.stringify({ clientId }),
    }, 201)).data;
    expect(promoted.workspaceId).toBe(workspace.id);
    expect(promoted.chatId).toBe(promoted.chat.config.id);
    expect(promoted.chatId).not.toBe(newEphemeralChatId);
    expect(promoted.chat.config.scope ?? "workspace").toBe("workspace");
    expect(promoted.chat.config.workspaceId).toBe(workspace.id);

    const compactAfterPromote = (await application.json<{ items: Array<{ id: string }> }>("/api/chats?view=compact")).data;
    expect(compactAfterPromote.items.some((entry) => entry.id === promoted.chatId)).toBe(true);
    expect(compactAfterPromote.items.some((entry) => entry.id === newEphemeralChatId)).toBe(false);

    await pollUntil(
      async () => (await application.json<Snapshot>(`/api/chats/${promoted.chatId}/snapshot?full=1`)).data,
      (snapshot) => snapshot.transcript.messages.some((message) =>
        message.role === "user"
        && message.content.includes("billing fix")
        && message.content.includes("INV-9042")),
      { description: "promoted Quick Chat received Live Voice handoff including voice-only exchanges", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );

    const promotedCallHeartbeat = (await application.json<{ status: string }>(`/api/voice/live/${resetSession.call.id}/heartbeat`, {
      method: "POST",
      body: JSON.stringify({ clientId, context: { revision: 10, route: { view: "home" } } }),
    })).data;
    expect(promotedCallHeartbeat.status).toBe("closed");

    await application.json(`/api/chats/${newEphemeralChatId}`, {}, 404);
    const trashedAfterPromote = (await application.json<{ items: Array<{ id: string }> }>("/api/trash")).data;
    expect(trashedAfterPromote.items.some((entry) => entry.id === newEphemeralChatId)).toBe(false);
  } catch (error) {
    console.error(await application.diagnostics().catch((cause) => cause));
    throw error;
  }
});

test("chat-bound Live Voice uses the intent redactor when models.text is configured", async () => {
  await using fakeLive = await startFakeLiveVoiceServer();
  const application = await E2EApplication.create();
  await using _cleanup = { [Symbol.asyncDispose]: () => application.cleanup() };

  try {
    await application.start({
      env: {
        NODE_EXTRA_CA_CERTS: fakeLive.certificatePath,
      },
    });

    await application.json("/api/voice/settings", {
      method: "PUT",
      body: JSON.stringify({
        baseUrl: fakeLive.baseUrl,
        apiKey: "fake-live-key",
        models: {
          transcription: "",
          text: "gpt-5.4-mini",
        },
        live: {
          useVoiceProvider: false,
          baseUrl: fakeLive.baseUrl,
          apiKey: "fake-live-key",
          model: "gpt-live-1.2",
          voice: "",
          personalInstructions: "",
        },
      }),
    });

    const { workspace, connected } = await createLocalWorkspace(application, {
      name: "Redactor project", adapter: "copilot", provider: "copilot", allowClankyContext: true,
    });
    const { id: chatId } = await createLocalChat(application, workspace.id, connected, "Redactor test chat");

    const waitChatIdle = async () => {
      const state = await pollUntil(
        async () => (await application.json<Chat>(`/api/chats/${chatId}`)).data,
        (value) => ["idle", "failed", "stopped"].includes(value.state.status),
        { description: "chat idle", timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: JSON.stringify },
      );
      expect(state.state.status).toBe("idle");
      return (await application.json<Snapshot>(`/api/chats/${chatId}/snapshot?full=1`)).data;
    };

    const clientId = crypto.randomUUID();
    const chatSession = await startLiveSession(application, clientId, 1, { view: "chat", chatId });
    expect(chatSession.call.mode).toBe("chat");
    expect(chatSession.call.chatId).toBe(chatId);

    const createdCall = fakeLive.calls.at(-1)!;
    const providerCallId = createdCall.callId;
    const delegation = createdCall.session.delegation;
    expect(createdCall.session.input).toEqual([]);
    expect(delegation.type).toBe("responses");
    expect(delegation.responses?.model).toBe("gpt-5.4-mini");
    expect(delegation.responses?.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["send_to_chat", "send_as_side_chat", "keep_in_voice"]),
    );
    const sideChatTool = delegation.responses?.tools.find((tool) => tool.name === "send_as_side_chat");
    expect(sideChatTool?.description).toMatch(/ONLY use this tool when the user explicitly asks/i);

    await fakeLive.waitForSideband(providerCallId);

    function sendToolCall({ delegationId, responseId, toolCallId, name, args }: {
      delegationId: string;
      responseId: string;
      toolCallId: string;
      name: "keep_in_voice" | "send_to_chat" | "send_as_side_chat";
      args: Record<string, unknown>;
    }) {
      fakeLive.sendToSideband(providerCallId, {
        type: "session.delegation.created",
        delegation: { id: delegationId, target: "responses" },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: delegationId,
        event: { type: "response.created", response: { id: responseId } },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: delegationId,
        event: {
          type: "response.output_item.done",
          item: { type: "function_call", call_id: toolCallId, name, arguments: JSON.stringify(args) },
        },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: delegationId,
        event: { type: "response.completed", response: { id: responseId } },
      });
    }

    function sendContinuation(delegationId: string, responseId: string) {
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: delegationId,
        event: { type: "response.created", response: { id: responseId } },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: delegationId,
        event: { type: "response.completed", response: { id: responseId } },
      });
    }

    const turnEvents = (start: number) => fakeLive.sidebandEvents.slice(start)
      .filter((entry) => entry.callId === providerCallId).map((entry) => entry.event);
    const waitForContinuation = async (start: number, toolCallId: string) => {
      const events = await pollUntil(
        () => turnEvents(start),
        (observed) => {
          const output = observed.findIndex((event) =>
            event.type === "response.item.create" && event.item?.call_id === toolCallId);
          return output !== -1 && observed.slice(output + 1).some((event) => event.type === "response.create");
        },
        {
          description: `tool output followed by a continuation for ${toolCallId}`,
          formatLastObserved: (observed) => observed.map((event) => event.type).join(", "),
        },
      );
      const item = events.find((event) => event.item?.call_id === toolCallId)!.item!;
      return JSON.parse(item.output) as unknown;
    };

    // keep_in_voice holds conversational turns in voice without sending anything to chat.
    const keepStart = fakeLive.sidebandEvents.length;
    const spokenNote = "Wait, don't send anything yet; when I wink, update the title.";
    fakeLive.sendToSideband(providerCallId, {
      type: "session.input_transcript.delta",
      event_id: "evt-red-in-1",
      delta: spokenNote,
      start_ms: 100,
      end_ms: 400,
    });
    sendToolCall({
      delegationId: "del-red-1", responseId: "resp-keep-1", toolCallId: "call-keep-1",
      name: "keep_in_voice",
      args: {
        reason: "User is setting up a deferred trigger rule and asked not to send yet.",
        voiceReply: "Got it, I will wait for your wink before sending.",
      },
    });

    expect(await waitForContinuation(keepStart, "call-keep-1")).toMatchObject({
      ok: true, keptInVoice: true, replyHint: expect.stringContaining("wait for your wink"),
    });

    sendContinuation("del-red-1", "resp-keep-2");

    const spokenReply = "Understood, I will keep that note in voice until you ask to send it.";
    fakeLive.sendToSideband(providerCallId, {
      type: "session.output_transcript.delta",
      event_id: "evt-red-out-1",
      delta: spokenReply,
      start_ms: 900,
      end_ms: 1400,
    });

    const snapshotAfterKeep = (await application.json<Snapshot>(`/api/chats/${chatId}/snapshot?full=1`)).data;
    expect(snapshotAfterKeep.transcript.messages.length).toBe(0);

    // send_as_side_chat before the parent chat has an initialized session returns a structured failure without dropping the call.
    const uninitSideStart = fakeLive.sidebandEvents.length;
    sendToolCall({
      delegationId: "del-red-side-uninit", responseId: "resp-side-uninit-1", toolCallId: "call-side-uninit-1",
      name: "send_as_side_chat",
      args: {
        message: "Quick side check before session exists",
        intention: "Sending side chat",
        includeVisualSnapshot: false,
      },
    });
    expect(await waitForContinuation(uninitSideStart, "call-side-uninit-1")).toMatchObject({
      ok: false,
      status: "failed",
      message: expect.stringContaining("Send a message in the parent chat"),
    });
    sendContinuation("del-red-side-uninit", "resp-side-uninit-2");

    {
      await using snapshots = subscribeSnapshots(application, clientId, chatSession.call.id);
      await snapshots.ready();
      await application.json(`/api/voice/live/${chatSession.call.id}/media`, {
        method: "POST",
        body: JSON.stringify({ clientId, videoSource: "camera" }),
      });

      // Camera is on, but a non-visual request must not capture a frame.
      const nonVisualStart = fakeLive.sidebandEvents.length;
      const nonVisualIntent = "Check git status in the repository.";
      sendToolCall({
        delegationId: "del-red-novisual", responseId: "resp-novisual-1", toolCallId: "call-novisual-1",
        name: "send_to_chat",
        args: {
          message: nonVisualIntent,
          intention: "Checking git status",
          includeVisualSnapshot: false,
        },
      });
      expect(await waitForContinuation(nonVisualStart, "call-novisual-1")).toMatchObject({
        ok: true, status: "sent_to_chat",
      });
      sendContinuation("del-red-novisual", "resp-novisual-2");
      const snapshotAfterNonVisual = await waitChatIdle();
      expect(snapshots.requestIds).toHaveLength(0);
      const nonVisualMessage = snapshotAfterNonVisual.transcript.messages.find(
        (message) => message.role === "user" && message.content === nonVisualIntent,
      );
      expect(nonVisualMessage).toBeDefined();
      expect(nonVisualMessage?.attachments?.length ?? 0).toBe(0);
      await pollUntil(
        () => turnEvents(nonVisualStart),
        (events) => events.some((event) => event.type === "session.commentary.append"),
        { description: "non-visual commentary flush", timeoutMs: LIFECYCLE_TIMEOUT_MS },
      );

      // Only the visual turn should attach a frame and deliver its long reply.
      const visualStart = fakeLive.sidebandEvents.length;
      const redactedIntent = [
        "Verify the attached camera image. List our workspaces and update the homepage title to Main panel,",
        "while summarizing the active workspace directory, repository layout, current execution host configuration,",
        "and any notable details we should keep in mind before continuing with the next implementation task.",
      ].join(" ");
      sendToolCall({
        delegationId: "del-red-2", responseId: "resp-send-1", toolCallId: "call-send-1",
        name: "send_to_chat",
        args: {
          message: redactedIntent,
          intention: "Updating homepage title",
          includeVisualSnapshot: true,
        },
      });

      await snapshots.submit();
      expect(await waitForContinuation(visualStart, "call-send-1")).toMatchObject({
        ok: true, status: "sent_to_chat",
      });

      const snapshotAfterSend = await waitChatIdle();
      expect(snapshots.requestIds).toHaveLength(1);
      const userMessages = snapshotAfterSend.transcript.messages.filter((message) => message.role === "user");
      expect(userMessages.length).toBe(2);
      expect(userMessages[1]?.content).toBe(redactedIntent);
      expect(userMessages[1]?.attachments?.length).toBe(1);
      expect(userMessages[1]?.attachments?.[0]?.mimeType).toBe("image/jpeg");

      // Earlier reply text is available, but speech waits for the continuation to finish.
      const beforeCompletion = await pollUntil(
        () => turnEvents(visualStart),
        (events) => events.some((event) => event.type === "session.thinking.append"
          && event.delegation_id === null && event.content?.includes("Verify the attached camera image.")),
        { description: "camera reply over sideband before speech", timeoutMs: LIFECYCLE_TIMEOUT_MS },
      );
      expect(beforeCompletion.some((event) => event.type === "session.commentary.append")).toBe(false);

      sendContinuation("del-red-2", "resp-send-2");

      const delivered = await pollUntil(
        () => turnEvents(visualStart),
        (events) => events.some((event) => event.type === "session.commentary.append"),
        { description: "commentary after redactor response.completed" },
      );
      const commentary = delivered.filter((event) => event.type === "session.commentary.append");
      expect(commentary).toHaveLength(1);
      expect(commentary[0]?.delegation_id).toBeNull();
      expect(commentary[0]?.content).toContain(workspace.id);
      expect(delivered.some((event) => event.content?.includes(JPEG_IMAGE_RECEIPT))).toBe(true);

      // send_as_side_chat creates a forked Side chat in the background once the parent session exists.
      const sideStart = fakeLive.sidebandEvents.length;
      const sideIntent = "Explain what branch we are on without touching the main thread.";
      sendToolCall({
        delegationId: "del-red-side-1", responseId: "resp-side-1", toolCallId: "call-side-1",
        name: "send_as_side_chat",
        args: {
          message: sideIntent,
          intention: "Checking branch in side chat",
          includeVisualSnapshot: false,
        },
      });
      const sideResult = await waitForContinuation(sideStart, "call-side-1") as {
        ok: boolean;
        status: string;
        sideChatId: string;
        sideChatName: string;
      };
      expect(sideResult).toMatchObject({
        ok: true,
        status: "sent_as_side_chat",
      });
      expect(sideResult.sideChatId).toBeTruthy();
      sendContinuation("del-red-side-1", "resp-side-2");

      const completedSideChat = await pollUntil(
        async () => (await application.json<Chat>(`/api/chats/${sideResult.sideChatId}`)).data,
        (current) => current.state.status === "idle",
        { description: "live voice side chat completed", timeoutMs: LIFECYCLE_TIMEOUT_MS },
      );
      expect(completedSideChat.config.scope).toBe("side_chat");
      expect(completedSideChat.config.parentChatId).toBe(chatId);
      const sideSnapshot = (await application.json<Snapshot>(`/api/chats/${sideResult.sideChatId}/snapshot?full=1`)).data;
      expect(sideSnapshot.transcript.messages.some(
        (message) => message.role === "user" && message.content === sideIntent,
      )).toBe(true);
    }

    await closeLiveSession(application, chatSession.call.id, clientId);

    // Voice-only context must precede the follow-up typed while the call was closed.
    const typedFollowUp = "Follow-up typed while voice was closed.";
    await application.json(`/api/chats/${chatId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: typedFollowUp }),
    });
    await waitChatIdle();

    const resumedSession = await startLiveSession(application, clientId, 2, { view: "chat", chatId });
    expect(resumedSession.call.chatId).toBe(chatId);
    const resumedInput = fakeLive.calls.at(-1)!.session.input;
    const voiceContinuityIndex = resumedInput.findIndex(
      (item) => item.role === "developer"
        && item.content.some((part) => part.text.includes(spokenNote) && part.text.includes(spokenReply)),
    );
    const deltaUserIndex = resumedInput.findIndex(
      (item) => item.role === "user" && item.content.some((part) => part.text.includes(typedFollowUp)),
    );
    expect(voiceContinuityIndex).toBeGreaterThan(-1);
    expect(deltaUserIndex).toBeGreaterThan(voiceContinuityIndex);
    expect(resumedInput.at(-1)?.role).toBe("developer");

    await closeLiveSession(application, resumedSession.call.id, clientId);

    // Restoring a trashed chat brings back typed history, not private voice context.
    await application.json(`/api/chats/${chatId}`, { method: "DELETE" });
    await application.json(`/api/trash/${chatId}/restore`, { method: "POST" });

    const postRestoreSession = await startLiveSession(application, clientId, 3, { view: "chat", chatId });
    expect(postRestoreSession.call.chatId).toBe(chatId);
    const postRestoreInput = fakeLive.calls.at(-1)!.session.input;
    expect(postRestoreInput.some((item) =>
      item.role === "user" && item.content.some((part) => part.text.includes(typedFollowUp)))).toBe(true);
    expect(postRestoreInput.some((item) => item.content.some((part) =>
      part.text.includes(spokenNote) || part.text.includes(spokenReply)))).toBe(false);

    await closeLiveSession(application, postRestoreSession.call.id, clientId);

    // Parallel sideband attach: SDP answer returns while /attach is still in flight,
    // and early outbound media context updates flush once sideband opens.
    const delayedAttach = Promise.withResolvers<void>();
    fakeLive.setAttachBehavior({ gate: delayedAttach.promise });
    try {
      const parallelSession = await startLiveSession(application, clientId, 4, { view: "chat", chatId });
      expect(parallelSession.sdp).toBe(FAKE_ANSWER_SDP);
      const parallelProviderCallId = fakeLive.calls.at(-1)!.callId;

      await application.json(`/api/voice/live/${parallelSession.call.id}/media`, {
        method: "POST",
        body: JSON.stringify({
          clientId,
          videoSource: "screen",
          videoLabel: "Main Display",
          appAudioActive: true,
          appAudioLabel: "Microsoft Teams",
        }),
      });

      delayedAttach.resolve();
      await fakeLive.waitForSideband(parallelProviderCallId);
      await pollUntil(
        () => fakeLive.sidebandEvents.filter((entry) => entry.callId === parallelProviderCallId),
        (events) => events.some((entry) =>
          entry.event.type === "session.thinking.append"
          && entry.event.content?.includes("Microsoft Teams")
          && entry.event.content.includes("Main Display")),
        { description: "queued media context flushed after parallel sideband attach" },
      );

      await closeLiveSession(application, parallelSession.call.id, clientId);
    } finally {
      delayedAttach.resolve();
      fakeLive.setAttachBehavior({});
    }

    // Parallel sideband attach failure transitions the call cleanly to failed.
    fakeLive.setAttachBehavior({ rejectStatus: 503 });
    try {
      const failedAttachSession = await startLiveSession(application, clientId, 5, { view: "chat", chatId });
      const failedState = await pollUntil(
        async () => (await application.json<{ status: string; error: string | null }>(
          `/api/voice/live/${failedAttachSession.call.id}`,
        )).data,
        (state) => state.status === "failed",
        { description: "call failed state after sideband attach rejection" },
      );
      expect(failedState.error).toBeTruthy();
    } finally {
      fakeLive.setAttachBehavior({});
    }

    // Stopping while initial sideband attach is pending and then fails still runs
    // the bounded cleanup attachment so the provider session receives session.close.
    const stopRaceGate = Promise.withResolvers<void>();
    fakeLive.setAttachBehavior({ gate: stopRaceGate.promise, rejectStatus: 503, rejectCount: 1 });
    try {
      const stopRaceSession = await startLiveSession(application, clientId, 6, { view: "chat", chatId });
      const stopRaceProviderCallId = fakeLive.calls.at(-1)!.callId;
      const closePromise = application.json<{ status: string; error: string | null }>(
        `/api/voice/live/${stopRaceSession.call.id}/close`,
        { method: "POST", body: JSON.stringify({ clientId }) },
      );
      await pollUntil(
        async () => (await application.json<{ status: string }>(
          `/api/voice/live/${stopRaceSession.call.id}`,
        )).data,
        (state) => state.status === "closing",
        { description: "call entering closing state before gated sideband attach rejects" },
      );
      stopRaceGate.resolve();
      const closed = (await closePromise).data;
      expect(closed.status).toBe("closed");
      expect(closed.error).toBeNull();
      expect(fakeLive.cancelledCallIds).toContain(stopRaceProviderCallId);
    } finally {
      stopRaceGate.resolve();
      fakeLive.setAttachBehavior({});
    }
  } catch (error) {
    console.error(await application.diagnostics().catch((cause) => cause));
    throw error;
  }
});
