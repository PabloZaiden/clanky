/**
 * Voice-specific activity and short model intention labels.
 */

import { z } from "zod";

export const LIVE_VOICE_MAX_SNAPSHOT_BYTES = 1_500_000;

export interface LiveVoiceActivityEvent {
  type: "voice.activity";
  clientId: string;
  callId: string;
  processing: boolean;
  paused: boolean;
  intention: string | null;
}

export interface LiveVoiceSnapshotRequestEvent {
  type: "voice.snapshot_request";
  clientId: string;
  callId: string;
  requestId: string;
}

export const LiveVoiceIntentionSchema = z.string().trim().min(1).max(80)
  .refine((value) => !/[\r\n]/u.test(value), "Use one short line");
