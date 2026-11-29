import { useState } from "react";
import type { WebAppConfigResponse } from "../../contracts";
import { getClientSession } from "../client-session";
import { FormSection, SettingsFieldRow, SettingsView as WebAppSettingsView, type SettingsCategoryContent, type WebAppExternalSession, type WebAppRoute } from "@pablozaiden/webapp/web";
import type { SettingsScope, SettingsSection } from "../root-types";
import { AccountSection } from "./account-section";
import { SecuritySection } from "./security-section";
import { SessionsSection } from "./sessions-section";
import { ShutdownSection } from "./shutdown-section";
import { UserManagement } from "./user-management";
import { RemoteClientSettings } from "../remote-client";
import { PrivacyPolicyLink } from "../privacy-policy-link";
import { PerformanceStatsSettings } from "../performance-stats-panel";

export type { SettingsAction, SettingsRow, SettingsSection } from "../root-types";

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
  const visibleSections = customSections.filter((section) => isScopeVisible(section.scope, config, external)).map((section) => ({
    ...section,
    rows: section.rows?.filter((row) => isScopeVisible(row.scope, config, external)),
  }));
  const showAppearance = isScopeVisible("user", config, external);
  const categories = new Map<string, SettingsCategoryContent>();
  const add = (category: SettingsCategoryContent) => categories.set(category.id, category);
  add({ id: "general", title: "General", content: <RemoteClientSettings /> });
  if (showAppearance) add({ id: "appearance", title: "Appearance" });
  if (config) add({ id: "account", title: "Account & access", content: <AccountPanels config={config} refresh={refresh} category="account" /> });
  for (const section of visibleSections) {
    if (section.category && !categories.has(section.category.id)) add(section.category);
  }
  if (config?.currentUser?.isAdmin) {
    add({ id: "administration", title: "Administration", content: <AccountPanels config={config} refresh={refresh} category="administration" /> });
    add({ id: "maintenance", title: "Maintenance", afterSections: <MaintenancePanel config={config} /> });
  }
  add({ id: "about", title: "About", afterSections: <>
    <FormSection title="Version">
      <SettingsFieldRow title="UI version" content={uiVersion} />
      {config && !getClientSession().demo ? <SettingsFieldRow title="Server version" content={config.version} /> : null}
    </FormSection>
    {config?.currentUser ? <PerformanceStatsSettings version={uiVersion} /> : null}
    <PrivacyPolicyLink />
  </> });
  return <WebAppSettingsView appName={appName ?? config?.appName}
    categories={[...categories.values()]} showAppearance={showAppearance} customSections={visibleSections}
    route={route} navigate={navigate} />;
}
