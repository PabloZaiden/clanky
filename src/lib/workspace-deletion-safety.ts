import type { Workspace } from "@/shared/workspace";

function normalizeAbsolutePath(path: string): string | null {
  const trimmed = path.trim();
  if (!trimmed.startsWith("/")) {
    return null;
  }

  const parts: string[] = [];
  for (const part of trimmed.split("/")) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      return null;
    }
    parts.push(part);
  }

  return `/${parts.join("/")}`;
}

export function isSafeProvisionedDirectory(sourceDirectory: string, basePath: string): boolean {
  const normalizedSource = normalizeAbsolutePath(sourceDirectory);
  const normalizedBase = normalizeAbsolutePath(basePath);
  if (!normalizedSource || !normalizedBase || normalizedBase === "/") {
    return false;
  }
  return normalizedSource.startsWith(`${normalizedBase}/`);
}

export function isAutoProvisionedWorkspace(workspace: Workspace): boolean {
  const sourceDirectory = workspace.sourceDirectory?.trim();
  const basePath = workspace.basePath?.trim();
  return Boolean(
    sourceDirectory
      && basePath
      && isSafeProvisionedDirectory(sourceDirectory, basePath),
  );
}
