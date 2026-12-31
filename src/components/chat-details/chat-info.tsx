import { useCallback, useRef, useState } from "react";
import { SelectField } from "@pablozaiden/webapp/web";
import { resolveChatAdapter, type Chat, type Workspace } from "@/shared";
import { useWorkspaceReadOnly } from "../../context/workspace-access-context";
import { useAvailableModels } from "../../hooks/useAvailableModels";
import { getChatStatusLabel, StateText, WorkspaceIdentity } from "../common";
import { RefreshIcon } from "../common/Icons";
import { formatEffortLabel } from "../effort-control";
import { getHarnessAdapterLabel } from "../harness-runtime-selector";
import { githubReferencesStore } from "../log-viewer/github-references-store";
import { getBaseModelDisplayName, getModelEffortOptions, makeModelKey } from "../ModelSelector";
import { TokenUsage } from "../token-usage";
import { ChatRepositorySection } from "./chat-repository-section";
import "./chat-sheet.css";

function ChatInfoValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-sm">
      <span className="shrink-0 text-[var(--wapp-muted)]">{label}</span>
      <span className="min-w-0 text-right font-medium text-[var(--wapp-text)] [overflow-wrap:anywhere]">{value}</span>
    </div>
  );
}

function ChatRepositoryInfo({
  chat,
  onRegisterRefresh,
}: {
  chat: Chat;
  onRegisterRefresh: (refresh: (() => Promise<void>) | null) => void;
}) {
  const group = chat.state.worktree?.group;
  const [selected, setSelected] = useState("");
  const repository = group?.repositories.find(({ name }) => name === selected) ?? group?.repositories[0];
  const base = group ? repository?.baseRef : chat.config.baseBranch || chat.state.worktree?.originalBranch;
  if (group && !repository) return <p className="text-sm text-[var(--wapp-muted)]">No Git repositories in this chat.</p>;
  return (
    <div className="space-y-2">
      {group && (
        <SelectField id="chat-info-repository" label="Repository" value={repository?.name}
          onChange={(event) => setSelected(event.currentTarget.value)}>
          {group.repositories.map(({ name }) => <option key={name} value={name}>{name}</option>)}
        </SelectField>
      )}
      {!group || chat.state.worktree?.worktreePath
        ? (
          <ChatRepositorySection
            key={repository?.name}
            chatId={chat.config.id}
            selectedRepository={repository?.name}
            onRegisterRefresh={onRegisterRefresh}
          />
        )
        : <p className="text-sm text-[var(--wapp-muted)]">Worktree unavailable</p>}
      {base && <ChatInfoValue label="Base branch" value={base} />}
    </div>
  );
}

export function ChatInfo({ chat, workspace, hostName }: {
  chat: Chat;
  workspace?: Workspace;
  hostName?: string;
}) {
  const readOnly = useWorkspaceReadOnly();
  const chatAdapter = resolveChatAdapter(chat, workspace) ?? undefined;
  const { models } = useAvailableModels({
    workspaceId: readOnly ? undefined : workspace?.id,
    adapter: chatAdapter,
  });
  const { providerID, modelID, variant } = chat.config.model;
  const matchedModel = models.find(
    (entry) => entry.providerID === providerID && entry.modelID === modelID,
  );
  const showEffort = Boolean(variant) || getModelEffortOptions(matchedModel?.variants).length >= 2;
  const repositoryRefreshRef = useRef<(() => Promise<void>) | null>(null);
  const [refreshingGitHub, setRefreshingGitHub] = useState(false);

  const registerRepositoryRefresh = useCallback((refresh: (() => Promise<void>) | null) => {
    repositoryRefreshRef.current = refresh;
  }, []);

  const handleRefreshGitHub = useCallback(async () => {
    if (refreshingGitHub) return;
    setRefreshingGitHub(true);
    try {
      await Promise.allSettled([
        repositoryRefreshRef.current?.() ?? Promise.resolve(),
        githubReferencesStore.refreshChat(chat.config.id),
      ]);
    } finally {
      setRefreshingGitHub(false);
    }
  }, [chat.config.id, refreshingGitHub]);

  return (
    <div className="px-1">
      <div className="flex min-w-0 items-center gap-2 text-[13px] text-[var(--wapp-muted)]">
        {workspace ? <WorkspaceIdentity workspace={workspace} showProviderIcon={false} /> : hostName}
        <StateText>{getChatStatusLabel(chat.state)}</StateText>
      </div>
      <h3 className="mb-2.5 mt-1 text-[17px] font-semibold [overflow-wrap:anywhere]">{chat.config.name}</h3>
      <div className="space-y-2">
        {chatAdapter && <ChatInfoValue label="Provider" value={getHarnessAdapterLabel(chatAdapter)} />}
        <ChatInfoValue label="Model" value={getBaseModelDisplayName(models, makeModelKey(providerID, modelID, variant))} />
        {showEffort && <ChatInfoValue label="Effort" value={formatEffortLabel(variant)} />}
      </div>
      {chat.config.agentProfile && (
        <>
          <h3 className="clanky-chat-heading">Agent</h3>
          <div className="space-y-2">
            <ChatInfoValue label="Configuration" value={chat.config.agentProfile.name} />
            {chat.config.agentProfile.sourcePath && (
              <ChatInfoValue label="Source" value={chat.config.agentProfile.sourcePath} />
            )}
            {chat.config.agentProfile.automationStep && (
              <ChatInfoValue label="Step" value={chat.config.agentProfile.automationStep} />
            )}
            {chat.config.agentProfile.skillNames && chat.config.agentProfile.skillNames.length > 0 && (
              <ChatInfoValue label="Skills" value={chat.config.agentProfile.skillNames.join(", ")} />
            )}
            {chat.config.agentProfile.customToolNames && chat.config.agentProfile.customToolNames.length > 0 && (
              <ChatInfoValue label="Custom tools" value={chat.config.agentProfile.customToolNames.join(", ")} />
            )}
          </div>
        </>
      )}
      <div className="clanky-chat-heading-row">
        <h3 className="clanky-chat-heading">Repository</h3>
        <button
          type="button"
          className="clanky-chat-refresh-button"
          disabled={refreshingGitHub}
          onClick={() => void handleRefreshGitHub()}
          aria-label="Refresh GitHub status"
          title="Refresh GitHub status"
        >
          <RefreshIcon size="h-3.5 w-3.5" className={refreshingGitHub ? "clanky-gh-ref-spin" : ""} />
          <span>{refreshingGitHub ? "Refreshing…" : "Refresh"}</span>
        </button>
      </div>
      <ChatRepositoryInfo chat={chat} onRegisterRefresh={registerRepositoryRefresh} />
      <h3 className="clanky-chat-heading">Usage</h3>
      {chat.state.usage
        ? <TokenUsage usage={chat.state.usage} />
        : <ChatInfoValue label="Tokens" value="Not reported" />}
    </div>
  );
}
