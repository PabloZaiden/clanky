import { useState } from "react";
import { ConfirmDialog, useToast, type WebAppRoute } from "@pablozaiden/webapp/web";
import {
  getExecutionHostDefaultDirectory,
  getExecutionHostSourceId,
  type ExecutionHostDescriptor,
  type TerminalSession,
} from "@/shared";
import type { CreateTerminalSessionRequest } from "@/contracts";

export function ExecutionHostTerminalComposer({
  host,
  navigateWithinShell,
  onCreateTerminalSession,
}: {
  host: ExecutionHostDescriptor;
  navigateWithinShell: (route: WebAppRoute) => void;
  onCreateTerminalSession: (request: CreateTerminalSessionRequest) => Promise<TerminalSession>;
}) {
  const toast = useToast();
  const [submitting, setSubmitting] = useState(false);
  const closeRoute: WebAppRoute = {
    view: "execution-host",
    hostKind: host.ref.kind,
    hostId: getExecutionHostSourceId(host.ref),
  };
  const createTerminal = async (): Promise<void> => {
    if (submitting) {
      return;
    }

    setSubmitting(true);
    try {
      const session = await onCreateTerminalSession({
        executionHost: host.ref,
        name: `${host.name} terminal`,
        directory: getExecutionHostDefaultDirectory(host),
      });
      navigateWithinShell({ view: "terminal", terminalSessionId: session.config.id });
    } catch (error) {
      toast.error(String(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ConfirmDialog
      open
      title="New terminal session"
      message={host.name}
      confirmLabel="Create"
      loading={submitting}
      onCancel={() => navigateWithinShell(closeRoute)}
      onConfirm={createTerminal}
    />
  );
}
