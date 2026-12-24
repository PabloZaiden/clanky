import { Fragment, forwardRef, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  Button,
  Panel,
  ThemeProvider,
  WebAppRoot,
  replaceWebAppRoute,
  isThemePreference,
  setLogLevel,
  useRealtimeRefresh,
  type WebAppAppearanceAdapter,
  type WebAppRootController,
} from "@pablozaiden/webapp/web";
import { appJson, appPagePath, getWebAppClientVersion } from "./api-client";
import { DeviceVerificationScreen, PasskeyAuthScreen, UserSetupScreen } from "./auth-screens";
import { getClientSession, invalidateClientSession } from "./client-session";
import { activatePendingFrontendAlignment, hasPendingFrontendAlignment, subscribeFrontendAlignment } from "./frontend-alignment";
import { ServerAccountScreen } from "./server-account";
import { SettingsView } from "./settings/settings-view";
import type { WebAppRootProps } from "./root-types";
import { WebAppConfigProvider, useWebAppConfig } from "./webapp-config";
import type { ThemePreference } from "../contracts";
import { useSidebarPinProvider } from "@/hooks/useSidebarPinProvider";
import { AppearancePreferenceSchema, CLANKY_APPEARANCE } from "@/contracts/schemas/appearance";
import { CLANKY_REALTIME_RESOURCES } from "@/shared/realtime";
import { PerformanceStatsPanel } from "./performance-stats-panel";
import { CLANKY_VERSION } from "../../version";

function pagePath(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

function useAccountTheme() {
  const { config } = useWebAppConfig();
  const [revision, setRevision] = useState(0);
  const saveRequest = useRef<Promise<void> | undefined>(undefined);
  useRealtimeRefresh({
    enabled: Boolean(config?.currentUser),
    resources: [CLANKY_REALTIME_RESOURCES.theme],
    refresh: async (_event, signal) => {
      if (saveRequest.current) await Promise.allSettled([saveRequest.current]);
      if (!signal?.aborted) setRevision(current => current + 1);
    },
    deps: [config?.currentUser?.id],
  });
  // Replacing the adapter makes ThemeProvider reload without remounting the shell.
  return useMemo(() => config?.currentUser ? {
    async load() {
      const response = await appJson<{ theme: unknown }>("/api/preferences/theme");
      if (!isThemePreference(response.theme)) throw new Error("Theme preference response was invalid.");
      return response.theme;
    },
    save(preference: ThemePreference) {
      const request = appJson("/api/preferences/theme", { method: "PUT", body: JSON.stringify({ theme: preference }) }).then(() => undefined);
      // ThemeProvider awaits this same promise, committing before refresh resumes.
      saveRequest.current = request;
      return request;
    },
  } : undefined, [config?.currentUser?.id, revision]);
}

function useAccountAppearance(userId: string | undefined) {
  const source = useMemo(() => {
    const listeners = new Set<() => void>();
    const adapter: WebAppAppearanceAdapter = {
      async load(signal) {
        return AppearancePreferenceSchema.parse(await appJson("/api/preferences/appearance", { signal }));
      },
      async save(value, signal) {
        await appJson("/api/preferences/appearance", { method: "PUT", body: JSON.stringify(value), signal });
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    return { adapter, invalidate: () => { for (const listener of listeners) listener(); } };
  }, [userId]);
  useRealtimeRefresh({
    enabled: Boolean(userId),
    resources: [CLANKY_REALTIME_RESOURCES.appearance],
    refresh: source.invalidate,
    deps: [source],
  });
  return userId ? source.adapter : undefined;
}

function ClankyApplicationContent({ children }: { children: ReactNode }) {
  const { config, external, loading, error, refresh } = useWebAppConfig();
  const theme = useAccountTheme();
  const logLevel = config?.logLevel.level ?? external?.logLevel;
  useEffect(() => {
    if (logLevel) setLogLevel(logLevel);
  }, [logLevel]);

  let boundary: ReactNode;
  if (error && !config) {
    boundary = <main className="wapp-auth-screen"><Panel title="Unable to load app" description={error.message} actions={<>
      {getClientSession().enabled ? <Button onClick={invalidateClientSession}>Change server</Button> : null}
      <Button onClick={() => void refresh()}>Retry</Button>
    </>} /></main>;
  } else if (loading && !config || !config && !external?.ready) {
    boundary = <main key="loading" className="wapp-auth-screen"><p role="status">Loading...</p></main>;
  } else if (config) {
    const currentPage = pagePath(window.location.pathname);
    if (currentPage === pagePath(appPagePath("/setup"))) {
      boundary = <UserSetupScreen refresh={refresh} />;
    } else if (config.passkeyAuth.enabled && (config.passkeyAuth.bootstrapRequired
      || config.passkeyAuth.ownerPasskeySetupRequired
      || (!config.passkeyAuth.passkeyDisabled && config.passkeyAuth.passkeyRequired && !config.passkeyAuth.authenticated))) {
      boundary = <PasskeyAuthScreen status={config.passkeyAuth} apiKeysEnabled={config.apiKeys.enabled} refresh={refresh} />;
    } else if (config.deviceAuth.enabled && currentPage === pagePath(appPagePath("/device"))) {
      boundary = <DeviceVerificationScreen />;
    } else if (!getClientSession().enabled && currentPage === pagePath(appPagePath("/account"))) {
      boundary = <ServerAccountScreen config={config} refresh={refresh} />;
    } else if (!getClientSession().enabled && config.web?.mode === "auth") {
      boundary = <main className="wapp-auth-screen"><Panel title={config.appName} description="API-only server" /></main>;
    }
  }
  if (boundary !== undefined) {
    return <ThemeProvider adapter={theme}>{boundary}</ThemeProvider>;
  }
  const identity = config?.currentUser?.id ?? `${external?.scope ?? ""}:${external?.generation ?? 0}`;
  return <Fragment key={identity}>
    {children}
    {config?.currentUser ? <PerformanceStatsPanel version={config.version} /> : null}
  </Fragment>;
}

export function ClankyApplication({ children }: { children: ReactNode }) {
  return <WebAppConfigProvider><ClankyApplicationContent>{children}</ClankyApplicationContent></WebAppConfigProvider>;
}

export const ClankyRoot = forwardRef<WebAppRootController, WebAppRootProps>(function ClankyRoot(props, controllerRef) {
  const { config, external, refresh } = useWebAppConfig();
  const theme = useAccountTheme();
  const appearance = useAccountAppearance(config?.currentUser?.id);
  const pins = useSidebarPinProvider();
  const updateReady = useSyncExternalStore(subscribeFrontendAlignment, hasPendingFrontendAlignment);
  const uiVersion = getWebAppClientVersion();
  return <WebAppRoot
    {...props}
    ref={controllerRef}
    version={uiVersion ?? props.version ?? config?.version ?? ""}
    theme={theme}
    appearance={{ ...CLANKY_APPEARANCE, storageKey: "clanky.appearance", fileBrand: "Clanky", adapter: appearance }}
    sidebar={{
      ...props.sidebar,
      footer: updateReady ? { onReload: () => activatePendingFrontendAlignment() } : false,
      pinning: props.sidebar.pinning === false ? false : {
        ...props.sidebar.pinning,
        ...(pins ? { provider: pins } : {}),
      },
    }}
    settings={undefined}
    routes={{
      ...props.routes,
      settings: (route) => <SettingsView
        config={config}
        external={external}
        appName={props.appName}
        uiVersion={uiVersion ?? CLANKY_VERSION}
        refresh={refresh}
        customSections={props.settings?.sections ?? []}
        route={route}
        navigate={replaceWebAppRoute}
      />,
    }}
  />;
});
