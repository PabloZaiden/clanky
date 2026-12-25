/**
 * Shared naming rules for generated workspace chat names.
 */

const MAX_NAME_LENGTH = 100;
const SEPARATOR = " - ";

function generatedPrefix(projectName: string, digits: number): string {
  const limit = Math.max(1, MAX_NAME_LENGTH - SEPARATOR.length - digits);
  // The name limit counts UTF-16 units. Never leave half a surrogate pair at the cut.
  const end = (projectName.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit;
  return (projectName.slice(0, end).trimEnd() || "Chat") + SEPARATOR;
}

export function generatedChatNamePrefixes(workspaceName: string): string[] {
  const projectName = workspaceName.trim();
  // One entry per possible digit count, reserving at least one unit for the project name.
  return Array.from({ length: MAX_NAME_LENGTH - SEPARATOR.length - 1 }, (_, index) =>
    generatedPrefix(projectName, index + 1));
}

export function buildGeneratedChatName(projectName: string, nextSuffix: number): string {
  return generatedPrefix(projectName.trim(), String(nextSuffix).length) + nextSuffix;
}

export function isGeneratedChatName(name: string, workspaceName: string): boolean {
  const trimmedName = name.trim();
  const digits = trimmedName.match(/ - (\d+)$/)?.[1];
  return !!digits && trimmedName === generatedPrefix(workspaceName.trim(), digits.length) + digits;
}
