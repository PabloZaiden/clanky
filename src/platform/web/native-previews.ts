import { appJson, appResourceUrl } from "@pablozaiden/webapp/web";
import { z } from "zod";
import { parsePreviewBridgePath } from "@/shared/preview";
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
  supportsAppLifetime?: true;
  postMessage(message:
    | { type: "list" | "reset" }
    | { type: "session"; endpoint: string; clientId: string; familyId: string }
    | { type: "retire"; endpoint: string; clientId: string }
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

interface MacPreviewSession {
  endpoint: string;
  reset: Promise<void>;
  binding?: Promise<void>;
}

let macPreviewSession: MacPreviewSession | undefined;

export async function resetNativePreviews(): Promise<void> {
  if (window.clankyPreviews) {
    z.literal(true).parse(await window.clankyPreviews.postMessage({ type: "reset" }));
  }
}

export async function setMacNativePreviewSession(endpoint?: string): Promise<void> {
  if (!window.clankyPreviews?.supportsAppLifetime) return;
  const reset = macPreviewSession ? resetNativePreviews() : Promise.resolve();
  macPreviewSession = endpoint ? { endpoint, reset } : undefined;
  await reset;
}

export async function retireMacNativePreviews(credential?: { baseUrl: string; clientId: string }): Promise<void> {
  const bridge = window.clankyPreviews;
  if (!bridge?.supportsAppLifetime || !credential) return;
  const session = macPreviewSession;
  if (session?.endpoint === credential.baseUrl) macPreviewSession = undefined;
  z.literal(true).parse(await bridge.postMessage({
    type: "retire", endpoint: credential.baseUrl, clientId: credential.clientId,
  }));
}

export async function prepareNativePreviews(): Promise<void> {
  const bridge = window.clankyPreviews;
  const session = macPreviewSession;
  if (!bridge?.supportsAppLifetime || !session) return;
  session.binding ??= (async () => {
    await session.reset;
    if (macPreviewSession !== session) return;
    const status = z.object({ sessionFamilyId: z.uuid(), clientId: z.string().min(1) })
      .safeParse(await appJson("/api/auth/status"));
    if (macPreviewSession !== session) return;
    if (!status.success) throw new Error("Update the Clanky controller to use app-scoped previews.");
    z.literal(true).parse(await bridge.postMessage({
      type: "session", endpoint: session.endpoint, clientId: status.data.clientId, familyId: status.data.sessionFamilyId,
    }));
  })().catch(error => {
    session.binding = undefined;
    throw error;
  });
  await session.binding;
}

if (typeof window !== "undefined" && window.clankyPreviews?.platform === "macos") {
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && macPreviewSession) macPreviewSession.binding = undefined;
  });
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
  await prepareNativePreviews();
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
