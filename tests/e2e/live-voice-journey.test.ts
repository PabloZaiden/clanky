import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { E2EApplication } from "./support/application";
import { getMeshTestTls } from "./support/mesh-tls";
import { pollUntil } from "./support/polling";

interface RecordedCallRequest {
  callId: string;
  session: Record<string, unknown>;
}

interface RecordedSidebandEvent {
  callId: string;
  event: Record<string, unknown>;
}

interface Chat {
  config: {
    id: string;
    name: string;
    workspaceId?: string;
    liveVoiceGlobal?: boolean;
    model: { providerID: string; modelID: string; variant?: string };
  };
  state: { status: string };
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

interface FakeLiveVoiceServer {
  baseUrl: string;
  calls: RecordedCallRequest[];
  cancelledCallIds: string[];
  sidebandEvents: RecordedSidebandEvent[];
  waitForSideband(callId: string): Promise<ServerWebSocket<{ callId: string }>>;
  sendToSideband(callId: string, event: Record<string, unknown>): void;
  close(): void;
}

const FAKE_ANSWER_SDP = [
  "v=0",
  "o=- 0 0 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 127.0.0.1",
  "a=rtpmap:111 opus/48000/2",
  "",
].join("\r\n");

const FAKE_OFFER_SDP = [
  "v=0",
  "o=- 0 0 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 127.0.0.1",
  "a=rtpmap:111 opus/48000/2",
  "",
].join("\r\n");

async function startFakeLiveVoiceServer(): Promise<FakeLiveVoiceServer> {
  const tls = await getMeshTestTls();
  const calls: RecordedCallRequest[] = [];
  const cancelledCallIds: string[] = [];
  const injectedCalls = new Set<string>();
  const sidebandEvents: RecordedSidebandEvent[] = [];
  const sockets = new Map<string, ServerWebSocket<{ callId: string }>>();
  let callCounter = 0;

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
        if (srv.upgrade(request, { data: { callId } })) {
          return undefined;
        }
        return new Response("Upgrade failed", { status: 400 });
      }

      if (url.pathname === "/v1/live/sessions" && request.method === "POST") {
        const payload = await request.json() as { session?: Record<string, unknown> };
        callCounter += 1;
        const callId = `fake-live-session-${String(callCounter)}`;
        calls.push({ callId, session: payload.session ?? {} });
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
        const parsed = JSON.parse(text) as Record<string, unknown>;
        sidebandEvents.push({ callId: ws.data.callId, event: parsed });

        const type = typeof parsed["type"] === "string" ? parsed["type"] : "";
        const eventId = typeof parsed["event_id"] === "string" ? parsed["event_id"] : undefined;
        if (type === "session.thinking.append") {
          injectedCalls.add(ws.data.callId);
          ws.send(JSON.stringify({ type: "session.thinking.appended", event_id: eventId }));
        } else if (type === "session.commentary.append") {
          injectedCalls.add(ws.data.callId);
          ws.send(JSON.stringify({ type: "session.commentary.appended", event_id: eventId }));
        } else if (type === "session.context.append") {
          ws.send(JSON.stringify({ type: "session.context.appended", event_id: eventId }));
        } else if (type === "session.close") {
          cancelledCallIds.push(ws.data.callId);
          if (injectedCalls.has(ws.data.callId)) {
            ws.send(JSON.stringify({
              type: "error",
              error: {
                type: "server_error",
                code: "context_injection_incomplete",
                message: "The session closed before the estimated context injection completed.",
              },
            }));
          }
          ws.send(JSON.stringify({ type: "session.closed" }));
          ws.close(1000, "Session closed");
          sockets.delete(ws.data.callId);
        }
      },
      close(ws) {
        if (sockets.get(ws.data.callId) === ws) {
          sockets.delete(ws.data.callId);
        }
      },
    },
  });

  const baseUrl = `https://127.0.0.1:${String(server.port)}`;

  return {
    baseUrl,
    calls,
    cancelledCallIds,
    sidebandEvents,
    async waitForSideband(callId: string) {
      return pollUntil(
        () => sockets.get(callId) ?? null,
        (socket): socket is ServerWebSocket<{ callId: string }> => socket !== null,
        { description: `sideband socket for ${callId}`, timeoutMs: 8_000 },
      );
    },
    sendToSideband(callId: string, event: Record<string, unknown>) {
      const socket = sockets.get(callId);
      if (!socket) throw new Error(`No active sideband socket for ${callId}`);
      socket.send(JSON.stringify(event));
    },
    close() {
      for (const socket of sockets.values()) {
        socket.close(1000, "Shutdown");
      }
      sockets.clear();
      server.stop(true);
    },
  };
}

test("Live Voice runs chat-bound and Quick Chat-backed persistent global sessions with reset and visibility filtering", async () => {
  const tls = await getMeshTestTls();
  const fakeLive = await startFakeLiveVoiceServer();
  const application = await E2EApplication.create();

  try {
    await application.start({
      env: {
        NODE_EXTRA_CA_CERTS: tls.certificatePath,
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
    expect(fakeLive.calls.length).toBe(1);
    expect((fakeLive.calls[0]!.session["delegation"] as Record<string, unknown>)["type"]).toBe("client");
    expect(fakeLive.calls[0]!.session["audio"]).toEqual({ output: { voice: "calandria" } });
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
    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");

    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Voice project",
        directory: application.runDirectory,
        executionHost: host.ref,
        workspaceType: "directory",
        allowWorktrees: false,
        allowClankyContext: true,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;

    const connected = (await application.json<Array<{
      providerID: string; modelID: string; connected: boolean;
    }>>(`/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected);
    if (!connected) throw new Error("Copilot model unavailable");

    const chat = (await application.json<Chat>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Voice test chat",
        workspaceId: workspace.id,
        useWorktree: false,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
      }),
    }, 201)).data;

    const waitChatIdle = async () => {
      const state = await pollUntil(
        async () => (await application.json<Chat>(`/api/chats/${chat.config.id}`)).data,
        (value) => ["idle", "failed", "stopped"].includes(value.state.status),
        { description: "chat idle", timeoutMs: 10_000, formatLastObserved: JSON.stringify },
      );
      expect(state.state.status).toBe("idle");
      return (await application.json<Snapshot>(`/api/chats/${chat.config.id}/snapshot?full=1`)).data;
    };

    await application.json(`/api/chats/${chat.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Initial setup turn before voice." }),
    });
    await waitChatIdle();

    // Start chat-bound Live Voice from the chat route (still with blank models.text).
    const chatSession = (await application.json<LiveSessionResponse>("/api/voice/live", {
      method: "POST",
      body: JSON.stringify({
        sdp: FAKE_OFFER_SDP,
        clientId,
        context: { revision: 2, route: { view: "chat", chatId: chat.config.id } },
      }),
    }, 201)).data;
    expect(chatSession.call.mode).toBe("chat");
    expect(chatSession.call.chatId).toBe(chat.config.id);
    expect(chatSession.call.chatName).toBe("Voice test chat");
    expect(chatSession.call.paused).toBe(false);

    const createdChatCall = fakeLive.calls[fakeLive.calls.length - 1]!;
    const providerChatCallId = createdChatCall.callId;
    expect(createdChatCall.session["model"]).toBe("gpt-live-1.1");
    expect(createdChatCall.session["wake_policy"]).toBeUndefined();
    expect(createdChatCall.session["idle_timeout_s"]).toBeUndefined();
    expect((createdChatCall.session["delegation"] as Record<string, unknown>)["type"]).toBe("client");
    expect(createdChatCall.session["audio"]).toEqual({ output: { voice: "calandria" } });
    const chatInstructions = String(createdChatCall.session["instructions"] ?? "");
    expect(chatInstructions).toContain("Voice test chat");
    expect(chatInstructions).toContain("Keep replies crisp.");
    expect(chatInstructions).toContain("Startup and resume silence policy:");
    expect(chatInstructions).toContain("Backchannel policy:");
    expect(chatInstructions).toContain("Interruption policy:");
    expect(chatInstructions).toContain("Camera policy:");
    expect(chatInstructions).toContain("External app audio & group-call policy:");
    expect(chatInstructions).toContain("Delegation policy:");
    expect(chatInstructions).not.toContain("<|SpawnThinking|>");

    await fakeLive.waitForSideband(providerChatCallId);

    // Initial chat history was seeded in the session.input array and ends with a developer boundary.
    const seededInput = createdChatCall.session["input"] as Array<{
      role: string;
      content: Array<{ type: string; text: string }>;
    }>;
    expect(seededInput.some(
      (item) => item.role === "user"
        && item.content.some((part) => part.text.includes("Initial setup turn before voice.")),
    )).toBe(true);
    expect(seededInput.at(-1)?.role).toBe("developer");
    expect(seededInput.at(-1)?.content[0]?.text).toContain("Wait in complete silence");

    // New Live conversation reset is rejected in chat mode.
    await application.json(`/api/voice/live/${chatSession.call.id}/conversation`, {
      method: "POST",
      body: JSON.stringify({
        sdp: FAKE_OFFER_SDP,
        clientId,
        context: { revision: 3, route: { view: "chat", chatId: chat.config.id } },
      }),
    }, 409);

    // Simulate user speaking and GPT-Live emitting client delegation.
    // Include enough spoken detail so the echoed workspace reply exceeds one
    // 1,100-byte sideband chunk and exercises thinking -> final commentary order.
    const spokenFollowUpDetail = [
      "workspaces please, and summarize the active workspace directory, repository layout,",
      "current execution host configuration, and any notable details we should keep in mind",
      "before continuing with the next implementation task in this session.",
    ].join(" ");
    const expectedSpokenRequest = `Check our project ${spokenFollowUpDetail}`;
    fakeLive.sendToSideband(providerChatCallId, {
      type: "session.input_transcript.delta",
      event_id: "evt-in-1",
      delta: "Check our project ",
      start_ms: 1000,
      end_ms: 1180,
    });
    fakeLive.sendToSideband(providerChatCallId, {
      type: "session.input_transcript.delta",
      event_id: "evt-in-2",
      delta: spokenFollowUpDetail,
      start_ms: 1180,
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

    // Wait for the chat turn to complete and sideband commentary to arrive.
    await pollUntil(
      () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerChatCallId),
      (events) => events.some(
        (entry) => entry.event["type"] === "session.commentary.append"
          && entry.event["delegation_id"] === "del-chat-1",
      ),
      { description: "delegated chat commentary over sideband", timeoutMs: 12_000 },
    );
    const afterVoiceSnapshot = await waitChatIdle();

    // User transcript message is clean spoken text (no [Voice turn] directive).
    const spokenUserMessage = afterVoiceSnapshot.transcript.messages.find(
      (message) => message.role === "user" && message.content === expectedSpokenRequest,
    );
    expect(spokenUserMessage).toBeDefined();

    // Harness received the voice turn directive (echoed by fake copilot provider) and ran a real tool.
    const assistantMessages = afterVoiceSnapshot.transcript.messages.filter((message) => message.role === "assistant");
    const lastAssistant = assistantMessages[assistantMessages.length - 1]!;
    expect(lastAssistant.content).toContain("[Live voice mode is active for this turn.]");
    expect(lastAssistant.content).toContain(workspace.id);

    const del1SidebandEvents = fakeLive.sidebandEvents
      .filter((entry) => entry.callId === providerChatCallId && entry.event["delegation_id"] === "del-chat-1")
      .map((entry) => entry.event);
    const del1CommentaryEvents = del1SidebandEvents.filter((event) => event["type"] === "session.commentary.append");
    expect(del1SidebandEvents.some(
      (event) => event["type"] === "session.thinking.append"
        && String(event["content"] ?? "").includes("clanky_list_workspaces"),
    )).toBe(true);
    // Multi-chunk replies send earlier parts via thinking and trigger speech once on the final chunk.
    expect(del1SidebandEvents.some(
      (event) => event["type"] === "session.thinking.append"
        && String(event["content"] ?? "").startsWith("Chat reply (part 1/"),
    )).toBe(true);
    expect(del1CommentaryEvents.length).toBe(1);
    expect(del1SidebandEvents[del1SidebandEvents.length - 1]?.["type"]).toBe("session.commentary.append");
    expect(String(del1CommentaryEvents[0]?.["content"] ?? "")).toContain("— final):");
    expect(del1SidebandEvents.some(
      (event) => String(event["content"] ?? "").includes(workspace.id),
    )).toBe(true);

    // Verify live camera frame capture attaches a current JPEG snapshot on chat-bound delegation.
    // Minimal valid JPEG SOI + APP0 + EOI payload.
    const validJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString("base64");
    const wsUrl = application.baseUrl.replace(/^http/u, "ws") + "/api/ws";
    const realtimeSocket = new WebSocket(wsUrl, {
      headers: { origin: application.baseUrl },
    } as unknown as string[]);
    const snapshotRequests: Array<{ callId: string; requestId: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Realtime WS subscription timed out")), 5_000);
      realtimeSocket.addEventListener("open", () => {
        realtimeSocket.send(JSON.stringify({
          type: "subscribe",
          subscriptionId: "live-camera-snapshots",
          generation: 1,
          interest: {
            kinds: ["state", "content", "action"],
            targets: { clientId },
            types: ["voice.snapshot_request"],
          },
        }));
      });
      realtimeSocket.addEventListener("message", (event) => {
        const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
        if (parsed["type"] === "subscribed") {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (parsed["type"] === "event") {
          const inner = parsed["event"] as Record<string, unknown> | undefined;
          if (inner?.["type"] === "voice.snapshot_request"
            && typeof inner["callId"] === "string"
            && typeof inner["requestId"] === "string") {
            const req = { callId: inner["callId"], requestId: inner["requestId"] };
            snapshotRequests.push(req);
            void application.json(`/api/voice/live/${req.callId}/snapshot`, {
              method: "POST",
              body: JSON.stringify({
                clientId,
                requestId: req.requestId,
                mimeType: "image/jpeg",
                data: validJpegBase64,
              }),
            });
          }
        }
      });
      realtimeSocket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Realtime WS failed"));
      });
    });

    try {
      await application.json(`/api/voice/live/${chatSession.call.id}/camera`, {
        method: "POST",
        body: JSON.stringify({ clientId, active: true }),
      });

      // Invalid non-JPEG payload is rejected cleanly.
      await application.json(`/api/voice/live/${chatSession.call.id}/snapshot`, {
        method: "POST",
        body: JSON.stringify({
          clientId,
          requestId: "req-invalid-jpeg",
          mimeType: "image/jpeg",
          data: Buffer.from("not-a-jpeg").toString("base64"),
        }),
      }, 400);

      const cameraPrompt = "Inspect the screen I am pointing my camera at.";
      fakeLive.sendToSideband(providerChatCallId, {
        type: "session.input_transcript.delta",
        event_id: "evt-in-cam-1",
        delta: cameraPrompt,
        start_ms: 1900,
        end_ms: 2100,
      });
      fakeLive.sendToSideband(providerChatCallId, {
        type: "session.delegation.created",
        delegation: {
          id: "del-chat-cam",
          target: "client",
        },
        offset_ms: 2100,
      });

      await pollUntil(
        () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerChatCallId),
        (events) => events.some(
          (entry) => entry.event["type"] === "session.commentary.append"
            && entry.event["delegation_id"] === "del-chat-cam",
        ),
        { description: "camera-attached chat commentary over sideband", timeoutMs: 12_000 },
      );
      const afterCameraSnapshot = await waitChatIdle();
      expect(snapshotRequests.length).toBe(1);
      const cameraUserMessage = afterCameraSnapshot.transcript.messages.find(
        (message) => message.role === "user" && message.content === cameraPrompt,
      );
      expect(cameraUserMessage?.attachments?.length).toBe(1);
      expect(cameraUserMessage?.attachments?.[0]?.mimeType).toBe("image/jpeg");
      const assistantAfterCamera = afterCameraSnapshot.transcript.messages
        .filter((message) => message.role === "assistant")
        .at(-1);
      expect(assistantAfterCamera?.content).toContain("A current frame from the user's live camera is attached to this turn.");
      expect(assistantAfterCamera?.content).toContain("E2E image received: image/jpeg; JPEG signature OK");

      await application.json(`/api/voice/live/${chatSession.call.id}/camera`, {
        method: "POST",
        body: JSON.stringify({ clientId, active: false }),
      });

      // Verify /media switches cleanly to screen sharing + external app audio (group-call mode)
      // and attaches a screen-labeled JPEG snapshot on chat delegation.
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
          (entry) => entry.event["type"] === "session.thinking.append"
            && String(entry.event["content"] ?? "").includes("Microsoft Teams")
            && String(entry.event["content"] ?? "").includes("Clanky")
            && String(entry.event["content"] ?? "").includes("Main Display"),
        ),
        { description: "group-call app audio and screen share context over sideband", timeoutMs: 5_000 },
      );

      // Group-call mode preserves full spoken context without regex stripping,
      // and instructs the coding agent to keep spoken summaries extra brief.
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
      await pollUntil(
        () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerChatCallId),
        (events) => events.some(
          (entry) => entry.event["type"] === "session.commentary.append"
            && entry.event["delegation_id"] === "del-chat-screen",
        ),
        { description: "screen-attached chat commentary over sideband", timeoutMs: 12_000 },
      );
      const afterScreenSnapshot = await waitChatIdle();
      expect(snapshotRequests.length).toBe(2);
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
      expect(assistantAfterScreen?.content).toContain("A multi-person call is active: keep the spoken summary extra brief");
      expect(assistantAfterScreen?.content).toContain("A current frame from the user's shared screen is attached to this turn.");
      expect(assistantAfterScreen?.content).toContain("E2E image received: image/jpeg; JPEG signature OK");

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
      await pollUntil(
        () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerChatCallId),
        (events) => events.some(
          (entry) => entry.event["type"] === "session.thinking.append"
            && String(entry.event["content"] ?? "").includes("External app audio is detached"),
        ),
        { description: "app audio deactivation context over sideband", timeoutMs: 5_000 },
      );
    } finally {
      realtimeSocket.close();
    }

    // If a chat turn triggers a private secret form, voice directs the user to the screen.
    fakeLive.sendToSideband(providerChatCallId, {
      type: "session.input_transcript.delta",
      event_id: "evt-in-3",
      delta: 'Secret request: {"identifier":"voice-cli-token","label":"CLI token","reason":"Authenticate CLI."}',
      start_ms: 2500,
      end_ms: 2800,
    });
    fakeLive.sendToSideband(providerChatCallId, {
      type: "session.delegation.created",
      delegation: {
        id: "del-chat-2",
        target: "client",
      },
      offset_ms: 2800,
    });

    await pollUntil(
      () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerChatCallId),
      (events) => events.some(
        (entry) => entry.event["type"] === "session.commentary.append"
          && String(entry.event["content"] ?? "").includes("private form on screen"),
      ),
      { description: "on-screen secret form guidance over sideband", timeoutMs: 10_000 },
    );

    // Entering standby before close updates call state cleanly and still closes without error.
    fakeLive.sendToSideband(providerChatCallId, {
      type: "session.paused",
      event_id: "evt-chat-paused-1",
    });
    const pausedChatHeartbeat = await pollUntil(
      async () => (await application.json<{ status: string; paused: boolean }>(
        `/api/voice/live/${chatSession.call.id}/heartbeat`,
        {
          method: "POST",
          body: JSON.stringify({
            clientId,
            context: { revision: 3, route: { view: "chat", chatId: chat.config.id } },
          }),
        },
      )).data,
      (state) => state.paused === true,
      { description: "chat call paused state", timeoutMs: 5_000 },
    );
    expect(pausedChatHeartbeat.status).toBe("active");
    expect(pausedChatHeartbeat.paused).toBe(true);

    // Closing chat-bound Live Voice does not cancel the waiting chat and ignores
    // provider shutdown errors such as context_injection_incomplete.
    const closedCall = (await application.json<{ status: string; paused: boolean; error: string | null }>(
      `/api/voice/live/${chatSession.call.id}/close`,
      {
        method: "POST",
        body: JSON.stringify({ clientId }),
      },
    )).data;
    expect(closedCall.status).toBe("closed");
    expect(closedCall.paused).toBe(false);
    expect(closedCall.error).toBeNull();
    expect(fakeLive.cancelledCallIds).toContain(providerChatCallId);
    const chatAfterClose = (await application.json<Chat>(`/api/chats/${chat.config.id}`)).data;
    expect(chatAfterClose.state.status).toBe("waiting");

    // Configure Quick Chat so global Live Voice can create and reuse its persistent workspace chat.
    await application.json("/api/preferences/quick-chat", {
      method: "PUT",
      body: JSON.stringify({
        workspaceId: workspace.id,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
        useWorktree: false,
      }),
    });

    // Global Live Voice works even without models.text (using client delegation) and creates a persistent chat.
    const globalClientSession = (await application.json<LiveSessionResponse>("/api/voice/live", {
      method: "POST",
      body: JSON.stringify({
        sdp: FAKE_OFFER_SDP,
        clientId,
        context: { revision: 4, route: { view: "home" } },
      }),
    }, 201)).data;
    expect(globalClientSession.call.mode).toBe("global");
    expect(typeof globalClientSession.call.chatId).toBe("string");
    expect(globalClientSession.call.paused).toBe(false);
    const persistentChatId = globalClientSession.call.chatId!;

    const persistentChat = (await application.json<Chat>(`/api/chats/${persistentChatId}`)).data;
    expect(persistentChat.config.liveVoiceGlobal).toBe(true);
    expect(persistentChat.config.workspaceId).toBe(workspace.id);
    expect(persistentChat.config.name).toBe("Live Voice");

    // Persistent Live Voice chat is visible in normal chat listings, but excluded when excludeLiveVoiceGlobal=true.
    const allCompactChats = (await application.json<{ items: Array<{ id: string }> }>("/api/chats?view=compact")).data;
    expect(allCompactChats.items.some((entry) => entry.id === persistentChatId)).toBe(true);
    const recentWorkChats = (await application.json<{ items: Array<{ id: string }> }>(
      "/api/chats?view=compact&excludeLiveVoiceGlobal=true",
    )).data;
    expect(recentWorkChats.items.some((entry) => entry.id === persistentChatId)).toBe(false);

    const createdGlobalClientCall = fakeLive.calls[fakeLive.calls.length - 1]!;
    expect((createdGlobalClientCall.session["delegation"] as Record<string, unknown>)["type"]).toBe("client");
    await fakeLive.waitForSideband(createdGlobalClientCall.callId);

    // Send a spoken turn in global Live Voice and confirm it persists in the backing workspace chat.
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
      async () => (await application.json<Snapshot>(`/api/chats/${persistentChatId}/snapshot?full=1`)).data,
      (snapshot) => snapshot.transcript.messages.some((message) =>
        message.role === "user" && message.content.includes("lantern"))
        && snapshot.transcript.messages.some((message) => message.role === "assistant"),
      { description: "persistent global Live Voice turn persisted", timeoutMs: 10_000 },
    );
    await application.json(`/api/voice/live/${globalClientSession.call.id}/close`, {
      method: "POST",
      body: JSON.stringify({ clientId }),
    });

    // Configuring models.text switches global Live Voice to redactor delegation while reusing the same persistent chat.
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
    const updatedSettings = (await application.json<{
      live: { configured: boolean; globalConfigured: boolean; voice: string };
    }>("/api/voice/settings")).data;
    expect(updatedSettings.live.configured).toBe(true);
    expect(updatedSettings.live.globalConfigured).toBe(true);
    expect(updatedSettings.live.voice).toBe("");

    // Changing Quick Chat's model also syncs when opening Live Voice directly from the persistent chat route.
    await application.json("/api/preferences/quick-chat", {
      method: "PUT",
      body: JSON.stringify({
        workspaceId: workspace.id,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "high" },
        useWorktree: false,
      }),
    });

    // Opening Live Voice directly from the persistent Live Voice chat stays in global mode, reuses it, and syncs model.
    const globalSession = (await application.json<LiveSessionResponse>("/api/voice/live", {
      method: "POST",
      body: JSON.stringify({
        sdp: FAKE_OFFER_SDP,
        clientId,
        context: { revision: 5, route: { view: "chat", chatId: persistentChatId } },
      }),
    }, 201)).data;
    expect(globalSession.call.mode).toBe("global");
    expect(globalSession.call.chatId).toBe(persistentChatId);
    expect(globalSession.call.paused).toBe(false);
    const syncedPersistentChat = (await application.json<Chat>(`/api/chats/${persistentChatId}`)).data;
    expect(syncedPersistentChat.config.model.variant).toBe("high");

    const createdGlobalCall = fakeLive.calls[fakeLive.calls.length - 1]!;
    const globalDelegation = createdGlobalCall.session["delegation"] as {
      type: string;
      responses?: {
        model?: string;
        instructions?: string;
        tools?: Array<{ name: string; description?: string }>;
      };
    };
    expect(createdGlobalCall.session["model"]).toBe("gpt-live-1.1");
    expect(createdGlobalCall.session["wake_policy"]).toBeUndefined();
    expect(createdGlobalCall.session["idle_timeout_s"]).toBeUndefined();
    expect(globalDelegation.type).toBe("responses");
    expect(globalDelegation.responses?.model).toBe("gpt-5.4-mini");
    expect(globalDelegation.responses?.tools?.map((tool) => tool.name)).toEqual(["send_to_chat", "keep_in_voice"]);
    expect(createdGlobalCall.session["audio"]).toBeUndefined();
    const globalInstructions = String(createdGlobalCall.session["instructions"] ?? "");
    expect(globalInstructions).toContain("Backchannel policy:");
    expect(globalInstructions).toContain("Interruption policy:");
    expect(globalInstructions).toContain("Camera policy:");
    expect(globalInstructions).toContain("External app audio & group-call policy:");
    expect(globalInstructions).toContain("Delegation policy:");
    expect(globalInstructions).not.toContain("<|SpawnThinking|>");
    expect(globalInstructions.toLowerCase()).not.toContain("coding agent");
    expect(String(globalDelegation.responses?.instructions ?? "").toLowerCase()).not.toContain("coding agent");

    await fakeLive.waitForSideband(createdGlobalCall.callId);

    // Standby works cleanly on the unified session.
    fakeLive.sendToSideband(createdGlobalCall.callId, {
      type: "session.paused",
      event_id: "evt-global-paused-1",
    });
    await pollUntil(
      async () => (await application.json<{ paused: boolean }>(
        `/api/voice/live/${globalSession.call.id}/heartbeat`,
        {
          method: "POST",
          body: JSON.stringify({
            clientId,
            context: { revision: 5, route: { view: "home" } },
          }),
        },
      )).data,
      (state) => state.paused === true,
      { description: "global call paused state", timeoutMs: 5_000 },
    );
    fakeLive.sendToSideband(createdGlobalCall.callId, {
      type: "session.resumed",
      event_id: "evt-global-resumed-1",
    });
    await pollUntil(
      async () => (await application.json<{ paused: boolean }>(
        `/api/voice/live/${globalSession.call.id}/heartbeat`,
        {
          method: "POST",
          body: JSON.stringify({
            clientId,
            context: { revision: 6, route: { view: "settings" } },
          }),
        },
      )).data,
      (state) => state.paused === false,
      { description: "global call resumed state", timeoutMs: 5_000 },
    );

    // Resetting the Live conversation moves the old persistent chat to Trash and binds a brand-new persistent chat.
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
    expect(resetSession.call.chatId).not.toBe(persistentChatId);

    const newPersistentChat = (await application.json<Chat>(`/api/chats/${resetSession.call.chatId!}`)).data;
    expect(newPersistentChat.config.liveVoiceGlobal).toBe(true);
    expect(newPersistentChat.config.workspaceId).toBe(workspace.id);
    const resetCall = fakeLive.calls[fakeLive.calls.length - 1]!;
    expect(resetCall.session["input"]).toEqual([]);

    await application.json(`/api/chats/${persistentChatId}`, {}, 404);
    const trashedChats = (await application.json<{ items: Array<{ id: string }> }>("/api/trash")).data;
    expect(trashedChats.items.some((entry) => entry.id === persistentChatId)).toBe(true);

    // Restoring the previous Live Voice chat from Trash must NOT cause a subsequent reset to reuse it.
    await application.json(`/api/trash/${persistentChatId}/restore`, { method: "POST" });
    const secondResetSession = (await application.json<LiveSessionResponse>(`/api/voice/live/${resetSession.call.id}/conversation`, {
      method: "POST",
      body: JSON.stringify({
        sdp: FAKE_OFFER_SDP,
        clientId,
        context: { revision: 8, route: { view: "home" } },
      }),
    }, 201)).data;
    expect(secondResetSession.call.mode).toBe("global");
    expect(typeof secondResetSession.call.chatId).toBe("string");
    expect(secondResetSession.call.chatId).not.toBe(persistentChatId);
    expect(secondResetSession.call.chatId).not.toBe(resetSession.call.chatId);

    await application.json(`/api/voice/live/${secondResetSession.call.id}/close`, {
      method: "POST",
      body: JSON.stringify({ clientId }),
    });
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    fakeLive.close();
    await application.cleanup();
  }
});

test("chat-bound Live Voice uses the intent redactor when models.text is configured", async () => {
  const tls = await getMeshTestTls();
  const fakeLive = await startFakeLiveVoiceServer();
  const application = await E2EApplication.create();

  try {
    await application.start({
      env: {
        NODE_EXTRA_CA_CERTS: tls.certificatePath,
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

    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");

    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Redactor project",
        directory: application.runDirectory,
        executionHost: host.ref,
        workspaceType: "directory",
        allowWorktrees: false,
        allowClankyContext: true,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;

    const connected = (await application.json<Array<{
      providerID: string; modelID: string; connected: boolean;
    }>>(`/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected);
    if (!connected) throw new Error("Copilot model unavailable");

    const chat = (await application.json<Chat>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Redactor test chat",
        workspaceId: workspace.id,
        useWorktree: false,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
      }),
    }, 201)).data;

    const waitChatIdle = async () => {
      const state = await pollUntil(
        async () => (await application.json<Chat>(`/api/chats/${chat.config.id}`)).data,
        (value) => ["idle", "failed", "stopped"].includes(value.state.status),
        { description: "chat idle", timeoutMs: 10_000, formatLastObserved: JSON.stringify },
      );
      expect(state.state.status).toBe("idle");
      return (await application.json<Snapshot>(`/api/chats/${chat.config.id}/snapshot?full=1`)).data;
    };

    const clientId = crypto.randomUUID();
    const chatSession = (await application.json<LiveSessionResponse>("/api/voice/live", {
      method: "POST",
      body: JSON.stringify({
        sdp: FAKE_OFFER_SDP,
        clientId,
        context: { revision: 1, route: { view: "chat", chatId: chat.config.id } },
      }),
    }, 201)).data;
    expect(chatSession.call.mode).toBe("chat");
    expect(chatSession.call.chatId).toBe(chat.config.id);

    const createdCall = fakeLive.calls[fakeLive.calls.length - 1]!;
    const providerCallId = createdCall.callId;
    const delegation = createdCall.session["delegation"] as {
      type: string;
      responses?: {
        model?: string;
        parallel_tool_calls?: boolean;
        instructions?: string;
        tools?: Array<{ name?: string; description?: string }>;
      };
    };
    expect(createdCall.session["input"]).toEqual([]);
    expect(delegation.type).toBe("responses");
    expect(delegation.responses?.model).toBe("gpt-5.4-mini");
    expect(delegation.responses?.parallel_tool_calls).toBe(false);
    expect((delegation.responses?.tools ?? []).map((tool) => tool.name).sort()).toEqual([
      "keep_in_voice",
      "send_to_chat",
    ]);
    const redactorInstructions = String(delegation.responses?.instructions ?? "");
    expect(redactorInstructions).toContain("send_to_chat");
    expect(redactorInstructions).toContain("keep_in_voice");
    expect(redactorInstructions).toContain("never answer or refuse on its behalf");
    expect(redactorInstructions.toLowerCase()).not.toContain("coding agent");
    expect(String(createdCall.session["instructions"] ?? "").toLowerCase()).not.toContain("coding agent");
    for (const tool of delegation.responses?.tools ?? []) {
      expect(String(tool.description ?? "").toLowerCase()).not.toContain("coding agent");
    }

    await fakeLive.waitForSideband(providerCallId);

    // 1. keep_in_voice holds conversational turns in voice without sending anything to the chat.
    fakeLive.sendToSideband(providerCallId, {
      type: "session.input_transcript.delta",
      event_id: "evt-red-in-1",
      delta: "Wait, don't send anything yet; when I wink, update the title.",
      start_ms: 100,
      end_ms: 400,
    });
    fakeLive.sendToSideband(providerCallId, {
      type: "session.delegation.created",
      delegation: { id: "del-red-1", target: "responses" },
    });
    fakeLive.sendToSideband(providerCallId, {
      type: "response.event",
      delegation_id: "del-red-1",
      event: { type: "response.created", response: { id: "resp-keep-1" } },
    });
    fakeLive.sendToSideband(providerCallId, {
      type: "response.event",
      delegation_id: "del-red-1",
      event: {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "call-keep-1",
          name: "keep_in_voice",
          arguments: JSON.stringify({
            reason: "User is setting up a deferred trigger rule and asked not to send yet.",
            voiceReply: "Got it, I will wait for your wink before sending.",
          }),
        },
      },
    });
    fakeLive.sendToSideband(providerCallId, {
      type: "response.event",
      delegation_id: "del-red-1",
      event: { type: "response.completed", response: { id: "resp-keep-1" } },
    });

    await pollUntil(
      () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerCallId),
      (events) => events.some(
        (entry) => entry.event["type"] === "response.item.create"
          && (entry.event["item"] as Record<string, unknown> | undefined)?.["call_id"] === "call-keep-1",
      ) && events.some((entry) => entry.event["type"] === "response.create"),
      { description: "keep_in_voice tool output and continuation", timeoutMs: 5_000 },
    );

    const keepItem = fakeLive.sidebandEvents.find(
      (entry) => entry.callId === providerCallId
        && entry.event["type"] === "response.item.create"
        && (entry.event["item"] as Record<string, unknown> | undefined)?.["call_id"] === "call-keep-1",
    );
    const keepOutput = JSON.parse(String((keepItem?.event["item"] as Record<string, unknown>)["output"])) as {
      ok: boolean;
      keptInVoice: boolean;
      replyHint: string;
    };
    expect(keepOutput.ok).toBe(true);
    expect(keepOutput.keptInVoice).toBe(true);
    expect(keepOutput.replyHint).toContain("wait for your wink");

    // Finish keep_in_voice continuation response.
    fakeLive.sendToSideband(providerCallId, {
      type: "response.event",
      delegation_id: "del-red-1",
      event: { type: "response.created", response: { id: "resp-keep-2" } },
    });
    fakeLive.sendToSideband(providerCallId, {
      type: "response.event",
      delegation_id: "del-red-1",
      event: { type: "response.completed", response: { id: "resp-keep-2" } },
    });

    // Record a spoken assistant acknowledgement for the voice-only turn so per-chat continuity retains it.
    fakeLive.sendToSideband(providerCallId, {
      type: "session.output_transcript.delta",
      event_id: "evt-red-out-1",
      delta: "Understood, I will keep that note in voice until you ask to send it.",
      start_ms: 900,
      end_ms: 1400,
    });

    const snapshotAfterKeep = (await application.json<Snapshot>(`/api/chats/${chat.config.id}/snapshot?full=1`)).data;
    expect(snapshotAfterKeep.transcript.messages.length).toBe(0);

    // 2. send_to_chat dispatches the clean redacted intent with a live camera snapshot,
    //    holds commentary while the Responses delegation is still active, and delivers
    //    commentary with delegation_id: null once response.completed finishes.
    const validJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString("base64");
    const wsUrl = application.baseUrl.replace(/^http/u, "ws") + "/api/ws";
    const realtimeSocket = new WebSocket(wsUrl, {
      headers: { origin: application.baseUrl },
    } as unknown as string[]);
    const snapshotRequests: Array<{ callId: string; requestId: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Realtime WS subscription timed out")), 5_000);
      realtimeSocket.addEventListener("open", () => {
        realtimeSocket.send(JSON.stringify({
          type: "subscribe",
          subscriptionId: "redactor-camera-snapshots",
          generation: 1,
          interest: {
            kinds: ["state", "content", "action"],
            targets: { clientId },
            types: ["voice.snapshot_request"],
          },
        }));
      });
      realtimeSocket.addEventListener("message", (event) => {
        const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
        if (parsed["type"] === "subscribed") {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (parsed["type"] === "event") {
          const inner = parsed["event"] as Record<string, unknown> | undefined;
          if (inner?.["type"] === "voice.snapshot_request"
            && typeof inner["callId"] === "string"
            && typeof inner["requestId"] === "string") {
            const req = { callId: inner["callId"], requestId: inner["requestId"] };
            snapshotRequests.push(req);
            void application.json(`/api/voice/live/${req.callId}/snapshot`, {
              method: "POST",
              body: JSON.stringify({
                clientId,
                requestId: req.requestId,
                mimeType: "image/jpeg",
                data: validJpegBase64,
              }),
            });
          }
        }
      });
      realtimeSocket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Realtime WS failed"));
      });
    });

    try {
      await application.json(`/api/voice/live/${chatSession.call.id}/camera`, {
        method: "POST",
        body: JSON.stringify({ clientId, active: true }),
      });

      // 2a. When the redactor sets includeVisualSnapshot=false, no frame is requested or attached.
      const nonVisualIntent = "Check git status in the repository.";
      fakeLive.sendToSideband(providerCallId, {
        type: "session.delegation.created",
        delegation: { id: "del-red-novisual", target: "responses" },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: "del-red-novisual",
        event: { type: "response.created", response: { id: "resp-novisual-1" } },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: "del-red-novisual",
        event: {
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: "call-novisual-1",
            name: "send_to_chat",
            arguments: JSON.stringify({
              message: nonVisualIntent,
              intention: "Checking git status",
              includeVisualSnapshot: false,
            }),
          },
        },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: "del-red-novisual",
        event: { type: "response.completed", response: { id: "resp-novisual-1" } },
      });
      await pollUntil(
        () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerCallId),
        (events) => events.some(
          (entry) => entry.event["type"] === "response.item.create"
            && (entry.event["item"] as Record<string, unknown> | undefined)?.["call_id"] === "call-novisual-1",
        ),
        { description: "non-visual send_to_chat tool admission output", timeoutMs: 8_000 },
      );
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: "del-red-novisual",
        event: { type: "response.created", response: { id: "resp-novisual-2" } },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: "del-red-novisual",
        event: { type: "response.completed", response: { id: "resp-novisual-2" } },
      });
      const snapshotAfterNonVisual = await waitChatIdle();
      expect(snapshotRequests.length).toBe(0);
      const nonVisualMessage = snapshotAfterNonVisual.transcript.messages.find(
        (message) => message.role === "user" && message.content === nonVisualIntent,
      );
      expect(nonVisualMessage).toBeDefined();
      expect(nonVisualMessage?.attachments?.length ?? 0).toBe(0);
      // Wait for non-visual commentary to flush so subsequent commentary assertion starts clean.
      await pollUntil(
        () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerCallId),
        (events) => events.some((entry) => entry.event["type"] === "session.commentary.append"),
        { description: "non-visual commentary flush", timeoutMs: 8_000 },
      );
      const priorCommentaryCount = fakeLive.sidebandEvents.filter(
        (entry) => entry.callId === providerCallId && entry.event["type"] === "session.commentary.append",
      ).length;

      // 2b. When includeVisualSnapshot=true, a live JPEG frame is captured and attached.
      const redactedIntent = [
        "List our workspaces, verify the attached camera image, and update the homepage title to Main panel,",
        "while summarizing the active workspace directory, repository layout, current execution host configuration,",
        "and any notable details we should keep in mind before continuing with the next implementation task.",
      ].join(" ");
      fakeLive.sendToSideband(providerCallId, {
        type: "session.delegation.created",
        delegation: { id: "del-red-2", target: "responses" },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: "del-red-2",
        event: { type: "response.created", response: { id: "resp-send-1" } },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: "del-red-2",
        event: {
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: "call-send-1",
            name: "send_to_chat",
            arguments: JSON.stringify({
              message: redactedIntent,
              intention: "Updating homepage title",
              includeVisualSnapshot: true,
            }),
          },
        },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: "del-red-2",
        event: { type: "response.completed", response: { id: "resp-send-1" } },
      });

      await pollUntil(
        () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerCallId),
        (events) => events.some(
          (entry) => entry.event["type"] === "response.item.create"
            && (entry.event["item"] as Record<string, unknown> | undefined)?.["call_id"] === "call-send-1",
        ),
        { description: "send_to_chat tool admission output", timeoutMs: 8_000 },
      );

      const sendItem = fakeLive.sidebandEvents.find(
        (entry) => entry.callId === providerCallId
          && entry.event["type"] === "response.item.create"
          && (entry.event["item"] as Record<string, unknown> | undefined)?.["call_id"] === "call-send-1",
      );
      const sendOutput = JSON.parse(String((sendItem?.event["item"] as Record<string, unknown>)["output"])) as {
        ok: boolean;
        status: string;
      };
      expect(sendOutput).toEqual({ ok: true, status: "sent_to_chat" });

      // Wait for the chat turn to settle and emit part 1 of its multi-part reply
      // via session.thinking.append while the redactor continuation is still open.
      const snapshotAfterSend = await waitChatIdle();
      expect(snapshotRequests.length).toBe(1);
      const userMessages = snapshotAfterSend.transcript.messages.filter((message) => message.role === "user");
      expect(userMessages.length).toBe(2);
      expect(userMessages[1]?.content).toBe(redactedIntent);
      expect(userMessages[1]?.attachments?.length).toBe(1);
      expect(userMessages[1]?.attachments?.[0]?.mimeType).toBe("image/jpeg");

      await pollUntil(
        () => fakeLive.sidebandEvents.filter((entry) => entry.callId === providerCallId),
        (events) => events.some(
          (entry) => entry.event["type"] === "session.thinking.append"
            && entry.event["delegation_id"] === null
            && String(entry.event["content"] ?? "").startsWith("Chat reply (part 1/"),
        ),
        { description: "multi-part chat reply part 1 queued before commentary release", timeoutMs: 8_000 },
      );

      // Part 1 has already been emitted from the settled reply, proving the final
      // commentary chunk is queued and held until the Responses delegation completes.
      const earlyCommentary = fakeLive.sidebandEvents.filter(
        (entry) => entry.callId === providerCallId && entry.event["type"] === "session.commentary.append",
      );
      expect(earlyCommentary.length).toBe(priorCommentaryCount);

      // Complete the redactor continuation response -> commentary flushes with delegation_id: null.
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: "del-red-2",
        event: { type: "response.created", response: { id: "resp-send-2" } },
      });
      fakeLive.sendToSideband(providerCallId, {
        type: "response.event",
        delegation_id: "del-red-2",
        event: { type: "response.completed", response: { id: "resp-send-2" } },
      });

      await pollUntil(
        () => fakeLive.sidebandEvents.filter(
          (entry) => entry.callId === providerCallId && entry.event["type"] === "session.commentary.append",
        ),
        (events) => events.length > priorCommentaryCount,
        { description: "commentary flush after redactor response.completed", timeoutMs: 8_000 },
      );

      const commentaryEvents = fakeLive.sidebandEvents.filter(
        (entry) => entry.callId === providerCallId && entry.event["type"] === "session.commentary.append",
      );
      expect(commentaryEvents.length).toBe(priorCommentaryCount + 1);
      const latestCommentary = commentaryEvents[commentaryEvents.length - 1];
      expect(latestCommentary?.event["delegation_id"]).toBeNull();
      expect(String(latestCommentary?.event["content"] ?? "")).toContain("— final):");
      const replySidebandText = fakeLive.sidebandEvents
        .filter((entry) => entry.callId === providerCallId
          && (entry.event["type"] === "session.thinking.append" || entry.event["type"] === "session.commentary.append"))
        .map((entry) => String(entry.event["content"] ?? ""))
        .join("\n");
      expect(replySidebandText).toContain("E2E image received: image/jpeg; JPEG signature OK");
      expect(replySidebandText).toContain(workspace.id);
    } finally {
      realtimeSocket.close();
    }

    const closedCall = (await application.json<{ status: string; error: string | null }>(
      `/api/voice/live/${chatSession.call.id}/close`,
      {
        method: "POST",
        body: JSON.stringify({ clientId }),
      },
    )).data;
    expect(closedCall.status).toBe("closed");
    expect(closedCall.error).toBeNull();

    // Post a new chat turn while Live Voice is closed, then reopen on the same chat
    // to verify voice-only continuity, post-close chat delta separation, and resume boundary.
    await application.json(`/api/chats/${chat.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "Follow-up typed while voice was closed." }),
    });
    await waitChatIdle();

    const resumedSession = (await application.json<LiveSessionResponse>("/api/voice/live", {
      method: "POST",
      body: JSON.stringify({
        sdp: FAKE_OFFER_SDP,
        clientId,
        context: { revision: 2, route: { view: "chat", chatId: chat.config.id } },
      }),
    }, 201)).data;
    const resumedCall = fakeLive.calls[fakeLive.calls.length - 1]!;
    await fakeLive.waitForSideband(resumedCall.callId);

    const resumedInput = resumedCall.session["input"] as Array<{
      role: string;
      content: Array<{ type: string; text: string }>;
    }>;
    const voiceContinuityIndex = resumedInput.findIndex(
      (item) => item.role === "developer"
        && item.content[0]?.text.includes("[Prior Live Voice conversation on this chat before pause")
        && item.content[0]?.text.includes("keep that note in voice"),
    );
    const deltaHeaderIndex = resumedInput.findIndex(
      (item) => item.role === "developer"
        && item.content[0]?.text.includes("[Chat activity while Live Voice was closed"),
    );
    const deltaUserIndex = resumedInput.findIndex(
      (item) => item.role === "user"
        && item.content[0]?.text.includes("Follow-up typed while voice was closed."),
    );
    expect(voiceContinuityIndex).toBeGreaterThan(-1);
    expect(deltaHeaderIndex).toBeGreaterThan(voiceContinuityIndex);
    expect(deltaUserIndex).toBeGreaterThan(deltaHeaderIndex);
    expect(resumedInput.at(-1)?.role).toBe("developer");
    expect(resumedInput.at(-1)?.content[0]?.text).toContain("[Live Voice resumed — session #2");
    expect(resumedInput.at(-1)?.content[0]?.text).toContain("Wait in complete silence");

    const closedResumed = (await application.json<{ status: string; error: string | null }>(
      `/api/voice/live/${resumedSession.call.id}/close`,
      {
        method: "POST",
        body: JSON.stringify({ clientId }),
      },
    )).data;
    expect(closedResumed.status).toBe("closed");
    expect(closedResumed.error).toBeNull();

    // Moving the chat to Trash while Live Voice is closed must invalidate cached per-chat voice continuity,
    // so restoring and reopening Live Voice starts fresh without restoring deleted voice context.
    await application.json(`/api/chats/${chat.config.id}`, { method: "DELETE" });
    await application.json(`/api/trash/${chat.config.id}/restore`, { method: "POST" });

    const postRestoreSession = (await application.json<LiveSessionResponse>("/api/voice/live", {
      method: "POST",
      body: JSON.stringify({
        sdp: FAKE_OFFER_SDP,
        clientId,
        context: { revision: 3, route: { view: "chat", chatId: chat.config.id } },
      }),
    }, 201)).data;
    const postRestoreCall = fakeLive.calls[fakeLive.calls.length - 1]!;
    await fakeLive.waitForSideband(postRestoreCall.callId);

    const postRestoreInput = postRestoreCall.session["input"] as Array<{
      role: string;
      content: Array<{ type: string; text: string }>;
    }>;
    expect(postRestoreInput.some(
      (item) => item.content[0]?.text.includes("[Prior Live Voice conversation on this chat before pause"),
    )).toBe(false);
    expect(postRestoreInput.at(-1)?.role).toBe("developer");
    expect(postRestoreInput.at(-1)?.content[0]?.text).toContain("[Live Voice session started — boundary marker]");

    const closedPostRestore = (await application.json<{ status: string; error: string | null }>(
      `/api/voice/live/${postRestoreSession.call.id}/close`,
      {
        method: "POST",
        body: JSON.stringify({ clientId }),
      },
    )).data;
    expect(closedPostRestore.status).toBe("closed");
    expect(closedPostRestore.error).toBeNull();
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    fakeLive.close();
    await application.cleanup();
  }
});
