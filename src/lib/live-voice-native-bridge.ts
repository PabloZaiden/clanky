/**
 * Production native macOS Live Voice media bridge contract.
 * Implemented by `native/macOS/NativeLiveVoiceMedia.swift` using an origin-scoped
 * `WKScriptMessageHandlerWithReply`, `ScreenCaptureKit` for display/window sharing,
 * and Core Audio Process Tap (macOS 14.2+) for system audio excluding Clanky.
 */

export interface LiveVoiceShareableDisplay {
  id: number;
  name: string;
  width: number;
  height: number;
}

export interface LiveVoiceShareableWindow {
  id: number;
  title: string;
  appName: string;
  bundleId?: string;
  pid: number;
  width: number;
  height: number;
  iconDataUrl?: string;
}

export interface LiveVoiceShareableSources {
  permission: "granted" | "denied";
  displays: LiveVoiceShareableDisplay[];
  windows: LiveVoiceShareableWindow[];
}

export type LiveVoiceNativeScreenTarget =
  | { kind: "display"; displayId: number }
  | { kind: "window"; windowId: number };

export interface LiveVoiceNativeSourceEndedEvent {
  kind: "systemAudio" | "screen";
  reason: string;
}

export interface LiveVoiceNativePermissionStatus {
  granted: boolean;
  canRequest: boolean;
}

export interface ClankyNativeLiveVoiceMediaBridge {
  version: 1;
  systemAudioSupported: boolean;
  getPermission: () => Promise<LiveVoiceNativePermissionStatus>;
  requestPermission: () => Promise<{ granted: boolean }>;
  openScreenRecordingSettings: () => Promise<void>;
  listSources: () => Promise<LiveVoiceShareableSources>;
  startSystemAudio: () => Promise<{ active: boolean; label: string }>;
  stopSystemAudio: () => Promise<void>;
  startScreenShare: (
    target: LiveVoiceNativeScreenTarget,
  ) => Promise<{ active: boolean; label: string; width: number; height: number }>;
  stopScreenShare: () => Promise<void>;
  stopAll: () => Promise<void>;
  onSystemAudioPcm: (listener: (sampleRate: number, pcmBase64: string) => void) => () => void;
  onScreenFrame: (listener: (jpegBase64: string, width: number, height: number) => void) => () => void;
  onSourceEnded: (listener: (event: LiveVoiceNativeSourceEndedEvent) => void) => () => void;
}

declare global {
  interface Window {
    clankyNativeLiveVoiceMedia?: ClankyNativeLiveVoiceMediaBridge;
  }
}

export function getNativeLiveVoiceMediaBridge(): ClankyNativeLiveVoiceMediaBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = window.clankyNativeLiveVoiceMedia;
  return bridge && bridge.version === 1 ? bridge : null;
}

export function decodeInt16PcmBase64ToFloat32(base64: string): Float32Array<ArrayBuffer> {
  const binary = atob(base64);
  const sampleCount = Math.floor(binary.length / 2);
  const out = new Float32Array(new ArrayBuffer(sampleCount * 4));
  for (let i = 0; i < sampleCount; i += 1) {
    const lo = binary.charCodeAt(i * 2);
    const hi = binary.charCodeAt(i * 2 + 1);
    const raw = (hi << 8) | lo;
    const signed = raw >= 0x8000 ? raw - 0x10000 : raw;
    out[i] = signed / 32768;
  }
  return out;
}
