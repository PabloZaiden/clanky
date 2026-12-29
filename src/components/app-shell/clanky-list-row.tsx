import type { ComponentProps, ReactNode } from "react";
import { DataListRow } from "@pablozaiden/webapp/web";
import { usePrivateItemReveal } from "../../hooks/usePrivateItemReveal";
import { useSmoothListCommit } from "./smooth-list";

export function ClankyListRow({
  title,
  description,
  descriptionClassName = "truncate",
  meta,
  metaPlacement = "side",
  badge,
  actions,
  onClick,
  privateHidden = false,
}: {
  title: ReactNode;
  description?: ReactNode;
  descriptionClassName?: string;
  meta?: ReactNode;
  metaPlacement?: ComponentProps<typeof DataListRow>["metaPlacement"];
  badge?: ReactNode;
  actions?: ReactNode;
  onClick?: () => void;
  privateHidden?: boolean;
}) {
  useSmoothListCommit();
  const reveal = usePrivateItemReveal(privateHidden);
  const row = (
    <DataListRow
      title={title}
      description={description}
      descriptionClassName={descriptionClassName}
      meta={meta}
      metaPlacement={metaPlacement}
      badge={badge}
      actions={reveal.canActivate ? actions : undefined}
      onClick={reveal.canActivate ? onClick : undefined}
      className={reveal.className}
    />
  );

  if (!privateHidden) {
    return row;
  }

  return (
    <div
      className="clanky-private-item-event-surface"
      onPointerEnter={reveal.onPointerEnter}
      onPointerLeave={reveal.onPointerLeave}
    >
      {row}
    </div>
  );
}
