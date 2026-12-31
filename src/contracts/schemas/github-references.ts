import { z } from "zod";

export const GITHUB_REFERENCE_MAX_BATCH = 40;
export const GITHUB_REFERENCE_MAX_NUMBER = 9_999_999;
export const GITHUB_WORKFLOW_RUN_MAX_ID = Number.MAX_SAFE_INTEGER;

const GITHUB_REPOSITORY_SLUG_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

export function isValidGitHubRepositorySlug(value: string): boolean {
  if (!GITHUB_REPOSITORY_SLUG_PATTERN.test(value)) {
    return false;
  }
  const slashIndex = value.indexOf("/");
  const repo = value.slice(slashIndex + 1);
  return repo !== "." && repo !== ".." && /[A-Za-z0-9]/.test(repo);
}

export const GitHubReferenceQueryKindSchema = z.enum(["issue_or_pr", "run"]);
export type GitHubReferenceQueryKind = z.infer<typeof GitHubReferenceQueryKindSchema>;

export function formatGitHubReferenceKey(
  repository: string | null | undefined,
  number: number,
  kind: GitHubReferenceQueryKind = "issue_or_pr",
): string {
  const normalizedRepo = repository?.trim().toLowerCase();
  if (kind === "run") {
    return normalizedRepo ? `${normalizedRepo}#run:${number}` : `#run:${number}`;
  }
  return normalizedRepo ? `${normalizedRepo}#${number}` : `#${number}`;
}

export const GitHubRepositorySlugSchema = z.string().refine(
  isValidGitHubRepositorySlug,
  "Repository must be a valid GitHub owner/repo slug.",
);

export const GitHubReferenceQueryItemSchema = z.object({
  kind: GitHubReferenceQueryKindSchema.optional(),
  repository: GitHubRepositorySlugSchema.nullable().optional(),
  number: z.number().int().min(1).max(GITHUB_WORKFLOW_RUN_MAX_ID),
}).strict().superRefine((value, ctx) => {
  if (value.kind === "run") {
    if (!value.repository) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["repository"],
        message: "Workflow run references require a repository.",
      });
    }
    return;
  }
  if (value.number > GITHUB_REFERENCE_MAX_NUMBER) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["number"],
      message: `Issue or pull request number must be at most ${GITHUB_REFERENCE_MAX_NUMBER}.`,
    });
  }
});

export const ResolveChatGitHubReferencesRequestSchema = z.object({
  references: z.array(GitHubReferenceQueryItemSchema).min(1).max(GITHUB_REFERENCE_MAX_BATCH),
  forceRefresh: z.boolean().optional(),
}).strict();

export const GitHubReferenceKindSchema = z.enum(["pr", "issue", "run"]);

export const GitHubReferenceStateSchema = z.enum([
  "open",
  "draft",
  "merged",
  "closed",
  "completed",
  "not_planned",
  "queued",
  "in_progress",
  "success",
  "failure",
  "cancelled",
  "skipped",
]);

export function isGitHubReferenceStateActive(state: GitHubReferenceState): boolean {
  return state === "open" || state === "draft" || state === "queued" || state === "in_progress";
}

export const GitHubReferenceMetadataSchema = z.object({
  kind: GitHubReferenceKindSchema,
  repository: GitHubRepositorySlugSchema,
  number: z.number().int().min(1).max(GITHUB_WORKFLOW_RUN_MAX_ID),
  title: z.string(),
  state: GitHubReferenceStateSchema,
  url: z.string().url(),
}).strict();

export const GitHubReferenceResolutionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("found"),
    item: GitHubReferenceMetadataSchema,
  }).strict(),
  z.object({ status: z.literal("not_found") }).strict(),
  z.object({ status: z.literal("unavailable") }).strict(),
]);

export const ResolveChatGitHubReferencesResponseSchema = z.object({
  defaultRepository: GitHubRepositorySlugSchema.nullable(),
  available: z.boolean(),
  results: z.record(z.string(), GitHubReferenceResolutionSchema),
}).strict();

export type GitHubReferenceQueryItem = z.infer<typeof GitHubReferenceQueryItemSchema>;
export type ResolveChatGitHubReferencesRequest = z.infer<typeof ResolveChatGitHubReferencesRequestSchema>;
export type GitHubReferenceKind = z.infer<typeof GitHubReferenceKindSchema>;
export type GitHubReferenceState = z.infer<typeof GitHubReferenceStateSchema>;
export type GitHubReferenceMetadata = z.infer<typeof GitHubReferenceMetadataSchema>;
export type GitHubReferenceResolution = z.infer<typeof GitHubReferenceResolutionSchema>;
export type ResolveChatGitHubReferencesResponse = z.infer<typeof ResolveChatGitHubReferencesResponseSchema>;
