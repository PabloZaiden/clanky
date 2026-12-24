import type { ReactNode } from "react";
import { Panel } from "@pablozaiden/webapp/web";
import { ActionIcon as DestinationIcon } from "../common/Icons";

export { DestinationIcon };

export function DestinationSection({ title, icon, actions, children, ...props }: {
  title: ReactNode;
  icon: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Panel {...props} variant="plain" padding="none" className="min-w-0">
      <div className="mb-1 flex min-h-11 flex-wrap items-center justify-between gap-x-3">
        <h2 className="flex items-center gap-2.5 text-[17px] font-semibold tracking-[-.2px]">
          <span className="text-(--wapp-primary) [&_svg]:size-[19px]">{icon}</span>
          {title}
        </h2>
        {actions}
      </div>
      {children}
    </Panel>
  );
}

export function DestinationBack({ label, onBack }: { label: string; onBack: () => void }) {
  return (
    <button type="button" onClick={onBack}
      className="mb-4 flex min-h-11 max-w-full items-center gap-1.5 text-sm text-(--wapp-muted) hover:text-(--wapp-text)">
      <DestinationIcon name="back" />
      <span className="truncate">{label}</span>
    </button>
  );
}
