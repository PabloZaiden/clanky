import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ErrorState,
  SelectField,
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
import { getHarnessAdapterForProvider, isAgentProvider } from "@/shared/settings";
import type {
  CreateExecutionHostChatRequest,
  ExecutionHostWorkingDirectory,
} from "@/contracts";
import { apiRequest } from "../../lib/api-client";
import { ModelSelector, parseModelKey } from "../ModelSelector";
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
  const [directory, setDirectory] = useState(host.repositoriesBasePath ?? "");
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
  const { apiPath, selectedModelKey: selectedModel, resetModel } = discovery;

  useEffect(() => {
    const controller = new AbortController();
    setDirectory(host.repositoriesBasePath ?? "");
    setDiscoveryDirectory(host.repositoriesBasePath ?? "");
    setDirectoryLoading(host.repositoriesBasePath === null);
    resetModel();
    setError(null);
    void (async () => {
      try {
        const resolved = await apiRequest<ExecutionHostWorkingDirectory>(
          `${apiPath}/working-directory`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
            signal: controller.signal,
            action: "Resolve execution-host working directory",
            fallbackMessage: "Failed to resolve the server working directory",
          },
        );
        if (!controller.signal.aborted) {
          setDirectory(resolved.directory);
          setDiscoveryDirectory(resolved.directory);
        }
      } catch (directoryError) {
        if (directoryError instanceof DOMException && directoryError.name === "AbortError") {
          return;
        }
        setError(String(directoryError));
      } finally {
        if (!controller.signal.aborted) {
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
    const model = parseModelKey(selectedModel);
    if (
      !directory.trim()
      || !model
      || !discovery.models.some((entry) => entry.connected
        && entry.providerID === model.providerID && entry.modelID === model.modelID)
    ) {
      setError("Choose a directory and model before creating the chat.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const request: CreateExecutionHostChatRequest = {
        name: name.trim() || `${host.name} chat`,
        adapter: getHarnessAdapterForProvider(discovery.provider),
        directory: directory.trim(),
        ...(startWithPlan ? { startWithPlan: true } : {}),
        model,
      };
      const chat = await onCreateChat(host.ref, request);
      navigateWithinShell({ view: "chat", chatId: chat.config.id });
    } catch (submitError) {
      setError(String(submitError));
    } finally {
      setSubmitting(false);
    }
  }, [
    directory,
    discovery.models,
    discovery.provider,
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
    && Boolean(directory.trim())
    && Boolean(selectedModel);
  const headerActions = useMemo(() => [{
    id: "create-host-chat",
    label: "Create",
    systemImage: "plus.bubble",
    onAction: () => void handleSubmit(),
    disabled: !canSubmit,
    loading: submitting,
  }], [canSubmit, handleSubmit, submitting]);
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
      <div className="space-y-5">
        {error || discovery.error ? (
          <ErrorState description={error ?? discovery.error ?? ""} />
        ) : null}
        <label className="flex items-center gap-3 text-sm font-medium text-gray-700 dark:text-gray-300">
          <input
            type="checkbox"
            checked={startWithPlan}
            onChange={(event) => setStartWithPlan(event.target.checked)}
            className="h-4 w-4 rounded border-gray-300 text-gray-700 focus:ring-gray-500 dark:border-gray-600 dark:bg-neutral-700"
          />
          Start with a plan
        </label>
        <TextField
          id="execution-host-chat-name"
          label="Name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={`${host.name} chat`}
        />
        <TextField
          id="execution-host-chat-directory"
          label="Directory"
          value={directory}
          onChange={(event) => setDirectory(event.target.value)}
          onBlur={() => {
            if (directory.trim()) {
              setDiscoveryDirectory(directory.trim());
            }
          }}
          disabled={directoryLoading}
          className="font-mono"
        />
        <SelectField
          id="execution-host-chat-provider"
          label="Provider"
          value={discovery.provider}
          onChange={(event) => {
            const provider = event.target.value;
            if (isAgentProvider(provider)) {
              discovery.setProvider(provider);
            }
          }}
          disabled={
            discovery.providersLoading || discovery.providerOptions.length === 0
          }
        >
          {discovery.providerOptions.length === 0 ? (
            <option value="">
              {discovery.providersLoading
                ? "Loading providers..."
                : "No providers available"}
            </option>
          ) : discovery.providerOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </SelectField>
        {!discovery.providersLoading && discovery.providerOptions.length > 0 ? (
          <ProviderAuthBanner
            host={host.ref}
            hostName={host.name}
            providerID={discovery.provider}
            onAuthenticated={() => discovery.refreshModels()}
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
            models={discovery.models}
            loading={discovery.modelsLoading}
            showDisconnected
            className="mt-1 block w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-gray-900 shadow-sm focus:border-gray-500 focus:outline-none focus:ring-1 focus:ring-gray-300 dark:border-gray-600 dark:bg-neutral-700 dark:text-gray-100 dark:focus:ring-gray-600"
            emptyText="Choose an available provider and directory"
          />
        </div>
      </div>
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
