import type { WebAppConfigResponse } from "../contracts";
import { Panel } from "@pablozaiden/webapp/web";
import { AccountPanels } from "./settings/settings-view";

export function ServerAccountScreen({ config, refresh }: {
  config: WebAppConfigResponse;
  refresh: () => Promise<void>;
}) {
  return (
    <main className="wapp-auth-screen">
      <Panel title={`${config.appName} account`}>
        <AccountPanels config={config} refresh={refresh} category="account" />
      </Panel>
    </main>
  );
}
