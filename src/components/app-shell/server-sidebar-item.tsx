import type { SidebarNode } from "@pablozaiden/webapp/web";
import { MeshIcon, ServerIcon, StateText } from "../common";

export type ServerTransportKind = "local" | "mesh";

export function getServerTransportLabel(transport: ServerTransportKind): string {
  switch (transport) {
    case "local":
      return "Local";
    case "mesh":
      return "Mesh";
  }
}

export function ServerTransportIcon({
  transport,
}: {
  transport: ServerTransportKind;
}) {
  const label = `${getServerTransportLabel(transport)} transport`;
  const icon = transport === "local"
    ? <ServerIcon />
    : <MeshIcon />;

  return (
    <span
      className="inline-flex text-gray-500 dark:text-gray-400"
      title={label}
      aria-label={label}
    >
      {icon}
    </span>
  );
}

export function ServerSidebarItem({
  node,
  transport,
}: {
  node: SidebarNode;
  transport: ServerTransportKind;
}) {
  return (
    <>
      <span>
        <strong><StateText>{node.title}</StateText></strong>
        {node.subtitle ? <small><StateText>{node.subtitle}</StateText></small> : null}
      </span>
      <ServerTransportIcon transport={transport} />
    </>
  );
}
