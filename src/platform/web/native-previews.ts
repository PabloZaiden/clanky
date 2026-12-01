import { z } from "zod";
import { parsePreviewBridgePath } from "@/shared/preview";
import { appResourceUrl } from "../../lib/public-path";
import { getClientSession, getClientStorageScope } from "./client-session";

const previewTargetSchema = z.object({
  kind: z.enum(["workspace", "server"]),
  reference: z.string().min(1),
});

export const nativePreviewSchema = z.object({
  id: z.string().uuid(),
  previewId: z.string().optional(),
  target: previewTargetSchema,
  port: z.number().int().min(1).max(65535),
  path: z.string(),
  protocol: z.enum(["http", "https"]),
  status: z.enum(["starting", "active", "interrupted"]),
  url: z.string().url().optional(),
  error: z.string().optional(),
});

export const nativePreviewListSchema = z.array(nativePreviewSchema);
export type NativePreview = z.infer<typeof nativePreviewSchema>;
type StartNativePreviewOptions = Pick<NativePreview, "target" | "port" | "path" | "protocol">;

interface NativePreviewBridge {
  platform: "ios" | "macos";
  supportsOpenPath?: true;
  postMessage(message:
    | { type: "list" | "reset" }
    | { type: "open"; id: string; path?: string }
    | { type: "close"; id: string }
    | (StartNativePreviewOptions & { type: "start"; socketUrl: string })
  ): Promise<unknown>;
}

declare global {
  interface Window {
    clankyPreviews?: NativePreviewBridge;
  }
}

export async function resetNativePreviews(): Promise<void> {
  if (window.clankyPreviews) {
    z.literal(true).parse(await window.clankyPreviews.postMessage({ type: "reset" }));
  }
}

export async function nativePreviewAction(type: "open" | "close", id: string): Promise<void> {
  if (!window.clankyPreviews) throw new Error("Update the native app to manage local previews.");
  z.literal(true).parse(await window.clankyPreviews.postMessage({ type, id }));
}

export async function openNativePreviewPath(id: string, path: string): Promise<void> {
  const bridge = window.clankyPreviews;
  if (!bridge?.supportsOpenPath) throw new Error("Update the native app to open preview links.");
  z.literal(true).parse(await bridge.postMessage({ type: "open", id, path }));
}

export async function startNativePreview(
  options: StartNativePreviewOptions,
  validateTarget?: () => void,
): Promise<NativePreview> {
  const bridge = window.clankyPreviews;
  if (!bridge) throw new Error("Update the native app to start previews on this device.");
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error("Remote port must be between 1 and 65535.");
  }
  if (!parsePreviewBridgePath(options.path)) {
    throw new Error("Initial path must be a local path beginning with /.");
  }
  const owner = getClientStorageScope();
  const generation = getClientSession().generation;
  const resource = await appResourceUrl("/api/previews/bridge", "websocket");
  try {
    const session = getClientSession();
    if (getClientStorageScope() !== owner || session.generation !== generation || !session.authenticated) {
      throw new Error("The server session changed before the preview could start.");
    }
    validateTarget?.();
    return nativePreviewSchema.parse(await bridge.postMessage({
      ...options, type: "start", socketUrl: resource.url,
    }));
  } finally {
    resource.dispose?.();
  }
}
