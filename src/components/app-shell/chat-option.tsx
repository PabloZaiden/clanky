import type { ComponentProps, ReactNode } from "react";
import { BranchSelector } from "../common/branch-selector";
import { DestinationIcon } from "./destination-section";

export function BranchOption({ label = "Base branch", ...props }: ComponentProps<typeof BranchSelector>) {
  return (
    <div className="relative flex min-h-[57px] items-center gap-3.5 rounded-lg px-2.5 py-2 focus-within:outline-2 focus-within:outline-(--wapp-primary)">
      <DestinationIcon name="branch" />
      <span className="shrink-0 font-medium" aria-hidden="true">{label}</span>
      <span className="ml-auto truncate" aria-hidden="true">
        {props.branchesLoading ? "Loading…" : props.selectedBranch || "No branches"}
      </span>
      <DestinationIcon name="down" />
      <div className="absolute inset-0 opacity-0 [&_label]:sr-only [&_select]:m-0 [&_select]:h-full [&_select]:cursor-pointer [&>div]:h-full">
        <BranchSelector label={label} {...props} />
      </div>
    </div>
  );
}

export function ChatSelectOption({
  id,
  icon,
  label,
  valueLabel,
  value,
  disabled,
  onChange,
  children,
}: {
  id: string;
  icon?: ReactNode;
  label: string;
  valueLabel: string;
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <div className="relative flex min-h-[57px] items-center gap-3.5 rounded-lg px-2.5 py-2 focus-within:outline-2 focus-within:outline-(--wapp-primary) has-[select:disabled]:opacity-60">
      {icon}
      <span className="shrink-0 text-base font-medium" aria-hidden="true">{label}</span>
      <span className="ml-auto min-w-0 truncate" aria-hidden="true">{valueLabel}</span>
      <DestinationIcon name="down" />
      <select
        id={id}
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        className="absolute inset-0 m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default"
      >
        {children}
      </select>
    </div>
  );
}

export function ChatOption({ icon, label, checked, disabled, onChange }: {
  icon?: ReactNode;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex min-h-[57px] cursor-pointer items-center gap-3.5 px-2.5 py-2 has-disabled:cursor-default has-disabled:opacity-60">
      {icon}
      <span className="flex-1 text-base font-medium">{label}</span>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="h-[23px] w-[37px] shrink-0 cursor-[inherit] appearance-none rounded-full bg-(--wapp-action-bg) p-[3px] before:block before:size-[17px] before:rounded-full before:bg-(--wapp-muted) checked:bg-(--wapp-primary) checked:before:translate-x-[14px] checked:before:bg-(--wapp-content-bg) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--wapp-primary) forced-colors:appearance-auto"
      />
    </label>
  );
}
