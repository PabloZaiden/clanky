import type { InputHTMLAttributes, ReactNode } from "react";
import { CheckboxField } from "@pablozaiden/webapp/web";

export { Input as SettingsInput, Select as SettingsSelect } from "@pablozaiden/webapp/web";

export function SettingsCheckbox({
  ariaLabel,
  error,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & {
  ariaLabel: string;
  error?: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <CheckboxField {...props} label="" aria-label={ariaLabel} />
      {error ? <SettingsError>{error}</SettingsError> : null}
    </div>
  );
}

export function SettingsError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-xs text-red-600 dark:text-red-400">
      {children}
    </p>
  );
}
