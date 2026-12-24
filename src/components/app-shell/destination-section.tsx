import type { ReactNode } from "react";
import { Panel } from "@pablozaiden/webapp/web";

const paths = {
  stats: "M3 20H21M5 16V10M12 16V4M19 16V7",
  alert: "M12 3L22 20H2ZM12 9V13M12 17H12.1",
  history: "M4 6A10 10 0 1 1 2 13M4 2V7H9M12 7V12L16 15",
  folder: "M2 6Q2 4 4 4H9L12 7H20Q22 7 22 9V18Q22 20 20 20H4Q2 20 2 18Z",
  branch: "M6 2V16M6 16A3 3 0 1 1 5.9 16M18 8A3 3 0 1 1 18.1 8M18 8Q18 16 6 16",
  document: "M6 3H15L20 8V21H6ZM15 3V8H20M10 12H16M10 16H14",
  lock: "M5 10H19V21H5ZM8 10V6A4 4 0 1 1 16 6V10",
  check: "M4 12L9 17L20 6",
  open: "M5 19L19 5M6 5H19V18",
  plus: "M4 12H20M12 4V20",
  down: "M6 9L12 15L18 9",
  next: "M9 5L16 12L9 19",
  back: "M15 5L8 12L15 19",
};

export function DestinationIcon({ name, className = "" }: { name: keyof typeof paths; className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85"
      strokeLinecap="round" strokeLinejoin="round" className={`size-[18px] shrink-0 text-(--wapp-primary) ${className}`}>
      <path d={paths[name]} />
    </svg>
  );
}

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
