import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { ConfirmDialog, useToast } from "@pablozaiden/webapp/web";
import {
  executionHostBindingsEqual, executionHostRefsEqual, getChatWorkspaceId, getExecutionHostSourceId,
  type Chat, type ExecutionHostBinding, type ExecutionHostDescriptor, type Workspace,
} from "@/shared";
import { parsePreviewBridgePath } from "@/shared/preview";
import { getClientSession } from "../../platform/web/client-session";
import {
  nativePreviewListSchema, openNativePreviewPath, prepareNativePreviews, startNativePreview, type NativePreview,
} from "../../platform/web/native-previews";

type PreviewTarget = NativePreview["target"];
export type ChatPreviewScope = { target: PreviewTarget; binding: ExecutionHostBinding; name: string };
type PreviewLink = Pick<NativePreview, "port" | "path" | "protocol">;
type PreviewRequest = { link: PreviewLink; scope: ChatPreviewScope; generation: number };

export function getChatPreviewScope(
  chat: Chat,
  workspace: Workspace | undefined,
  hosts: readonly ExecutionHostDescriptor[],
): ChatPreviewScope | undefined {
  const source = chat.config.source;
  if (source?.kind === "execution_host") {
    const host = source.executionHost.host;
    if (host.kind === "local") return;
    return {
      target: { kind: "server", reference: getExecutionHostSourceId(host) },
      binding: source.executionHost,
      name: hosts.find(({ ref }) => executionHostRefsEqual(ref, host))?.name ?? "remote worker",
    };
  }
  if (!workspace || workspace.id !== getChatWorkspaceId(chat) || workspace.access === "read") return;
  const binding = chat.config.executionHostBinding;
  if (!binding || binding.host.kind === "local" || !executionHostBindingsEqual(binding, workspace.executionHostBinding)) return;
  return {
    target: { kind: "workspace", reference: workspace.id },
    binding,
    name: hosts.find(({ ref }) => executionHostRefsEqual(ref, binding.host))?.name ?? `remote worker for ${workspace.name}`,
  };
}

function parseLoopbackLink(href: string): PreviewLink | undefined {
  if (!/^https?:\/\/(?:localhost|127\.0\.0\.1)(?=[:/?#]|$)/i.test(href) || !URL.canParse(href)) return;
  const url = new URL(href);
  if (url.username || url.password) return;
  const protocol = url.protocol === "https:" ? "https" : "http";
  const port = url.port ? Number(url.port) : protocol === "https" ? 443 : 80;
  const path = parsePreviewBridgePath(url.href.slice(url.origin.length));
  if (port > 0 && path) return { protocol, port, path };
}

function sameTarget(left: PreviewTarget, right: PreviewTarget): boolean {
  return left.kind === right.kind && left.reference === right.reference;
}

function matchesScope(current: ChatPreviewScope | undefined, requested: ChatPreviewScope): boolean {
  return current !== undefined && sameTarget(current.target, requested.target)
    && executionHostBindingsEqual(current.binding, requested.binding);
}

export function useChatPreviewLinks(scope: ChatPreviewScope | undefined) {
  const toast = useToast();
  const busy = useRef(false);
  const currentScope = useRef(scope);
  const [pending, setPending] = useState<PreviewRequest | null>(null);
  const [starting, setStarting] = useState(false);
  const session = getClientSession();
  const bridge = window.clankyPreviews;
  const enabled = scope && bridge?.supportsOpenPath && session.authenticated && !session.demo;
  const confirmation = enabled && pending
    && pending.generation === session.generation && matchesScope(scope, pending.scope)
    ? pending : null;

  useLayoutEffect(() => {
    currentScope.current = scope;
    return () => { currentScope.current = undefined; };
  }, [scope]);

  async function openPreview(request: PreviewRequest, allowStart: boolean) {
    if (!bridge?.supportsOpenPath || busy.current) return;
    busy.current = true;
    if (allowStart) setStarting(true);
    const { link, generation } = request;
    const { target } = request.scope;
    const validateRequest = () => {
      const current = getClientSession();
      if (current.generation !== generation || !current.authenticated || window.clankyPreviews !== bridge) {
        throw new Error("The server session changed before the preview could open.");
      }
      if (!matchesScope(currentScope.current, request.scope)) {
        throw new Error("The chat execution target changed before the preview could open.");
      }
    };
    try {
      await prepareNativePreviews();
      validateRequest();
      const previews = nativePreviewListSchema.parse(await bridge.postMessage({ type: "list" }));
      validateRequest();
      const existing = previews.find((preview) =>
        preview.status === "active" && preview.port === link.port && preview.protocol === link.protocol
        && sameTarget(preview.target, target));
      if (existing) {
        await openNativePreviewPath(existing.id, link.path);
      } else if (allowStart) {
        const preview = await startNativePreview({ target, ...link }, validateRequest);
        validateRequest();
        await openNativePreviewPath(preview.id, link.path);
      } else {
        setPending(request);
      }
    } catch (error) {
      toast.error(`Unable to open preview: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      busy.current = false;
      if (allowStart) {
        setPending(null);
        setStarting(false);
      }
    }
  }

  function onClick(event: MouseEvent<HTMLDivElement>) {
    if (!enabled || event.defaultPrevented || event.button !== 0
      || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const anchor = event.target instanceof Element && event.target.closest("a[href]");
    if (!(anchor instanceof HTMLAnchorElement) || !event.currentTarget.contains(anchor)) return;
    const href = anchor.getAttribute("href");
    const link = href && parseLoopbackLink(href);
    if (!link) return;
    event.preventDefault();
    if (!confirmation) void openPreview({ link, scope, generation: session.generation }, false);
  }

  return {
    onClick: enabled ? onClick : undefined,
    dialog: <ConfirmDialog
      open={confirmation !== null}
      title="Create and open preview?"
      message={confirmation ? `Port ${confirmation.link.port} on ${scope?.name}.` : ""}
      confirmLabel="Create and open"
      loading={starting}
      onCancel={() => setPending(null)}
      onConfirm={() => { if (confirmation) void openPreview(confirmation, true); }}
    />,
  };
}
