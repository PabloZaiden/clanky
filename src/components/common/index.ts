/**
 * Central export for all common components.
 */

export { Button } from "@pablozaiden/webapp/web";
export { BackBar } from "./BackBar";
export { StateText } from "./StateText";
export {
  Badge,
  StatusBadge,
  formatStatusLabel,
  type BadgeProps,
  type BadgeVariant,
} from "@pablozaiden/webapp/web";
export {
  getAutomationStatusBadgeVariant,
  getChatStatusBadgeVariant,
  getChatStatusLabel,
  getTerminalSessionStatusBadgeVariant,
  getTerminalSessionStatusLabel,
  getProvisioningStatusBadgeVariant,
  getProvisioningStatusLabel,
  getWorkerUpdateStatusBadgeVariant,
  getWorkerUpdateStatusLabel,
  getWorkerUpdateStepStatusBadgeVariant,
  getWorkerUpdateStepStatusLabel,
} from "./status-variants";
export {
  ActivityIcon,
  BellIcon,
  ChatIcon,
  ClipboardPasteIcon,
  CloseIcon,
  CodeIcon,
  CloudIcon,
  CopyPathIcon,
  DownloadIcon,
  EditIcon,
  FolderTreeIcon,
  GearIcon,
  GridIcon,
  ListIcon,
  MeshIcon,
  MicrophoneIcon,
  WaveformIcon,
  PaperclipIcon,
  PauseIcon,
  PlayIcon,
  PreviewIcon,
  RefreshIcon,
  SaveIcon,
  ServerIcon,
  SidebarIcon,
  SlidersIcon,
  StopCircleIcon,
  SwitchCameraIcon,
  TerminalIcon,
  TrashIcon,
  UploadIcon,
  VideoCameraIcon,
  WrapTextIcon,
  type IconProps,
} from "./Icons";
export { ProviderIcon, getProviderIconKind, type ProviderIconKind } from "./ProviderIcon";
export { WorkspaceIconMark, WorkspaceIdentity } from "./WorkspaceIdentity";
export { CollapsibleSection, type CollapsibleSectionProps } from "./CollapsibleSection";
export { PASSWORD_INPUT_PROPS } from "./passwordInputProps";
