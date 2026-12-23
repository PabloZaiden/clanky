import { useEffect, useMemo, useState } from "react";
import {
  type ActionMenuItem,
  CodeValue,
  DataList,
  ErrorState,
  FormActions,
  Panel,
  SelectField,
  TextField,
  useHeaderActions,
  type WebAppRoute,
  useToast,
} from "@pablozaiden/webapp/web";
import type {
  Chat,
  ExecutionHostDescriptor,
  TerminalSession,
  Workspace,
} from "@/shared";
import {
  getExecutionHostAgentProvider,
  getExecutionHostDefaultDirectory,
  getExecutionHostSourceId,
  getChatWorkspaceId,
  isStandaloneChat,
  isWorkspaceChat,
  supportsExecutionHostCapability,
} from "@/shared";
import type { ExecutionHostWorkingDirectory } from "@/contracts";
import { getHarnessAdapterForProvider } from "@/shared/settings";
import { apiRequest } from "../../lib/api-client";
import { Button, ChatIcon, SlidersIcon, TerminalIcon, WorkspaceIdentity } from "../common";
import { useChatActivityState } from "../../hooks/chat-state-context";
import { isEffectivelyPrivate, shouldObscurePrivateItem } from "../../lib/private-items";
import { DestinationIcon, DestinationSection } from "./destination-section";
import {
  makeModelKey,
  ModelSelector,
  parseModelKey,
} from "../ModelSelector";
import type { UseProvisioningJobResult } from "../../hooks/useProvisioningJob";
import { useExecutionHostModelDiscovery } from "./use-execution-host-model-discovery";
import { ExecutionHostPrerequisitesSection } from "./execution-host-prerequisites-section";
import { useExecutionHostPrerequisites } from "./use-execution-host-prerequisites";
import { ClankyListRow } from "./clanky-list-row";
import { OverviewWorkItem } from "./overview-work-item";
import { buildExecutionHostWorkItems, type SidebarActiveWorkItem } from "./shell-types";
import { PreviewSessionsView } from "./preview-sessions-view";
import { SshKeyAccess } from "../SshKeyAccess";
import { ExecutionHostProviderAuthPanel } from "../provider-auth";
import { buildPreviewCliCommand } from "../../utils";

interface ExecutionHostViewProps {
  host: ExecutionHostDescriptor;
  executionHosts: ExecutionHostDescriptor[];
  workspaces: Workspace[];
  sessions: TerminalSession[];
  chats: Chat[];
  provisioning: UseProvisioningJobResult;
  onNavigate: (route: WebAppRoute) => void;
  onRefresh: () => Promise<void>;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  showPrivateItems?: boolean;
}

function hostApiPath(host: ExecutionHostDescriptor): string {
  const id = getExecutionHostSourceId(host.ref);
  return `/api/execution-hosts/${host.ref.kind}/${encodeURIComponent(id)}`;
}

export function ExecutionHostView({
  host,
  executionHosts,
  workspaces,
  sessions,
  chats,
  provisioning,
  onNavigate,
  onRefresh,
  getChatActions,
  showPrivateItems = false,
}: ExecutionHostViewProps) {
  const toast = useToast();
  const { chats: allChats } = useChatActivityState();
  const sessionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const chat of allChats) {
      if (!isStandaloneChat(chat) || !isWorkspaceChat(chat) || chat.config.liveVoiceGlobal) continue;
      if (chat.config.executionHostBinding && chat.config.executionHostBinding.targetKey !== host.targetKey) continue;
      const workspaceId = getChatWorkspaceId(chat);
      counts.set(workspaceId, (counts.get(workspaceId) ?? 0) + 1);
    }
    return counts;
  }, [allChats, host.targetKey]);
  const [openSwipeId, setOpenSwipeId] = useState<string | null>(null);
  useEffect(() => {
    setOpenSwipeId(null);
  }, [host.targetKey]);
  const { terminalItems, chatItems } = useMemo(
    () => buildExecutionHostWorkItems(host, chats, sessions),
    [chats, host, sessions],
  );

  function renderWorkItem(item: SidebarActiveWorkItem) {
    return (
      <OverviewWorkItem
        key={item.key}
        item={item}
        onNavigate={onNavigate}
        getChatActions={getChatActions}
        swipeOpen={openSwipeId === item.key}
        onSwipeOpenChange={(open) => setOpenSwipeId((current) => (open ? item.key : current === item.key ? null : current))}
        showPrivateItems={showPrivateItems}
      />
    );
  }
  const [directory, setDirectory] = useState(host.repositoriesBasePath ?? "");
  const [directoryConfigured, setDirectoryConfigured] = useState(
    host.repositoriesBasePath !== null,
  );
  const [directoryLoading, setDirectoryLoading] = useState(
    host.repositoriesBasePath === null,
  );
  const [discoveryDirectory, setDiscoveryDirectory] = useState(
    host.repositoriesBasePath ?? "",
  );
  const [preferredModel, setPreferredModel] = useState(
    host.preferredModel
      ? makeModelKey(
        host.preferredModel.providerID,
        host.preferredModel.modelID,
        host.preferredModel.variant,
      )
      : "",
  );
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hostUsable = host.acceptRemoteExecution;
  const supportsFileOperations = supportsExecutionHostCapability(
    host.capabilities,
    "fileOperations",
  );
  const discovery = useExecutionHostModelDiscovery(
    host,
    discoveryDirectory,
  );
  const prerequisites = useExecutionHostPrerequisites({
    executionHost: host.ref,
  });
  const apiPath = hostApiPath(host);
  const headerMenuActions = useMemo<ActionMenuItem[]>(() => [
    {
      id: "run-arise",
      label: "Run Arise",
      systemImage: "play",
      group: "maintenance",
      groupLabel: "Maintenance",
      disabled: !hostUsable
        || !host.capabilities.provisioning
        || !host.capabilities.environmentLifecycle
        || provisioning.starting,
      onAction: () => void runArise(),
    },
  ], [
    host.capabilities.environmentLifecycle,
    host.capabilities.provisioning,
    hostUsable,
    prerequisites,
    provisioning.starting,
  ]);
  useHeaderActions({
    overflow: headerMenuActions,
  });

  useEffect(() => {
    const controller = new AbortController();
    setDirectory(host.repositoriesBasePath ?? "");
    setDiscoveryDirectory(host.repositoriesBasePath ?? "");
    setDirectoryConfigured(host.repositoriesBasePath !== null);
    setDirectoryLoading(host.repositoriesBasePath === null);
    setError(null);
    if (!supportsFileOperations) {
      setDirectoryLoading(false);
      return () => controller.abort();
    }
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
          setDirectoryConfigured(resolved.configured);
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
    host.configurationRevision,
    host.repositoriesBasePath,
    supportsFileOperations,
  ]);

  useEffect(() => {
    const preferred = host.preferredModel;
    const model = discovery.models.find((entry) => entry.modelID === preferred?.modelID);
    setPreferredModel(preferred && preferred.providerID === discovery.provider
      ? makeModelKey(
        model?.providerID ?? preferred.providerID,
        preferred.modelID,
        preferred.variant,
      )
      : "");
  }, [
    apiPath,
    discovery.models,
    discovery.provider,
    host.configurationRevision,
    host.preferredModel?.modelID,
    host.preferredModel?.providerID,
    host.preferredModel?.variant,
  ]);

  async function runAction<T>(name: string, action: () => Promise<T>): Promise<T | null> {
    setPendingAction(name);
    setError(null);
    try {
      return await action();
    } catch (actionError) {
      setError(String(actionError));
      return null;
    } finally {
      setPendingAction(null);
    }
  }

  async function saveDefaults(repositoriesBasePath: string | null) {
    const parsedModel = parseModelKey(preferredModel);
    const updated = await runAction("defaults", () =>
      apiRequest<ExecutionHostDescriptor>(`${apiPath}/configuration`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoriesBasePath,
          preferredModel: parsedModel ? { ...parsedModel, providerID: discovery.provider } : null,
          expectedRevision: host.configurationRevision,
        }),
        action: "Save execution-host defaults",
        fallbackMessage: "Failed to save server defaults",
      }));
    if (!updated) {
      return;
    }
    setDirectoryConfigured(updated.repositoriesBasePath !== null);
    if (updated.repositoriesBasePath) {
      setDirectory(updated.repositoriesBasePath);
      setDiscoveryDirectory(updated.repositoriesBasePath);
    }
    await onRefresh();
    toast.success("Server defaults saved");
  }

  async function runArise() {
    const snapshot = await provisioning.startJob({
      name: host.name,
      executionHost: host.ref,
      repoUrl: "",
      basePath: getExecutionHostDefaultDirectory(host),
      devcontainerSubpath: null,
      environmentTemplate: null,
      provider: getExecutionHostAgentProvider(host),
      adapter: getHarnessAdapterForProvider(getExecutionHostAgentProvider(host)),
      mode: "arise",
      targetDirectory: null,
      workspaceId: null,
    });
    if (snapshot) {
      onNavigate({
        view: "provisioning-job",
        provisioningJobId: snapshot.job.config.id,
        returnView: "execution-host",
        returnKind: host.ref.kind,
        returnId: getExecutionHostSourceId(host.ref),
      });
    }
  }

  return (
    <div className="mx-auto max-w-[960px] space-y-5">
      {error ? <ErrorState description={error} /> : null}
      {workspaces.length > 0 ? (
        <DestinationSection title="Workspaces" icon={<DestinationIcon name="folder" />}>
          <DataList>
            {workspaces.map((workspace) => {
              const count = sessionCounts.get(workspace.id) ?? 0;
              const hidden = shouldObscurePrivateItem(isEffectivelyPrivate(workspace, [host]), showPrivateItems);
              return <ClankyListRow
                key={workspace.id}
                title={<WorkspaceIdentity workspace={workspace} iconSize="size-[23px]" className="!gap-3" showProviderIcon={false} />}
                meta={<span title={hidden ? undefined : workspace.directory}>
                  {count} session{count === 1 ? "" : "s"}
                  {!hidden && <span className="sr-only"> · {workspace.directory}</span>}
                </span>}
                badge={<DestinationIcon name="next" />}
                privateHidden={hidden}
                onClick={() => onNavigate({ view: "workspace", workspaceId: workspace.id })}
              />;
            })}
          </DataList>
        </DestinationSection>
      ) : null}

      {supportsExecutionHostCapability(host.capabilities, "tcpTunnel") ? (
        <PreviewSessionsView
          scope={{ kind: "server", executionHost: host.ref }}
          buildCommand={(port) => buildPreviewCliCommand({
            server: host,
            servers: executionHosts,
            port,
          })}
        />
      ) : null}

      {host.ref.kind === "local" || (host.ref.kind === "mesh" && !("scope" in host.ref)) ? (
        <DestinationSection title="Access" icon={<SlidersIcon />}>
          <SshKeyAccess path={`${apiPath}/ssh-key-access`} contextLabel="server" />
        </DestinationSection>
      ) : null}

      {terminalItems.length > 0 ? (
        <DestinationSection title="Terminals" icon={<TerminalIcon />}>
          <DataList>
            {terminalItems.map(renderWorkItem)}
          </DataList>
        </DestinationSection>
      ) : null}

      {chatItems.length > 0 ? (
        <DestinationSection title="Chats" icon={<ChatIcon />}>
          <DataList>
            {chatItems.map(renderWorkItem)}
          </DataList>
        </DestinationSection>
      ) : null}

      {supportsFileOperations || hostUsable || host.capabilities.provisioning ? (
      <details key={host.targetKey} className="group space-y-4">
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2.5 text-[17px] font-semibold [&::-webkit-details-marker]:hidden">
          <DestinationIcon name="next" className="group-open:rotate-90" />Server settings
        </summary>
      {host.ref.kind === "local" && supportsFileOperations ? <Panel variant="plain">
        <div className="space-y-4">
          <TextField
            id="execution-host-directory"
            label="Target directory"
            value={directory}
            onChange={(event) => {
              setDirectory(event.target.value);
              setDirectoryConfigured(true);
            }}
            onBlur={() => {
              if (directory.trim()) {
                setDiscoveryDirectory(directory.trim());
              }
            }}
            disabled={directoryLoading}
            className="font-mono"
          />
          {host.capabilities.commandExecution ? (
            <>
              <SelectField
                id="execution-host-provider"
                label="Preferred provider"
                value={discovery.provider}
                onChange={(event) => {
                  discovery.setProvider(event.target.value as typeof discovery.provider);
                  setPreferredModel("");
                }}
                disabled={discovery.providersLoading || discovery.providerOptions.length === 0}
              >
                {discovery.providerOptions.length === 0 ? (
                  <option value="">
                    {discovery.providersLoading ? "Loading providers..." : "No providers available"}
                  </option>
                ) : discovery.providerOptions.map((option) => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
              </SelectField>
              <div>
                <label
                  htmlFor="execution-host-model"
                  className="block text-sm font-medium text-gray-700 dark:text-gray-300"
                >
                  Preferred model
                </label>
                <ModelSelector
                  id="execution-host-model"
                  value={preferredModel}
                  onChange={setPreferredModel}
                  models={discovery.models}
                  loading={discovery.modelsLoading}
                  showDisconnected
                  additionalOptions={[{ value: "", label: "No node preference" }]}
                  className="wapp-input wapp-input-full mt-2"
                  emptyText="Choose an available provider and directory"
                />
              </div>
            </>
          ) : null}
          {discovery.error ? <ErrorState description={discovery.error} /> : null}
          <FormActions>
            {!directoryConfigured ? (
              <span className="text-sm text-gray-500 dark:text-gray-400">
                Using the server process directory
              </span>
            ) : (
              <Button
                type="button"
                variant="ghost"
                onClick={() => void saveDefaults(null)}
                disabled={pendingAction !== null}
              >
                Use process directory
              </Button>
            )}
            <Button
              type="button"
              onClick={() => void saveDefaults(directory.trim())}
              loading={pendingAction === "defaults"}
              disabled={
                !hostUsable
                || directoryLoading
                || !directory.trim()
                || discovery.providersLoading
                || discovery.modelsLoading
              }
            >
              Save defaults
            </Button>
          </FormActions>
        </div>
      </Panel> : supportsFileOperations ? (
        <Panel>
          <div className="grid gap-2 sm:grid-cols-[10rem_minmax(0,1fr)] sm:items-center">
            <span className="text-sm font-medium">Worker directory</span>
            <div className="min-w-0 overflow-x-auto sm:text-right">
              <CodeValue value={directoryLoading ? "Loading..." : directory} />
            </div>
          </div>
        </Panel>
      ) : null}

      {hostUsable ? (
        <ExecutionHostProviderAuthPanel
          host={host}
          onAuthenticated={() => discovery.refreshModels()}
        />
      ) : null}

      {host.capabilities.provisioning ? (
        <ExecutionHostPrerequisitesSection
          error={prerequisites.error}
          report={prerequisites.report}
          checking={prerequisites.checking}
          disabled={!hostUsable || !host.capabilities.provisioning}
          onCheck={prerequisites.check}
        />
      ) : null}
      </details>
      ) : null}
    </div>
  );
}
