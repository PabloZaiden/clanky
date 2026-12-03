import { useId, useState, type FormEvent } from "react";
import type { Workspace, TerminalSession } from "@/shared";
import type { CreateTerminalSessionRequest } from "@/contracts";
import { WorkspaceSelector } from "../WorkspaceSelector";
import { Panel, useHeaderActions, useToast, type WebAppRoute } from "@pablozaiden/webapp/web";

export function TerminalSessionComposer({
  workspaces,
  initialWorkspaceId,
  onNavigate,
  onCreateTerminalSession,
}: {
  workspaces: Workspace[];
  initialWorkspaceId?: string;
  onNavigate: (route: WebAppRoute) => void;
  onCreateTerminalSession: (request: CreateTerminalSessionRequest) => Promise<TerminalSession>;
}) {
  const toast = useToast();
  const formId = useId();
  const nameId = useId();
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | undefined>(initialWorkspaceId ?? workspaces[0]?.id);
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const selectedWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId);

  useHeaderActions({
    primary: [{
      id: "create-terminal",
      label: "Create",
      systemImage: "terminal",
      form: formId,
      loading: submitting,
      disabled: !selectedWorkspace,
    }],
  });

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedWorkspace || submitting) {
      return;
    }

    setSubmitting(true);
    try {
      const sessionName = name.trim() || `${selectedWorkspace.name} terminal`;
      const session = await onCreateTerminalSession({
        workspaceId: selectedWorkspace.id,
        name: sessionName,
      });
      onNavigate({ view: "terminal", terminalSessionId: session.config.id });
    } catch (error) {
      toast.error(String(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Panel title="New terminal session">
      <form id={formId} onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <WorkspaceSelector
          workspaces={workspaces}
          selectedWorkspaceId={selectedWorkspaceId}
          onSelect={(id) => setSelectedWorkspaceId(id ?? undefined)}
        />

        <div>
          <label htmlFor={nameId} className="block text-sm font-medium mb-1">Name (optional)</label>
          <input
            id={nameId}
            type="text"
            className="w-full rounded border px-3 py-2 text-sm bg-inherit"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={selectedWorkspace ? `${selectedWorkspace.name} terminal` : "Terminal session"}
          />
        </div>
      </form>
    </Panel>
  );
}
