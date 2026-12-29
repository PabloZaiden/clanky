import type { Automation, Workspace } from "@/shared";
import { isManualSource, type AutomationSource } from "@/shared/automation-workflow";
import { Button, ErrorState, LoadingState, type WebAppRoute } from "@pablozaiden/webapp/web";
import { EditIcon, formatStatusLabel, getAutomationStatusBadgeVariant, PlayIcon, StateText, StatusBadge } from "./common";
import { AutomationIcon } from "./common/Icons";
import { ClankyListRow } from "./app-shell/clanky-list-row";
import { DestinationSection } from "./app-shell/destination-section";
import { automationChatRoute } from "./app-shell/shell-sidebar-automation";
import { SmoothDataList } from "./app-shell/smooth-list";

export function formatDate(value?: string, timeZone?: string) {
  if (!value) return "Not scheduled";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone }).format(new Date(value));
}

export function AutomationStatusPill({ status, label = formatStatusLabel(status) }: { status: string; label?: string }) {
  return <StatusBadge variant={getAutomationStatusBadgeVariant(status)} size="md"><StateText>{label}</StateText></StatusBadge>;
}

export function scheduleText({ config, state }: Automation) {
  if (isManualSource(config.source)) return "Manual";
  if (config.retired) return "Removed";
  if (!config.schedule) return "Manual";
  const { interval: { value, unit }, timezone } = config.schedule;
  const cadence = value === 1 ? `Every ${unit.slice(0, -1)}` : `Every ${value} ${unit}`;
  const next = !config.enabled ? `${config.schedule.startAtLocal.split("T")[1]} ${timezone} · ${config.paused ? "Paused" : "Schedules off"}`
    : state.nextRunAt ? `Next: ${formatDate(state.nextRunAt, timezone)} ${timezone}` : "Not scheduled";
  return `${cadence} · ${next}`;
}

export function sourceLabel(source: AutomationSource) {
  const origin = source.kind === "chat" ? `Chat: ${source.chatName || "Worktree"}` : source.kind === "folder" ? "Workspace files"
    : source.ref?.replace(/^refs\/(?:heads|remotes)\//, "") ?? "Default branch";
  return [source.repository, origin].filter(Boolean).join(" · ");
}

export function AutomationRow({ automation, workspace, privateHidden, onNavigate, actions = false }: {
  automation: Automation;
  workspace: Workspace;
  privateHidden: boolean;
  onNavigate: (route: WebAppRoute) => void;
  actions?: boolean;
}) {
  const { config, state } = automation;
  const issue = config.issue ?? state.lastError?.message;
  return (
    <ClankyListRow
      title={config.name}
      description={[config.source.repository, scheduleText(automation)].filter(Boolean).join(" · ")}
      descriptionClassName="[overflow-wrap:anywhere]"
      meta={issue ? <span className="text-(--wapp-danger) [overflow-wrap:anywhere]">{issue}</span>
        : state.lastRunAt ? `Last run: ${formatDate(state.lastRunAt)}` : undefined}
      metaPlacement="below"
      badge={state.status === "running" || state.status === "error" || config.enabled
        ? <AutomationStatusPill status={state.status} /> : undefined}
      privateHidden={privateHidden}
      onClick={() => onNavigate({ view: "automation", automationId: config.id })}
      actions={actions && workspace.access !== "read" && <div className="flex flex-col sm:flex-row">
        <Button size="sm" icon={<PlayIcon />} title="Run" aria-label={`Run ${config.name}`}
          disabled={Boolean(config.issue || config.retired)}
          onClick={() => onNavigate({ view: "automation", automationId: config.id, action: "run" })} />
        <Button size="sm" icon={<EditIcon />} title="Edit in chat" aria-label={`Edit ${config.name} in chat`}
          onClick={() => onNavigate(automationChatRoute(automation))} />
      </div>}
    />
  );
}

export function ConfiguredAutomationsSection({ workspace, automations, loading, error, onNavigate, isAutomationPrivateHidden }: {
  workspace: Workspace;
  automations: Automation[];
  loading: boolean;
  error: string | null;
  onNavigate: (route: WebAppRoute) => void;
  isAutomationPrivateHidden: (automation: Automation) => boolean;
}) {
  return (
    <DestinationSection data-testid="configured-automations-section" title="Automations" icon={<AutomationIcon />}
      actions={<Button size="sm" onClick={() => onNavigate({ view: "automations", workspaceId: workspace.id })}>View all</Button>}>
      {error && <ErrorState title="Unable to load automations" description={error} />}
      {loading && <LoadingState title="Loading automations" />}
      <SmoothDataList>
        {automations.map((automation) => (
          <AutomationRow key={automation.config.id} workspace={workspace} automation={automation}
            privateHidden={isAutomationPrivateHidden(automation)} onNavigate={onNavigate} />
        ))}
      </SmoothDataList>
    </DestinationSection>
  );
}
