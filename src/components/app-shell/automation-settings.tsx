import { useEffect, useState } from "react";
import { Button, CheckboxField, Modal, ErrorState, LoadingState } from "@pablozaiden/webapp/web";
import type { Workspace } from "@/shared";
import { refreshWorkspaceAutomations, useAutomationSettings } from "../../hooks/useAutomations";
import { RefreshIcon } from "../common";
import { useWorkspaceRepositories } from "../common/repository-base-fields";

export function AutomationSettings({ workspace }: { workspace: Workspace }) {
  const admin = !workspace.access || workspace.access === "admin";
  const { settings, error, reload, setEnabled, refresh } = useAutomationSettings(workspace.id, admin);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const repositories = useWorkspaceRepositories(workspace, confirm);
  useEffect(() => {
    if (workspace.access === "read") return;
    const controller = new AbortController();
    void refreshWorkspaceAutomations(workspace.id, controller.signal)
      .then(() => { if (!controller.signal.aborted) void reload(); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [workspace.id, workspace.access, reload]);
  async function change(operation: () => Promise<unknown>) {
    setFailure(undefined);
    setBusy(true);
    try {
      await operation();
      setConfirm(false);
    } catch (reason) {
      setFailure(String(reason));
    } finally {
      setBusy(false);
    }
  }
  if (admin && !settings) return error ? <ErrorState description={error.message} /> : <LoadingState title="Loading schedule settings" />;
  const repositoryNames = workspace.workspaceType === "multi-git"
    ? repositories.data?.map(({ name }) => name).join(", ") : workspace.name;
  const refreshNote = settings
    ? settings.enabled
      ? "Refreshes automatically every 30 minutes. Use Refresh to check now."
      : "Automatic background refresh is off while schedules are disabled. Use Refresh to check now."
    : "Use Refresh to check for new or updated automations.";
  return (
    <div className="space-y-2 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {admin && settings && <CheckboxField label="Enable workspace schedules" checked={settings.enabled} disabled={busy}
          onChange={(event) => {
            if (event.currentTarget.checked) {
              setFailure(undefined);
              setConfirm(true);
            } else void change(() => setEnabled(false));
          }} />}
        {workspace.access !== "read" && <Button icon={<RefreshIcon />} disabled={busy || settings?.refreshing}
          onClick={() => void change(refresh)}>{settings?.refreshing ? "Refreshing…" : "Refresh"}</Button>}
      </div>
      {workspace.access !== "read" && <p className="text-sm text-(--wapp-muted)">{refreshNote}</p>}
      {error && <ErrorState description={error.message} />}
      {!confirm && failure && <ErrorState description={failure} />}
      {settings?.issues.map((issue, index) => <p role="status" className="text-sm text-(--wapp-danger)" key={index}>{issue}</p>)}
      <Modal isOpen={confirm && admin} title="Enable workspace schedules?"
        onClose={() => { if (!busy) setConfirm(false); }}
        footer={<>
          <Button disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!repositoryNames || Boolean(repositories.error)}
            onClick={() => void change(() => setEnabled(true))}>Enable schedules</Button>
        </>}>
        <p>{workspace.workspaceType === "directory"
          ? `Valid automations in ${workspace.name}, including future file changes, can run automatically.`
          : "Valid automations, including future changes on default branches, can run automatically in these repositories:"}</p>
        {workspace.workspaceType !== "directory" && <p className="[overflow-wrap:anywhere]">{repositoryNames
          || repositories.error?.message || (repositories.loading ? "Loading repositories…" : "No repositories found")}</p>}
        {failure && <ErrorState description={failure} />}
      </Modal>
    </div>
  );
}
