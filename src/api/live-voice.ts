/**
 * User/tab-owned WebRTC voice lifecycle routes.
 */

import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  LiveVoiceSessionRequestSchema, LiveVoiceHeartbeatSchema, LiveVoiceCloseSchema,
  LiveVoicePromoteSchema, LiveVoiceCameraStateSchema, LiveVoiceMediaStateSchema, LiveVoiceSnapshotSchema,
} from "@/contracts/schemas/voice";
import { liveVoiceManager } from "../core/live-voice-manager";
import { toLightweightChat } from "./chats/helpers";
import { isDomainError } from "../domain/domain-error";
import { domainErrorResponse } from "./helpers";
import { parseAndValidate } from "./validation";
import { excludeFromAllAutomation } from "./execution-automation";

const log = createLogger("api:live-voice");
function liveErrorResponse(error: unknown): Response {
  const response = domainErrorResponse(error, {
    policy: "voice",
    fallback: { error: "voice_live_failed", message: "The Live call could not be completed.", status: 500 },
  });
  log[response.status >= 500 ? "error" : "warn"]("Live call request failed", {
    code: isDomainError(error) ? error.code : "unexpected_error", status: response.status,
  });
  return response;
}
const NO_STORE = { "Cache-Control": "no-store" };

export const liveVoiceRoutes = defineRoutes({
  "/api/voice/live": {
    auth: "user", sameOrigin: "mutations",
    description: "Read Live availability or create an originating-tab-owned voice session.",
    operations: {
      GET: { automation: excludeFromAllAutomation("infrastructure", "Voice lifecycle is not a model tool.") },
      POST: { requestSchema: LiveVoiceSessionRequestSchema, automation: excludeFromAllAutomation("infrastructure", "Private SDP and call admission.") },
    },
    async GET() {
      return Response.json(liveVoiceManager.getAvailability(), { headers: NO_STORE });
    },
    async POST(req) {
      const validation = await parseAndValidate(LiveVoiceSessionRequestSchema, req);
      if (!validation.success) return validation.response;
      try {
        return Response.json(await liveVoiceManager.create({ ...validation.data, signal: req.signal }), {
          status: 201, headers: NO_STORE,
        });
      } catch (error) { return liveErrorResponse(error); }
    },
  },
  "/api/voice/live/:callId": {
    auth: "user", sameOrigin: "mutations",
    description: "Read an owned Live call lifecycle without transcript or provider identifiers.",
    operations: { GET: { automation: excludeFromAllAutomation("infrastructure", "Voice lifecycle is not a model tool.") } },
    async GET(_req, ctx) {
      try { return Response.json(liveVoiceManager.getState(ctx.params["callId"]!), { headers: NO_STORE }); }
      catch (error) { return liveErrorResponse(error); }
    },
  },
  "/api/voice/live/:callId/conversation": {
    auth: "user", sameOrigin: "mutations",
    description: "Start a fresh ephemeral Global Live Voice conversation and renegotiate audio without replacing the microphone.",
    requestSchema: LiveVoiceSessionRequestSchema,
    operations: { POST: { automation: excludeFromAllAutomation("infrastructure", "Private SDP and originating-client conversation change.") } },
    async POST(req, ctx) {
      const validation = await parseAndValidate(LiveVoiceSessionRequestSchema, req);
      if (!validation.success) return validation.response;
      try {
        return Response.json(await liveVoiceManager.startNewConversation(ctx.params["callId"]!, {
          ...validation.data, signal: req.signal,
        }), { status: 201, headers: NO_STORE });
      } catch (error) { return liveErrorResponse(error); }
    },
  },
  "/api/voice/live/:callId/promote": {
    auth: "user", sameOrigin: "mutations",
    description: "Promote the active ephemeral Global Live Voice conversation into a new standalone Quick Chat and close the Live call.",
    requestSchema: LiveVoicePromoteSchema,
    operations: { POST: { automation: excludeFromAllAutomation("infrastructure", "Originating-client voice handoff.") } },
    async POST(req, ctx) {
      const validation = await parseAndValidate(LiveVoicePromoteSchema, req);
      if (!validation.success) return validation.response;
      try {
        const promoted = await liveVoiceManager.promoteToQuickChat(ctx.params["callId"]!, validation.data.clientId);
        return Response.json({
          chatId: promoted.config.id,
          workspaceId: promoted.config.workspaceId,
          chat: await toLightweightChat(promoted),
        }, { status: 201, headers: NO_STORE });
      } catch (error) { return liveErrorResponse(error); }
    },
  },
  "/api/voice/live/:callId/heartbeat": {
    auth: "user", sameOrigin: "mutations",
    description: "Renew the originating client's Live lease.",
    requestSchema: LiveVoiceHeartbeatSchema,
    operations: { POST: { automation: excludeFromAllAutomation("infrastructure", "Private originating-client lease.") } },
    async POST(req, ctx) {
      const validation = await parseAndValidate(LiveVoiceHeartbeatSchema, req);
      if (!validation.success) return validation.response;
      try {
        return Response.json(liveVoiceManager.heartbeat(
          ctx.params["callId"]!, validation.data.clientId,
        ), { headers: NO_STORE });
      } catch (error) { return liveErrorResponse(error); }
    },
  },
  "/api/voice/live/:callId/close": {
    auth: "user", sameOrigin: "mutations",
    description: "End the originating client's Live call without stopping delegated work.",
    requestSchema: LiveVoiceCloseSchema,
    operations: { POST: { automation: excludeFromAllAutomation("infrastructure", "Voice lifecycle is not a model tool.") } },
    async POST(req, ctx) {
      const validation = await parseAndValidate(LiveVoiceCloseSchema, req);
      if (!validation.success) return validation.response;
      try {
        return Response.json(await liveVoiceManager.close(ctx.params["callId"]!, validation.data.clientId), { headers: NO_STORE });
      } catch (error) { return liveErrorResponse(error); }
    },
  },
  "/api/voice/live/:callId/camera": {
    auth: "user", sameOrigin: "mutations",
    description: "Update whether the originating client's Live camera or screen stream is active.",
    requestSchema: LiveVoiceCameraStateSchema,
    operations: { POST: { automation: excludeFromAllAutomation("infrastructure", "Browser media state is not a model tool.") } },
    async POST(req, ctx) {
      const validation = await parseAndValidate(LiveVoiceCameraStateSchema, req);
      if (!validation.success) return validation.response;
      try {
        const videoSource = validation.data.active ? (validation.data.source ?? "camera") : "off";
        return Response.json(
          liveVoiceManager.setMediaState(ctx.params["callId"]!, validation.data.clientId, {
            videoSource,
            videoLabel: validation.data.active ? (validation.data.label ?? null) : null,
          }),
          { headers: NO_STORE },
        );
      } catch (error) { return liveErrorResponse(error); }
    },
  },
  "/api/voice/live/:callId/media": {
    auth: "user", sameOrigin: "mutations",
    description: "Update the originating client's Live video source and external application audio state.",
    requestSchema: LiveVoiceMediaStateSchema,
    operations: { POST: { automation: excludeFromAllAutomation("infrastructure", "Browser media state is not a model tool.") } },
    async POST(req, ctx) {
      const validation = await parseAndValidate(LiveVoiceMediaStateSchema, req);
      if (!validation.success) return validation.response;
      try {
        const { clientId, ...update } = validation.data;
        return Response.json(
          liveVoiceManager.setMediaState(ctx.params["callId"]!, clientId, update),
          { headers: NO_STORE },
        );
      } catch (error) { return liveErrorResponse(error); }
    },
  },
  "/api/voice/live/:callId/snapshot": {
    auth: "user", sameOrigin: "mutations",
    description: "Submit a requested JPEG camera frame for an active Live delegation.",
    requestSchema: LiveVoiceSnapshotSchema,
    operations: { POST: { automation: excludeFromAllAutomation("infrastructure", "Browser media capture is not a model tool.") } },
    async POST(req, ctx) {
      const validation = await parseAndValidate(LiveVoiceSnapshotSchema, req);
      if (!validation.success) return validation.response;
      try {
        return Response.json(
          liveVoiceManager.submitCameraSnapshot(
            ctx.params["callId"]!,
            validation.data.clientId,
            validation.data.requestId,
            validation.data.mimeType,
            validation.data.data,
          ),
          { headers: NO_STORE },
        );
      } catch (error) { return liveErrorResponse(error); }
    },
  },
});
