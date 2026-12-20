/**
 * Utility for sanitizing strings to be used as git branch names.
 */

function normalizeBranchSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")  // Replace non-alphanumeric with -
    .replace(/-+/g, "-")          // Collapse multiple hyphens
    .replace(/^-|-$/g, "")        // Trim leading/trailing hyphens
    .slice(0, 40)                 // Limit length
    .replace(/^-|-$/g, "");       // Trim again after truncation
}

/**
 * Sanitize a string into a git-safe branch slug, returning null when the input
 * produces no usable characters.
 */
export function trySanitizeBranchName(name: string): string | null {
  const sanitized = normalizeBranchSlug(name);
  return sanitized || null;
}

/**
 * Sanitize a string to be used in a git branch name.
 * - Normalizes diacritics and converts to lowercase
 * - Replaces any non-alphanumeric characters with hyphens
 * - Collapses multiple consecutive hyphens
 * - Removes leading and trailing hyphens
 * - Limits length to 40 characters
 * - Trims any trailing hyphens introduced by truncation
 * - Returns "unnamed" if the result would be empty (e.g., input is all special characters)
 */
export function sanitizeBranchName(name: string): string {
  return trySanitizeBranchName(name) ?? "unnamed";
}
