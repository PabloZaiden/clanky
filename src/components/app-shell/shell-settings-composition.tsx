import type { WebAppRootProps } from "@/platform/web/root-types";
import type { WebAppRoute } from "@pablozaiden/webapp/web";
import {
  getWorkspaceAgents,
  VOICE_TRANSLATION_LANGUAGES,
  VOICE_TRANSLATION_LANGUAGE_NAMES,
  type HarnessAdapter,
  type Workspace,
} from "@/shared";
import { getHarnessAdapterLabel } from "../harness-runtime-selector";
import { getWorkspaceDisplayName } from "../../lib/workspace-label";
import { DEFAULT_QUICK_CHAT_SETTINGS } from "@/shared/preferences";
import {
  WorkerUpdateAction,
  QuickChatModelRowContent,
  WorkersSettingsSection,
  ControllerSettingsContent,
  RelaySettingsContent,
  SchedulerTimezoneRowContent,
  GithubUsernameRowContent,
  SettingsCheckbox,
  SettingsError,
  SettingsSelect,
  VoiceSettingsRowContent,
  PromptTemplatesSettingsContent,
  AgentInstructionsSettingsContent,
} from "../app-settings";
import type {
  PrivateItemsPreference,
  UseFileExplorerFullTreePreferenceResult,
  UseGithubUsernameResult,
  UseMarkdownPreferenceResult,
  UseTranslationSettingsResult,
  UseMeshResult,
  UseQuickChatSettingsResult,
  UseSchedulerTimezoneResult,
  UseVoiceSettingsResult,
} from "../../hooks";
import type { UseWorkerUpdateJobsResult } from "../../hooks/useWorkerUpdateJobs";
import { WorkspaceCollaborationContent } from "../app-settings/workspace-collaboration-content";
import { ControlCredentialsContent } from "../app-settings/control-credentials-content";
import { ControlOAuthGrantsContent } from "../app-settings/control-oauth-grants-content";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";
import { ControlApprovalPolicyContent } from "../app-settings/control-approval-policy-content";
import { PendingControlRequests } from "../control/control-requests";
import { NotificationSettingsContent } from "../app-settings/notification-settings-content";
import { HomeRoutingGuidanceRowContent } from "../app-settings/home-routing-guidance-row-content";
import type { NotificationSettings } from "../../hooks/useNotificationSettings";
import { SshKeySourcesContent } from "../app-settings/ssh-key-sources-content";

export interface ShellSettingsCompositionOptions {
  onNavigate: (route: WebAppRoute) => void;
  quickChatSettings: UseQuickChatSettingsResult;
  schedulerTimezone: UseSchedulerTimezoneResult;
  githubUsername: UseGithubUsernameResult;
  markdownPreference: UseMarkdownPreferenceResult;
  translationSettings: UseTranslationSettingsResult;
  fullTreePreference: UseFileExplorerFullTreePreferenceResult;
  privateItemsPreference: PrivateItemsPreference;
  workspaces: Workspace[];
  workspacesLoading: boolean;
  mesh: UseMeshResult;
  workerUpdates: UseWorkerUpdateJobsResult;
  voiceSettings: UseVoiceSettingsResult;
  notificationSettings: NotificationSettings;
}

export type ShellSettingsSections =
  NonNullable<NonNullable<WebAppRootProps["settings"]>["sections"]>;

export function buildShellSettingsSections({
  onNavigate,
  quickChatSettings,
  schedulerTimezone,
  githubUsername,
  markdownPreference,
  translationSettings,
  fullTreePreference,
  privateItemsPreference,
  workspaces,
  workspacesLoading,
  mesh,
  workerUpdates,
  voiceSettings,
  notificationSettings,
}: ShellSettingsCompositionOptions): ShellSettingsSections {
  const selectedQuickChatWorkspace = workspaces.find(
    (workspace) => workspace.id === quickChatSettings.settings.workspaceId,
  ) ?? null;
  const quickChatWorkspaceAgents = selectedQuickChatWorkspace
    ? getWorkspaceAgents(selectedQuickChatWorkspace.serverSettings)
    : [];
  const savedQuickChatAdapterDisabled = Boolean(
    selectedQuickChatWorkspace
    && quickChatSettings.settings.adapter
    && !quickChatWorkspaceAgents.some((agent) => agent.adapter === quickChatSettings.settings.adapter),
  );
  const effectiveQuickChatAdapter: HarnessAdapter | "" = selectedQuickChatWorkspace
    ? (
        quickChatSettings.settings.adapter && !savedQuickChatAdapterDisabled
          ? quickChatSettings.settings.adapter
          : selectedQuickChatWorkspace.serverSettings.agent.adapter
      )
    : "";
  const saveableQuickChatAdapter: HarnessAdapter | null = selectedQuickChatWorkspace
    ? (effectiveQuickChatAdapter || null)
    : null;
  const saveableQuickChatModel = savedQuickChatAdapterDisabled
    ? null
    : quickChatSettings.settings.model;
  const translationBusy = !translationSettings.data
    || translationSettings.loading
    || translationSettings.saveStatus === "saving";
  const translationError = translationSettings.saveError ?? translationSettings.error;
  const translationFeedback = translationError
    ? <SettingsError>{String(translationError)}</SettingsError>
    : translationSettings.saveStatus
      ? <span role="status">{translationSettings.saveStatus === "saving" ? "Saving..." : "Saved"}</span>
      : null;
  const sections: ShellSettingsSections = [
    {
      id: "translation",
      title: "Translation",
      category: { id: "chats", title: "Chats" },
      scope: "user",
      keywords: ["translate", "languages", "bilingual"],
      rows: [
        {
          id: "translation-enabled",
          title: "Enable translations",
          labelFor: "translation-enabled",
          contentPlacement: "inline",
          content: <SettingsCheckbox
            id="translation-enabled"
            ariaLabel="Enable translations"
            checked={translationSettings.data?.enabled ?? false}
            disabled={translationBusy}
            onChange={(event) => {
              if (translationSettings.data) void translationSettings.update({
                ...translationSettings.data,
                enabled: event.currentTarget.checked,
              });
            }}
          />,
          feedback: translationFeedback,
        },
        ...[0, 1].map((index) => ({
          id: `translation-language-${index}`,
          title: `Language ${index + 1}`,
          labelFor: `translation-language-${index}`,
          content: <SettingsSelect
            id={`translation-language-${index}`}
            aria-label={`Translation language ${index + 1}`}
            value={translationSettings.data?.languages[index] ?? ""}
            disabled={translationBusy}
            onChange={(event) => {
              if (!translationSettings.data) return;
              const value = event.currentTarget.value;
              const selected = VOICE_TRANSLATION_LANGUAGES.find((language) => language === value);
              const languages = [translationSettings.data.languages[0], translationSettings.data.languages[1]];
              languages[index] = selected;
              void translationSettings.update({
                ...translationSettings.data,
                languages: languages.filter((language) => language !== undefined),
              });
            }}
          >
            <option value="">None</option>
            {VOICE_TRANSLATION_LANGUAGES.map((language) => <option key={language} value={language}
              disabled={translationSettings.data?.languages.some((selected, selectedIndex) =>
                selectedIndex !== index && selected === language)}>
              {VOICE_TRANSLATION_LANGUAGE_NAMES[language]}
            </option>)}
          </SettingsSelect>,
        })),
      ],
    },
    {
      id: "agent-instructions",
      title: "Agent instructions",
      category: { id: "integrations", title: "Agents & integrations" },
      scope: "user" as const,
      keywords: ["instructions", "agent", "prompt", "guidance", "custom"],
      searchItems: [
        {
          id: "user-agent-instructions",
          title: "User instructions",
          keywords: ["instructions", "agent", "prompt", "guidance", "custom"],
          targetId: "user-agent-instructions",
        },
      ],
      // Multiline user instructions use an explicit Save/Cancel draft with unsaved-changes protection.
      render: () => <AgentInstructionsSettingsContent />,
    },
    {
      id: "agent-notifications",
      title: "Notifications",
      category: { id: "integrations", title: "Agents & integrations" },
      scope: "user" as const,
      keywords: ["webhook", "listen", "alerts", "events"],
      searchItems: [
        {
          id: "notification-enabled",
          title: "Receive automatic notifications",
          keywords: ["alerts", "automatic", "events"],
          targetId: "notification-enabled",
        },
        {
          id: "notification-webhook-url",
          title: "Webhook URL",
          keywords: ["listen", "endpoint", "http"],
          targetId: "notification-webhook-url-row",
        },
        {
          id: "notification-payload",
          title: "Payload",
          keywords: ["listen", "custom json", "template"],
          targetId: "notification-payload-row",
        },
      ],
      // The credential form and autosave rows share one private settings query and delivery feedback.
      render: () => <NotificationSettingsContent settings={notificationSettings} />,
    },
    {
      id: "control-approvals",
      title: "Approvals",
      category: { id: "integrations", title: "Agents & integrations" },
      scope: "user" as const,
      keywords: ["confirm", "permissions", "control requests", "pending"],
      rows: [{
        id: "require-control-approval",
        title: "Require approval for agent and voice operations",
        labelFor: "require-control-approval",
        keywords: ["confirm", "approval", "permissions", "voice"],
        content: <ControlApprovalPolicyContent />,
        contentPlacement: "inline",
      }],
      // Pending requests need a collection with private reveal and individual decision links.
      render: () => <PendingControlRequests onNavigate={onNavigate} showPrivateItems={privateItemsPreference.showPrivateItems} />,
    },
    {
      id: "control-oauth-grants",
      title: "Authorized integrations",
      category: { id: "integrations", title: "Agents & integrations" },
      scope: "user" as const,
      keywords: ["oauth", "apps", "grants", "revoke"],
      // Grant summaries need a collection with individual guarded revocation.
      render: () => <ControlOAuthGrantsContent />,
    },
    {
      id: "control-credentials",
      title: "Control service credentials",
      category: { id: "integrations", title: "Agents & integrations" },
      scope: "user" as const,
      keywords: ["tokens", "api", "cli", "mcp", "grants"],
      // Creation spans a grant form, a private one-time token and per-credential revocation.
      render: () => <ControlCredentialsContent />,
    },
    {
      id: "ssh-key-sources",
      title: "SSH key sources",
      category: { id: "integrations", title: "Agents & integrations" },
      scope: "user" as const,
      keywords: ["ssh", "keys", "git", "hosts"],
      // Registering sources combines host discovery with individual key selection.
      render: () => <SshKeySourcesContent />,
    },
    {
      id: "collaboration",
      title: "Collaboration",
      category: { id: "collaboration", title: "Collaboration" },
      scope: "user" as const,
      keywords: ["sharing", "pairing", "peers", "grants", "tokens"],
      // Pairing spans workspace selection, one-use tokens and per-workspace grant retirement.
      render: () => <WorkspaceCollaborationContent workspaces={workspaces} />,
    },
    {
      id: "quick-chat",
      title: "Quick Chat",
      category: { id: "chats", title: "Chats" },
      scope: "user" as const,
      keywords: ["default workspace", "default model", "worktree", "home", "routing", "guidance"],
      rows: [
        {
          id: "quick-chat-workspace",
          title: "Workspace",
          labelFor: "quick-chat-workspace",
          content: (
            <div className="space-y-2">
              <SettingsSelect
                id="quick-chat-workspace"
                aria-label="Quick Chat workspace"
                value={quickChatSettings.settings.workspaceId}
                onChange={(event) => void quickChatSettings.updateSettings({
                  workspaceId: event.currentTarget.value,
                  adapter: null,
                  model: null,
                  useWorktree: workspaces.find(
                    (workspace) => workspace.id === event.currentTarget.value,
                  )?.workspaceType === "git"
                    && workspaces.find(
                      (workspace) => workspace.id === event.currentTarget.value,
                    )?.allowWorktrees !== false
                    ? quickChatSettings.settings.useWorktree
                    : false,
                  homeRoutingGuidance: quickChatSettings.settings.homeRoutingGuidance,
                })}
                disabled={quickChatSettings.loading || quickChatSettings.saving || workspacesLoading}
              >
                <option value="">
                  {workspacesLoading ? "Loading workspaces..." : "No quick chat workspace"}
                </option>
                {workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {getWorkspaceDisplayName(workspace)}
                  </option>
                ))}
              </SettingsSelect>
              {quickChatSettings.error ? <SettingsError>{quickChatSettings.error}</SettingsError> : null}
            </div>
          ),
        },
        ...(quickChatWorkspaceAgents.length > 1 ? [{
          id: "quick-chat-provider",
          title: "Provider",
          labelFor: "quick-chat-provider",
          content: (
            <SettingsSelect
              id="quick-chat-provider"
              aria-label="Quick Chat provider"
              value={effectiveQuickChatAdapter}
              onChange={(event) => void quickChatSettings.updateSettings({
                workspaceId: quickChatSettings.settings.workspaceId,
                adapter: (event.currentTarget.value as HarnessAdapter) || null,
                model: null,
                useWorktree: quickChatSettings.settings.useWorktree,
                homeRoutingGuidance: quickChatSettings.settings.homeRoutingGuidance,
              })}
              disabled={quickChatSettings.loading || quickChatSettings.saving || !selectedQuickChatWorkspace}
            >
              {quickChatWorkspaceAgents.map((agent) => (
                <option key={agent.adapter} value={agent.adapter}>
                  {getHarnessAdapterLabel(agent.adapter)}
                </option>
              ))}
            </SettingsSelect>
          ),
        }] : []),
        {
          id: "quick-chat-model",
          title: "Model",
          labelFor: "quick-chat-model",
          content: (
            <QuickChatModelRowContent
              workspace={selectedQuickChatWorkspace}
              settings={quickChatSettings.settings}
              loading={quickChatSettings.loading}
              saving={quickChatSettings.saving}
              onUpdate={quickChatSettings.updateSettings}
            />
          ),
        },
        ...(selectedQuickChatWorkspace?.workspaceType === "git" ? [{
          id: "quick-chat-worktree",
          title: "Use worktrees for quick chats",
          labelFor: "quick-chat-worktree",
          content: (
            <SettingsCheckbox
              id="quick-chat-worktree"
              ariaLabel="Use worktrees for quick chats"
              checked={
                selectedQuickChatWorkspace.allowWorktrees !== false
                  && quickChatSettings.settings.useWorktree
              }
              onChange={(event) => void quickChatSettings.updateSettings({
                workspaceId: quickChatSettings.settings.workspaceId,
                adapter: saveableQuickChatAdapter,
                model: saveableQuickChatModel,
                useWorktree: event.currentTarget.checked,
                homeRoutingGuidance: quickChatSettings.settings.homeRoutingGuidance,
              })}
              disabled={
                quickChatSettings.loading
                || quickChatSettings.saving
                || selectedQuickChatWorkspace.allowWorktrees === false
              }
            />
          ),
          contentPlacement: "inline" as const,
        }] : []),
        {
          id: "quick-chat-home-routing-guidance",
          title: "Home routing guidance",
          labelFor: "home-routing-guidance",
          keywords: ["home", "routing", "dispatch", "guidance", "instructions"],
          contentPlacement: "below" as const,
          content: (
            <HomeRoutingGuidanceRowContent
              settings={quickChatSettings.settings}
              disabled={quickChatSettings.loading}
              saving={quickChatSettings.saving}
              onUpdate={(next) => quickChatSettings.updateSettings({
                ...next,
                adapter: saveableQuickChatAdapter,
                model: saveableQuickChatModel,
              })}
            />
          ),
        },
        {
          id: "quick-chat-clear",
          title: "Reset Quick Chat",
          actions: [{
            id: "clear-quick-chat",
            label: "Clear",
            variant: "ghost" as const,
            disabled: quickChatSettings.loading
              || quickChatSettings.saving
              || (!quickChatSettings.settings.workspaceId
                && !quickChatSettings.settings.model
                && !quickChatSettings.settings.useWorktree
                && !(quickChatSettings.settings.homeRoutingGuidance ?? "").trim()),
            onAction: async () => { await quickChatSettings.updateSettings(DEFAULT_QUICK_CHAT_SETTINGS); },
          }],
        },
      ],
    },
    {
      id: "mesh",
      title: "Workers",
      category: { id: "workers", title: "Workers" },
      scope: "owner" as const,
      keywords: ["mesh", "nodes", "enrollment", "remote", "hosts"],
      // Worker lifecycle and enrollment need a list plus focused domain dialogs.
      render: () => <WorkersSettingsSection mesh={mesh} />,
    },
    {
      id: "controller",
      title: "Controller",
      category: { id: "controller", title: "Controller" },
      scope: "owner" as const,
      keywords: ["mesh", "identity", "host"],
      // Identity has a shared guarded draft and runtime protocol metadata.
      render: () => <ControllerSettingsContent mesh={mesh} />,
    },
    {
      id: "relays",
      title: "Relays",
      category: { id: "relays", title: "Relays" },
      scope: "owner" as const,
      keywords: ["mesh", "tunnel", "pairing", "bootstrap"],
      // Pairing needs generated bootstrap configuration and runtime health.
      render: () => <RelaySettingsContent />,
    },
    {
      id: "voice",
      title: "Voice",
      category: { id: "voice", title: "Voice" },
      scope: "user" as const,
      keywords: ["speech", "audio", "microphone", "tts", "stt", "openai"],
      searchItems: [
        {
          id: "voice-provider",
          title: "Provider",
          keywords: ["base url", "api key", "endpoint", "openai"],
          targetId: "voice-provider",
        },
        {
          id: "voice-models",
          title: "Models",
          keywords: ["transcription", "text", "live", "whisper"],
          targetId: "voice-models",
        },
        {
          id: "voice-live-connection",
          title: "Live Voice connection",
          keywords: ["realtime", "live url", "live api key"],
          targetId: "voice-live-connection",
        },
        {
          id: "voice-live-settings",
          title: "Live Voice",
          keywords: ["voice", "personal instructions", "prompt"],
          targetId: "voice-live-settings",
        },
        {
          id: "voice-languages",
          title: "Languages",
          keywords: ["english", "spanish", "hints"],
          targetId: "voice-languages",
        },
        {
          id: "voice-local-speech",
          title: "Local speech",
          keywords: ["kokoro", "canora", "offline", "tts"],
          targetId: "voice-local-speech",
        },
      ],
      // One shared draft and submit spans provider, models and credentials.
      render: () => <VoiceSettingsRowContent voiceSettings={voiceSettings} />,
    },
    {
      id: "automations",
      title: "Automations",
      category: { id: "integrations", title: "Agents & integrations" },
      scope: "user" as const,
      keywords: ["schedule", "cron", "timezone"],
      rows: [{
        id: "scheduler-timezone",
        title: "Timezone",
        labelFor: "scheduler-timezone",
        keywords: ["schedule", "clock", "cron"],
        content: (
          <SchedulerTimezoneRowContent
            timezone={schedulerTimezone.timezone}
            loading={schedulerTimezone.loading}
            saving={schedulerTimezone.saving}
            error={schedulerTimezone.error}
            onUpdate={schedulerTimezone.updateTimezone}
          />
        ),
      }],
    },
    {
      id: "github",
      title: "GitHub",
      category: { id: "integrations", title: "Agents & integrations" },
      scope: "user" as const,
      keywords: ["git", "pull requests", "pr", "username"],
      rows: [{
        id: "github-username",
        title: "Username",
        labelFor: "github-username",
        keywords: ["github", "handle", "author"],
        content: (
          <GithubUsernameRowContent
            githubUsername={githubUsername.githubUsername}
            loading={githubUsername.loading}
            saving={githubUsername.saving}
            error={githubUsername.error}
            onUpdate={githubUsername.updateGithubUsername}
          />
        ),
      }],
    },
    {
      id: "prompt-templates",
      title: "Templates",
      category: { id: "content", title: "Content" },
      scope: "user" as const,
      keywords: ["prompt templates", "prompts", "snippets"],
      // The row model cannot represent a collection with per-item editing and ordering.
      render: () => <PromptTemplatesSettingsContent />,
    },
    {
      id: "private-items",
      title: "Private items",
      scope: "user" as const,
      keywords: ["privacy", "hidden"],
      rows: [{
        id: "show-private-items",
        title: "Show private items",
        labelFor: "show-private-items",
        keywords: ["privacy", "hidden", "visibility"],
        content: (
          <SettingsCheckbox
            id="show-private-items"
            ariaLabel="Show private items"
            checked={privateItemsPreference.showPrivateItems}
            onChange={(event) => privateItemsPreference.setShowPrivateItems(event.currentTarget.checked)}
          />
        ),
        contentPlacement: "inline",
      }],
    },
    {
      id: "content",
      title: "Content",
      scope: "user" as const,
      keywords: ["markdown", "files", "explorer"],
      rows: [
        {
          id: "markdown-rendering",
          title: "Render markdown",
          keywords: ["formatting", "messages"],
          preference: markdownPreference,
        },
        {
          id: "file-explorer-full-tree",
          title: "Load full file tree",
          keywords: ["files", "explorer", "directory", "tree"],
          preference: fullTreePreference,
        },
      ].map(({ id, title, keywords, preference }) => ({
        id,
        title,
        labelFor: id,
        keywords,
        content: (
          <SettingsCheckbox
            id={id}
            ariaLabel={title}
            checked={preference.enabled}
            disabled={preference.loading || preference.saving}
            error={preference.error}
            onChange={(event) => void preference.setEnabled(event.currentTarget.checked)}
          />
        ),
        contentPlacement: "inline" as const,
      })),
    },
    {
      id: "clanky-danger-zone",
      title: "Maintenance",
      category: { id: "maintenance", title: "Maintenance" },
      scope: "owner" as const,
      searchItems: [
        {
          id: "worker-updates",
          title: "Worker updates",
          keywords: ["update", "upgrade", "workers", "mesh"],
          targetId: "clanky-danger-zone",
        },
      ],
      // Domain actions own async confirmation/results, using shared field rows.
      render: () => <WorkerUpdateAction workerUpdates={workerUpdates} />,
    },
  ];
  const capabilities = getClankyClientCapabilities();
  const controllerSections = new Set(["mesh", "controller", "relays", "automations", "github", "agent-instructions", "agent-notifications", "control-approvals", "control-oauth-grants", "control-credentials", "clanky-danger-zone"]);
  return sections.filter((section) => section.id === "voice" || section.id === "translation"
    ? capabilities.voice
    : capabilities.controllerAdministration || !controllerSections.has(section.id));
}
