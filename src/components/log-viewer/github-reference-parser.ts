import {
  GITHUB_REFERENCE_MAX_NUMBER,
  GitHubReferenceQueryItemSchema,
  isValidGitHubRepositorySlug,
  type GitHubReferenceQueryKind,
} from "@/contracts/schemas/github-references";

export interface ParsedGitHubReferenceMatch {
  start: number;
  end: number;
  rawText: string;
  kind: GitHubReferenceQueryKind;
  repository: string | null;
  number: number;
  /** Preserved full URL (including subpath/fragment) when matched from a raw GitHub URL. */
  overrideUrl?: string;
}

const REFERENCE_PATTERN =
  /(https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100})\/(pull|issues|actions\/runs)\/([^\s<>"'`]+))|(?:([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}))?#([1-9]\d{0,6})/g;
const URL_NUMBER_SUFFIX_PATTERN = /^([1-9]\d{0,6})(?:$|[/?#])/;
const URL_RUN_ID_SUFFIX_PATTERN = /^([1-9]\d{0,15})(?:$|[/?#])/;

function trimTrailingUrlPunctuation(value: string): string {
  let result = value;
  while (result.length > 0) {
    const last = result[result.length - 1]!;
    if (/[.,;:!?]/.test(last)) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === ")" && result.split(")").length > result.split("(").length) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === "]" && result.split("]").length > result.split("[").length) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === "}" && result.split("}").length > result.split("{").length) {
      result = result.slice(0, -1);
      continue;
    }
    break;
  }
  return result;
}

function isValidLeadingBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const previous = text[index - 1]!;
  return /[\s([{<"'—–·:,;]/.test(previous);
}

function isValidTrailingBoundary(text: string, endIndex: number): boolean {
  if (endIndex >= text.length) return true;
  const next = text[endIndex]!;
  return !/[A-Za-z0-9_#-]/.test(next);
}

/**
 * Find `#123`, `owner/repo#123`, and raw GitHub PR/issue/workflow-run URLs in plain prose
 * while skipping code identifiers, HTML entities, hex-alpha tokens, and `#0`.
 */
export function findGitHubReferences(text: string): ParsedGitHubReferenceMatch[] {
  if (!text.includes("#") && !text.includes("github.com/")) {
    return [];
  }

  const matches: ParsedGitHubReferenceMatch[] = [];
  REFERENCE_PATTERN.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = REFERENCE_PATTERN.exec(text)) !== null) {
    const start = match.index;
    if (!isValidLeadingBoundary(text, start)) {
      continue;
    }

    if (match[1]) {
      const cleanedUrl = trimTrailingUrlPunctuation(match[1]);
      const repository = match[2] ?? "";
      const section = match[3] ?? "";
      const rawSuffix = match[4] ?? "";
      const trimmedCount = match[1].length - cleanedUrl.length;
      const trimmedSuffix = trimmedCount > 0 ? rawSuffix.slice(0, Math.max(0, rawSuffix.length - trimmedCount)) : rawSuffix;
      const isRun = section === "actions/runs";
      const idMatch = (isRun ? URL_RUN_ID_SUFFIX_PATTERN : URL_NUMBER_SUFFIX_PATTERN).exec(trimmedSuffix);
      if (!idMatch) {
        continue;
      }
      const parsed = GitHubReferenceQueryItemSchema.safeParse(
        isRun
          ? { kind: "run", repository, number: Number(idMatch[1]) }
          : { repository, number: Number(idMatch[1]) },
      );
      if (!parsed.success || !parsed.data.repository) {
        continue;
      }
      matches.push({
        start,
        end: start + cleanedUrl.length,
        rawText: cleanedUrl,
        kind: isRun ? "run" : "issue_or_pr",
        repository: parsed.data.repository,
        number: parsed.data.number,
        overrideUrl: cleanedUrl,
      });
      continue;
    }

    const rawText = match[0];
    const repository = match[5] ?? null;
    const rawNumber = match[6] ?? "";
    const end = start + rawText.length;

    if (!isValidTrailingBoundary(text, end)) {
      continue;
    }
    if (repository !== null && !isValidGitHubRepositorySlug(repository)) {
      continue;
    }

    const number = Number(rawNumber);
    if (!Number.isSafeInteger(number) || number < 1 || number > GITHUB_REFERENCE_MAX_NUMBER) {
      continue;
    }

    matches.push({
      start,
      end,
      rawText,
      kind: "issue_or_pr",
      repository,
      number,
    });
  }

  return matches;
}

/**
 * Match inline-code text whose entire trimmed content is a single GitHub reference.
 */
export function findExactGitHubReference(text: string): ParsedGitHubReferenceMatch | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  const matches = findGitHubReferences(trimmed);
  if (matches.length !== 1) {
    return null;
  }
  const match = matches[0]!;
  if (match.start !== 0 || match.end !== trimmed.length) {
    return null;
  }
  return match;
}

export function endsWithTrailingGitHubReferenceDigits(content: string): boolean {
  return /(?:#|\/(?:pull|issues)\/)[1-9]\d{0,6}$|\/actions\/runs\/[1-9]\d{0,15}$/.test(content);
}
