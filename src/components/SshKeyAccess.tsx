import { useState } from "react";
import { LoadingState, SettingsFieldRow } from "@pablozaiden/webapp/web";
import { DestinationIcon } from "./app-shell/destination-section";
import { useSshKeyAccess } from "../hooks/useSshKeyAccess";
import { SettingsCheckbox, SettingsError } from "./app-settings/settings-row-controls";

export function SshKeyAccess({ path, contextLabel, disabled = false }: { path: string; contextLabel: string; disabled?: boolean }) {
  const query = useSshKeyAccess(path);
  const [error, setError] = useState<string | null>(null);
  if (!query.data && query.loading) return <LoadingState title="Loading SSH-key access" />;
  return <div className="space-y-3">
    <div className="flex min-h-[57px] flex-wrap items-center gap-x-3 px-2.5">
      {contextLabel === "server" ? <DestinationIcon name="lock" /> : null}
      <span className="mr-auto font-medium">Shared SSH keys</span>
      {query.data?.keys.length === 0 ? <span className="text-sm text-(--wapp-muted)">No registered keys</span> : null}
    </div>
    {query.error || error ? <SettingsError>{error ?? String(query.error)}</SettingsError> : null}
    {query.data?.keys.map((key) => {
      const keyName = key.alias.trim() || key.comment.trim() || "Unnamed SSH key";
      const source = query.data?.sources.find((candidate) => candidate.id === key.sourceId);
      return <SettingsFieldRow
        key={key.id}
        title={keyName}
        description={source ? source.name.trim() || "Unnamed SSH-agent source" : "Unavailable source"}
        content={<SettingsCheckbox
          ariaLabel={`Allow ${keyName} in this ${contextLabel}`}
          checked={query.data?.grants.some((grant) => grant.keyId === key.id && grant.enabled) ?? false}
          disabled={disabled || query.saving}
          onChange={(event) => {
            setError(null);
            void query.setGrant(key.id, event.target.checked).catch((failure) => setError(failure instanceof Error ? failure.message : "Failed to update SSH-key access."));
          }}
        />}
      />;
    })}
  </div>;
}
