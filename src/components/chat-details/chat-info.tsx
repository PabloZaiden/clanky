import { useState } from "react";
import { SelectField } from "@pablozaiden/webapp/web";
import type { Chat, Workspace } from "@/shared";
import { useWorkspaceReadOnly } from "../../context/workspace-access-context";
import { useAvailableModels } from "../../hooks/useAvailableModels";
import { getChatStatusLabel, StateText, WorkspaceIdentity } from "../common";
import { formatEffortLabel } from "../effort-control";
import { getBaseModelDisplayName, getModelEffortOptions, makeModelKey } from "../ModelSelector";
import { TokenUsage } from "../token-usage";
import { ChatRepositorySection } from "./chat-repository-section";
import "./chat-sheet.css";

function ChatInfoValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 py-3">
      <span className="shrink-0">{label}</span>
      <span className="text-right text-sm text-[var(--wapp-muted)] [overflow-wrap:anywhere]">{value}</span>
    </div>
  );
}

function ChatRepositoryInfo({ chat }: { chat: Chat }) {
  const group = chat.state.worktree?.group;
  const [selected, setSelected] = useState("");
  const repository = group?.repositories.find(({ name }) => name === selected) ?? group?.repositories[0];
  const base = group ? repository?.baseRef : chat.config.baseBranch || chat.state.worktree?.originalBranch;
  if (group && !repository) return <p>No Git repositories in this chat.</p>;
  return (
    <>
      {group && (
        <SelectField id="chat-info-repository" label="Repository" value={repository?.name}
          onChange={(event) => setSelected(event.currentTarget.value)}>
          {group.repositories.map(({ name }) => <option key={name} value={name}>{name}</option>)}
        </SelectField>
      )}
      {!group || chat.state.worktree?.worktreePath
        ? <ChatRepositorySection key={repository?.name} chatId={chat.config.id} selectedRepository={repository?.name} />
        : <p>Worktree unavailable</p>}
      {base && <ChatInfoValue label="Base branch" value={base} />}
    </>
  );
}

export function ChatInfo({ chat, workspace, hostName }: {
  chat: Chat;
  workspace?: Workspace;
  hostName?: string;
}) {
  const readOnly = useWorkspaceReadOnly();
  const { models } = useAvailableModels({ workspaceId: readOnly ? undefined : workspace?.id });
  const { providerID, modelID, variant } = chat.config.model;
  const matchedModel = models.find(
    (entry) => entry.providerID === providerID && entry.modelID === modelID,
  );
  const showEffort = Boolean(variant) || getModelEffortOptions(matchedModel?.variants).length >= 2;
  return (
    <div className="px-1">
      <div className="flex min-w-0 items-center gap-2 text-[13px] text-[var(--wapp-muted)]">
        {workspace ? <WorkspaceIdentity workspace={workspace} showProviderIcon={false} /> : hostName}
        <StateText>{getChatStatusLabel(chat.state)}</StateText>
      </div>
      <h3 className="clanky-chat-heading">{chat.config.name}</h3>
      <ChatInfoValue label="Model" value={getBaseModelDisplayName(models, makeModelKey(providerID, modelID, variant))} />
      {showEffort && <ChatInfoValue label="Effort" value={formatEffortLabel(variant)} />}
      <h3 className="clanky-chat-heading">Repository</h3>
      <ChatRepositoryInfo chat={chat} />
      <h3 className="clanky-chat-heading">Usage</h3>
      {chat.state.usage
        ? <TokenUsage usage={chat.state.usage} />
        : <ChatInfoValue label="Tokens" value="Not reported" />}
    </div>
  );
}
