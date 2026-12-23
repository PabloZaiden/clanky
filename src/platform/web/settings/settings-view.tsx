import { useState, useSyncExternalStore } from "react";
import type { WebAppConfigResponse } from "../../contracts";
import { getClientConnectionPickerUrl } from "../api-client";
import { getClientSession, subscribeClientSession } from "../client-session";
import {
  FormSection,
  SettingsFieldRow,
  SettingsView as WebAppSettingsView,
  type SettingsCategoryContent,
  type SettingsSearchEntry,
  type WebAppExternalSession,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import type { SettingsScope, SettingsSection } from "../root-types";
import { AccountSection } from "./account-section";
import { SecuritySection } from "./security-section";
import { SessionsSection } from "./sessions-section";
import { ShutdownSection } from "./shutdown-section";
import { UserManagement } from "./user-management";
import { RemoteClientSettings } from "../remote-client";
import { PrivacyPolicyLink } from "../privacy-policy-link";
import { PerformanceStatsSettings } from "../performance-stats-panel";
import {
  ChatIcon, CloudIcon, CodeIcon, DownloadIcon, GearIcon, GridIcon, ListIcon,
  MeshIcon, RefreshIcon, ServerIcon, SlidersIcon, TerminalIcon, WaveformIcon,
} from "../../../components/common/Icons";

export type { SettingsAction, SettingsRow, SettingsSection } from "../root-types";

const categoryIcons: Record<string, SettingsCategoryContent["icon"]> = {
  general: <SlidersIcon />,
  appearance: <GridIcon />,
  account: <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <circle cx="12" cy="7" r="4" /><path d="M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2" />
  </svg>,
  chats: <ChatIcon />,
  integrations: <CodeIcon />,
  collaboration: <MeshIcon />,
  workers: <ServerIcon />,
  controller: <TerminalIcon />,
  relays: <CloudIcon />,
  voice: <WaveformIcon />,
  downloads: <DownloadIcon />,
  content: <ListIcon />,
  maintenance: <RefreshIcon />,
  administration: <GearIcon />,
  about: <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <circle cx="12" cy="12" r="9" /><path d="M12 11v6m0-10v2" />
  </svg>,
};

function isScopeVisible(scope: SettingsScope | undefined, config: WebAppConfigResponse | undefined, external?: WebAppExternalSession): boolean {
  if (external) return !scope || scope === "user";
  if (!config) return false;
  if (!scope || scope === "user") return Boolean(config.currentUser);
  return scope === "admin" ? Boolean(config.currentUser?.isAdmin) : Boolean(config.currentUser?.isOwner);
}

export interface SettingsViewProps {
  config?: WebAppConfigResponse;
  external?: WebAppExternalSession;
  appName?: string;
  uiVersion: string;
  refresh: () => Promise<void>;
  customSections: SettingsSection[];
  route: WebAppRoute;
  navigate: (route: WebAppRoute) => void;
}

function AccountPanels({ config, refresh, category }: Pick<SettingsViewProps, "refresh"> & {
  config: WebAppConfigResponse;
  category: "account" | "administration";
}) {
  const [error, setError] = useState<string>();
  return <>
    {error ? <p className="wapp-error" role="alert">{error}</p> : null}
    <AccountSection config={config} refresh={refresh} setError={setError} category={category} />
    {category === "account" ? <FormSection title="Security">
      <SecuritySection config={config} refresh={refresh} setError={setError} />
      <SessionsSection config={config} setError={setError} />
    </FormSection> : <UserManagement config={config} />}
  </>;
}

function MaintenancePanel({ config }: { config: WebAppConfigResponse }) {
  const [error, setError] = useState<string>();
  return <>
    {error ? <p className="wapp-error" role="alert">{error}</p> : null}
    <ShutdownSection config={config} setError={setError} />
  </>;
}

export function SettingsView({ config, external, appName, uiVersion, refresh, customSections, route, navigate }: SettingsViewProps) {
  const clientSession = useSyncExternalStore(subscribeClientSession, getClientSession, getClientSession);
  const connectionPickerUrl = getClientConnectionPickerUrl();
  const visibleSections = customSections.filter((section) => isScopeVisible(section.scope, config, external)).map((section) => ({
    ...section,
    rows: section.rows?.filter((row) => isScopeVisible(row.scope, config, external)),
  }));
  const showAppearance = isScopeVisible("user", config, external);
  const categories = new Map<string, SettingsCategoryContent>();
  const add = (category: SettingsCategoryContent) => categories.set(category.id, {
    ...category, icon: category.icon ?? categoryIcons[category.id],
  });

  const generalSearchItems: SettingsSearchEntry[] = [
    ...(clientSession.enabled ? [{
      id: "connection-api-server",
      title: "API server",
      keywords: ["connection", "server", "endpoint", "sign out"],
      targetId: "clanky-connection-api-server",
      fallbackTargetId: "clanky-connection",
    }] : []),
    ...(connectionPickerUrl ? [{
      id: "connection-client",
      title: "Change connection",
      keywords: ["client", "connection", "endpoint"],
      targetId: "clanky-connection-client",
      fallbackTargetId: "clanky-connection",
    }] : []),
  ];
  add({
    id: "general",
    title: "General",
    content: <RemoteClientSettings />,
    ...(generalSearchItems.length > 0 ? { searchItems: generalSearchItems } : {}),
  });

  if (showAppearance) add({ id: "appearance", title: "Appearance" });

  if (config) {
    const accountSearchItems: SettingsSearchEntry[] = [
      ...(config.currentUser ? [{
        id: "account-summary",
        title: "Account",
        keywords: ["profile", "username", "role", "user"],
        targetId: "clanky-account-summary",
      }] : []),
      ...(config.passkeyAuth.passwordEnabled ? [{
        id: "security-password",
        title: "Password",
        keywords: ["security", "login", "credentials", "change password"],
        targetId: "clanky-security-password",
      }] : []),
      {
        id: "security-passkey",
        title: "Passkey",
        keywords: ["security", "webauthn", "biometric", "logout"],
        targetId: "clanky-security-passkey",
      },
      ...(config.apiKeys.enabled ? [{
        id: "security-api-keys",
        title: "API keys",
        keywords: ["security", "token", "bearer", "scripts", "cli"],
        targetId: "clanky-security-api-keys",
      }] : []),
      ...(config.deviceAuth.enabled ? [{
        id: "security-device-sessions",
        title: "Device sessions",
        keywords: ["security", "devices", "sessions", "revoke"],
        targetId: "clanky-security-device-sessions",
      }] : []),
    ];
    add({
      id: "account",
      title: "Account & access",
      content: <AccountPanels config={config} refresh={refresh} category="account" />,
      searchItems: accountSearchItems,
    });
  }

  for (const section of visibleSections) {
    if (section.category && !categories.has(section.category.id)) add(section.category);
  }

  if (config?.currentUser?.isAdmin) {
    const adminSearchItems: SettingsSearchEntry[] = [
      {
        id: "admin-log-level",
        title: "Log level",
        keywords: ["logging", "debug", "diagnostics", "verbose"],
        targetId: "clanky-admin-log-level",
        fallbackTargetId: "clanky-admin-logging",
      },
      {
        id: "admin-preserve-logs",
        title: "Preserve logs",
        keywords: ["logging", "server logs", "in-memory"],
        targetId: "clanky-admin-preserve-logs",
        fallbackTargetId: "clanky-admin-logging",
      },
      ...(config.userManagement.canManageUsers ? [{
        id: "admin-users",
        title: "Users",
        keywords: ["accounts", "roles", "create user", "invite", "reset"],
        targetId: "clanky-admin-users",
      }] : []),
    ];
    add({
      id: "administration",
      title: "Administration",
      content: <AccountPanels config={config} refresh={refresh} category="administration" />,
      searchItems: adminSearchItems,
    });
    add({
      id: "maintenance",
      title: "Maintenance",
      afterSections: <MaintenancePanel config={config} />,
      searchItems: [
        {
          id: "maintenance-stop-server",
          title: "Stop server",
          keywords: ["server operations", "shutdown", "kill", "restart"],
          targetId: "clanky-maintenance-stop-server",
          fallbackTargetId: "clanky-maintenance-server",
        },
      ],
    });
  }

  const showServerVersion = Boolean(config && !clientSession.demo);
  const aboutSearchItems: SettingsSearchEntry[] = [
    {
      id: "about-ui-version",
      title: "UI version",
      keywords: ["version", "build", "release"],
      targetId: "clanky-about-ui-version",
    },
    ...(showServerVersion ? [{
      id: "about-server-version",
      title: "Server version",
      keywords: ["version", "build", "release"],
      targetId: "clanky-about-server-version",
    }] : []),
    ...(config?.currentUser ? [{
      id: "about-performance-stats",
      title: "Performance Stats",
      keywords: ["capture performance", "timing", "diagnostics", "export"],
      targetId: "clanky-about-capture-performance",
      fallbackTargetId: "clanky-about-performance-stats",
    }] : []),
  ];
  add({
    id: "about",
    title: "About",
    searchItems: aboutSearchItems,
    afterSections: <>
      <FormSection title="Version" settingId="clanky-about-version">
        <SettingsFieldRow settingId="clanky-about-ui-version" title="UI version" content={uiVersion} />
        {showServerVersion && config ? <SettingsFieldRow settingId="clanky-about-server-version" title="Server version" content={config.version} /> : null}
      </FormSection>
      {config?.currentUser ? <PerformanceStatsSettings version={uiVersion} /> : null}
      <PrivacyPolicyLink />
    </>,
  });
  return <WebAppSettingsView appName={appName ?? config?.appName}
    categories={[...categories.values()]} showAppearance={showAppearance} customSections={visibleSections}
    route={route} navigate={navigate} />;
}
