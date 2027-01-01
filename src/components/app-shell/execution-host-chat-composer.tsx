import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ErrorState,
  TextField,
  useHeaderActions,
  type ActionMenuItem,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import type {
  Chat,
  ExecutionHostDescriptor,
  Workspace,
} from "@/shared";
import { getExecutionHostSourceId } from "@/shared";
import { ChatOption } from "./chat-option";
import { DestinationIcon } from "./destination-section";
import type { CreateExecutionHostChatRequest } from "@/contracts";
import { resolveExecutionHostWorkingDirectoryApi } from "../../hooks/executionHostActions";
import { findProviderGroupModel, ModelSelector, parseScopedModelKey } from "../ModelSelector";
import { useExecutionHostModelDiscovery } from "./use-execution-host-model-discovery";
import { ProviderAuthBanner } from "../provider-auth";
import type { UseChatsResult } from "../../hooks/useChats";
import { ImportCliSessionModal } from "./import-cli-session-modal";

export function ExecutionHostChatComposer({
  host,
  chats,
  workspaces,
  executionHosts,
  executionHostsLoading,
  onCreateChat,
  importCliSession,
  navigateWithinShell,
}: {
  host: ExecutionHostDescriptor;
  chats: readonly Chat[];
  workspaces: readonly Workspace[];
  executionHosts: readonly ExecutionHostDescriptor[];
  executionHostsLoading: boolean;
  onCreateChat: UseChatsResult["createExecutionHostChat"];
  importCliSession: UseChatsResult["importCliSession"];
  navigateWithinShell: (route: WebAppRoute) => void;
}) {
  const [name, setName] = useState("");
  const [startWithPlan, setStartWithPlan] = useState(false);
  const [agentConfigPath, setAgentConfigPath] = useState("");
  const [directory, setDirectory] = useState(host.repositoriesBasePath ?? "");
  const directoryRequest = useRef<AbortController | null>(null);
  const [directoryLoading, setDirectoryLoading] = useState(
    host.repositoriesBasePath === null,
  );
  const [discoveryDirectory, setDiscoveryDirectory] = useState(
    host.repositoriesBasePath ?? "",
  );
  const [submitting, setSubmitting] = useState(false);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const discovery = useExecutionHostModelDiscovery(host, discoveryDirectory, chats);
  const { apiPath, selectedScopedModelKey: selectedModel, resetModel } = discovery;

  useEffect(() => {
    const controller = new AbortController();
    directoryRequest.current = controller;
    setDirectory(host.repositoriesBasePath ?? "");
    setDiscoveryDirectory(host.repositoriesBasePath ?? "");
    setDirectoryLoading(host.repositoriesBasePath === null);
    resetModel();
    setError(null);
    void (async () => {
      try {
        const resolved = await resolveExecutionHostWorkingDirectoryApi(apiPath, controller.signal);
        if (!controller.signal.aborted) {
          setDirectory(resolved.directory);
          setDiscoveryDirectory(resolved.directory);
        }
      } catch (directoryError) {
        if (!controller.signal.aborted) {
          setError(String(directoryError));
        }
      } finally {
        if (!controller.signal.aborted) {
          directoryRequest.current = null;
          setDirectoryLoading(false);
        }
      }
    })();
    return () => controller.abort();
  }, [
    apiPath,
    host.repositoriesBasePath,
    resetModel,
  ]);

  const handleSubmit = useCallback(async () => {
    const selection = parseScopedModelKey(selectedModel);
    const match = findProviderGroupModel(discovery.providerGroups, selection);
    if (!selection || !match?.model.connected) {
      setError("Choose a directory and model before creating the chat.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const trimmedAgentPath = agentConfigPath.trim();
      const request: CreateExecutionHostChatRequest = {
        name: name.trim() || `${host.name} chat`,
        adapter: selection.adapter,
        directory: directory.trim(),
        ...(startWithPlan ? { startWithPlan: true } : {}),
        ...(trimmedAgentPath ? { agentConfig: { path: trimmedAgentPath } } : {}),
        model: selection.model,
      };
      const chat = await onCreateChat(host.ref, request);
      navigateWithinShell({ view: "chat", chatId: chat.config.id });
    } catch (submitError) {
      setError(String(submitError));
    } finally {
      setSubmitting(false);
    }
  }, [
    agentConfigPath,
    directory,
    discovery.providerGroups,
    host.name,
    host.ref,
    name,
    navigateWithinShell,
    onCreateChat,
    selectedModel,
    startWithPlan,
  ]);

  const canSubmit = !submitting
    && !directoryLoading
    && !discovery.providersLoading
    && !discovery.modelsLoading
    && (discovery.allSettled || discovery.hasManualSelection)
    && Boolean(directory.trim())
    && Boolean(selectedModel);
  const formId = useId();
  const headerActions = useMemo(() => [{
    id: "cancel-create-host-chat",
    label: "Cancel",
    systemImage: "xmark",
    onAction: () => navigateWithinShell({
      view: "execution-host", hostKind: host.ref.kind, hostId: getExecutionHostSourceId(host.ref),
    }),
    disabled: submitting,
  }, {
    id: "create-host-chat",
    label: "Create",
    icon: <DestinationIcon name="plus" />,
    systemImage: "plus.bubble",
    form: formId,
    disabled: !canSubmit,
    loading: submitting,
  }], [canSubmit, formId, host.ref, navigateWithinShell, submitting]);
  const headerOverflowActions = useMemo<ActionMenuItem[]>(() => [{
    id: "import-cli-session",
    label: "Import CLI Session",
    systemImage: "square.and.arrow.down",
    onAction: () => setImportModalOpen(true),
    disabled: submitting,
  }], [submitting]);
  useHeaderActions({ primary: headerActions, overflow: headerOverflowActions });

  return (
    <>
      <form
        id={formId}
        onSubmit={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          if (canSubmit) void handleSubmit();
        }}
        className="mx-auto max-w-[690px] space-y-6 pt-2 sm:pt-5"
      >
        {error || discovery.error ? (
          <ErrorState description={error ?? discovery.error ?? ""} />
        ) : null}
        <TextField
          id="execution-host-chat-name"
          label="Name"
          fieldWidth="full"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={`${host.name} chat`}
        />
        <TextField
          id="execution-host-chat-directory"
          label="Directory"
          fieldWidth="full"
          value={directory}
          onChange={(event) => {
            directoryRequest.current?.abort();
            setDirectory(event.target.value);
          }}
          onBlur={() => {
            if (directory.trim()) {
              setDiscoveryDirectory(directory.trim());
            }
          }}
          disabled={directoryLoading}
          className="font-mono"
        />
        {!discovery.providersLoading && discovery.providerOptions.length > 0 ? (
          <ProviderAuthBanner
            host={host.ref}
            hostName={host.name}
            providerIDs={discovery.providerOptions.map((option) => option.id)}
            onAuthenticated={(providerID) => discovery.retryProvider(providerID)}
          />
        ) : null}
        <div>
          <label
            htmlFor="execution-host-chat-model"
            className="block text-sm font-medium text-gray-700 dark:text-gray-300"
          >
            Model
          </label>
          <ModelSelector
            id="execution-host-chat-model"
            value={selectedModel}
            onChange={discovery.selectModel}
            providerGroups={discovery.providerGroups}
            loading={discovery.modelsLoading}
            disabled={submitting || discovery.providersLoading || discovery.providerOptions.length === 0}
            showDisconnected
            error={discovery.error}
            onRetry={discovery.refreshModels}
            className="wapp-input wapp-input-full mt-2"
            emptyText="Choose an available directory"
          />
        </div>
        <ChatOption label="Start with a plan" icon={<DestinationIcon name="document" />}
          checked={startWithPlan} onChange={setStartWithPlan} />
        <details className="group">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2.5 text-[17px] font-semibold [&::-webkit-details-marker]:hidden">
            <DestinationIcon name="next" className="group-open:rotate-90" />Advanced
          </summary>
          <div className="space-y-4 rounded-xl bg-(--wapp-surface) p-3 sm:px-5 sm:py-4">
            <TextField
              id="execution-host-agent-config-path"
              label="Agent config path"
              fieldWidth="full"
              value={agentConfigPath}
              onChange={(event) => setAgentConfigPath(event.target.value)}
              placeholder=".clanky/agents/my-agent/agent.json"
              className="font-mono"
            />
          </div>
        </details>
      </form>
      <ImportCliSessionModal
        isOpen={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        executionHosts={executionHosts}
        executionHostsLoading={executionHostsLoading}
        workspaces={workspaces}
        initialExecutionHost={host}
        chats={chats}
        onImportCliSession={importCliSession}
        onImported={(chat) => {
          navigateWithinShell({ view: "chat", chatId: chat.config.id });
        }}
      />
    </>
  );
}
