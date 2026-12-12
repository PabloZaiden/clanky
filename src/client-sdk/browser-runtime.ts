/**
 * Clanky browser composition; integrated and detached API modes stay unchanged.
 */

import {
  configureWebAppPreferences,
  createBrowserPreferenceAdapter,
  createLogger,
  getWebAppClientBootstrap,
  getWebAppClientMode,
  getWebAppClientVersion,
  initializeWebAppTheme,
} from "@pablozaiden/webapp/web";
import { getClientSession, getClientStorageScope, subscribeClientSession } from "@/platform/web/client-session";
import { initializeFrontendAlignment, reportFrontendAlignmentEndpoint } from "@/platform/web/frontend-alignment";
import type { WorkspaceConnectionStatus } from "@/shared/collaboration";
import { getDemoStorage } from "./demo/storage";
import { DomainError } from "../domain/domain-error";
import { BrowserCollaborationClient } from "./collaboration/browser";
import { configureClientRuntime } from "./public-path";
import { initializePerformanceStats } from "@/platform/web/performance-stats";

const log = createLogger("browser-runtime");
let client: BrowserCollaborationClient | undefined;

export function isBrowserCollaborationClient(): boolean {
  return getWebAppClientMode() === "external";
}

export function getBrowserCollaborationClient(): BrowserCollaborationClient | undefined {
  if (!isBrowserCollaborationClient()) return undefined;
  if (!client) throw new DomainError("collaboration_client_unavailable", "The browser collaboration client has not started.");
  return client;
}

function selectCollaborationAlignmentEndpoint(
  connections: readonly WorkspaceConnectionStatus[],
): string | undefined {
  // Align only when every active Direct connection targets the same controller URL,
  // avoiding oscillation when multiple distinct controllers are active simultaneously.
  const endpoints = new Set<string>();
  for (const item of connections) {
    if (item.connection.status !== "active" || item.connection.controllerUrl === undefined) {
      continue;
    }
    const normalized = item.connection.controllerUrl.trim().replace(/\/+$/, "");
    if (normalized) endpoints.add(normalized);
    if (endpoints.size > 1) return undefined;
  }
  return endpoints.size === 1 ? [...endpoints][0] : undefined;
}

export async function initializeClankyClient(): Promise<void> {
  configureClientRuntime(getWebAppClientBootstrap());
  const browserAdapter = createBrowserPreferenceAdapter();
  const configurePreferences = () => configureWebAppPreferences({
    adapter: getClientSession().demo ? getDemoStorage() : browserAdapter,
    scope: getClientStorageScope,
  });
  configurePreferences();
  initializePerformanceStats(getWebAppClientMode(), getWebAppClientVersion());
  subscribeClientSession(() => {
    if (!getClientSession().demo) return;
    configurePreferences();
    initializeWebAppTheme();
  });
  initializeWebAppTheme();
  if (!isBrowserCollaborationClient()) return;
  initializeFrontendAlignment();
  client = await BrowserCollaborationClient.open({
    catalogUrl: new URL("./webapp-assets/collaboration-operations.json", document.baseURI),
    logger: log,
  });
  const syncCollaborationAlignment = () => {
    reportFrontendAlignmentEndpoint(
      selectCollaborationAlignmentEndpoint(client!.connections.getSnapshot().connections),
    );
  };
  syncCollaborationAlignment();
  client.connections.subscribe(syncCollaborationAlignment);
  configureClientRuntime({ mode: "external", external: client });
  initializeWebAppTheme();
  let retired = false;
  window.addEventListener("pagehide", () => {
    retired = true;
    // Page exit cannot await JavaScript; the client still owns and reports stop.
    void client!.stop().catch((error: unknown) => log.error("Browser transport shutdown failed", { error: String(error) }));
  }, { once: true });
  window.addEventListener("pageshow", (event: PageTransitionEvent) => {
    if (event.persisted) window.location.reload();
  });
  document.addEventListener("visibilitychange", () => {
    if (!retired && document.visibilityState === "visible") client!.resynchronize();
  });
}
