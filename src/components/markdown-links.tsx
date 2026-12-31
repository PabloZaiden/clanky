import { memo, useState, type ReactNode } from "react";
import { GitHubReferenceQueryItemSchema } from "@/contracts/schemas/github-references";
import {
  GitHubReferenceLink,
  useGitHubReference,
  useGitHubReferenceVisibility,
} from "./log-viewer/github-reference-links";

const GITHUB_RESERVED_ROOTS = new Set([
  "about",
  "account",
  "apps",
  "codespaces",
  "collections",
  "contact",
  "customer-stories",
  "enterprise",
  "events",
  "explore",
  "features",
  "gist",
  "issues",
  "login",
  "logout",
  "marketplace",
  "new",
  "notifications",
  "orgs",
  "organizations",
  "pricing",
  "pulls",
  "readme",
  "search",
  "security",
  "sessions",
  "settings",
  "signup",
  "site",
  "sponsors",
  "stars",
  "team",
  "topics",
  "trending",
  "users",
]);

const PRIVATE_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home",
  ".arpa",
  ".invalid",
  ".test",
  ".example",
];

export type ParsedGitHubLink =
  | { kind: "pr" | "issue" | "discussion"; owner: string; repo: string; number: string }
  | { kind: "commit"; owner: string; repo: string; shortSha: string }
  | { kind: "release"; owner: string; repo: string; tag: string }
  | { kind: "run"; owner: string; repo: string; runId: string }
  | { kind: "path"; owner: string; repo: string; path: string }
  | { kind: "repo"; owner: string; repo: string };

function parseHttpUrl(href: string): URL | null {
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

export function isGitHubHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "github.com" || lower === "www.github.com";
}

export function isPublicFaviconHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!lower || lower === "localhost" || !lower.includes(".")) {
    return false;
  }
  if (lower.includes(":") || lower.startsWith("[")) {
    return false;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) {
    return false;
  }
  return !PRIVATE_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function getPublicFaviconUrl(url: URL, size = 32): string | null {
  if (!isPublicFaviconHost(url.hostname)) {
    return null;
  }
  return `https://t2.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&nfrp=2&url=${encodeURIComponent(`http://${url.hostname}`)}&size=${size}`;
}

function parseGitHubUrl(url: URL): ParsedGitHubLink | null {
  const segments = url.pathname.split("/").filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });

  const [owner, repo, section, fourth, fifth, ...rest] = segments;
  if (!owner || !repo || GITHUB_RESERVED_ROOTS.has(owner.toLowerCase())) {
    return null;
  }

  if (!section) {
    return { kind: "repo", owner, repo };
  }

  if ((section === "pull" || section === "issues" || section === "discussions") && fourth && /^\d+$/.test(fourth)) {
    const kind = section === "pull" ? "pr" : section === "issues" ? "issue" : "discussion";
    return { kind, owner, repo, number: fourth };
  }

  if (section === "commit" && fourth && /^[0-9a-f]{7,40}$/i.test(fourth)) {
    return { kind: "commit", owner, repo, shortSha: fourth.slice(0, 7) };
  }

  if (section === "releases" && fourth === "tag" && fifth) {
    return { kind: "release", owner, repo, tag: [fifth, ...rest].join("/") };
  }

  if (section === "actions" && fourth === "runs" && fifth && /^\d+$/.test(fifth)) {
    return { kind: "run", owner, repo, runId: fifth };
  }

  if ((section === "blob" || section === "tree") && fourth && fifth) {
    const filePath = [fifth, ...rest].join("/");
    return { kind: "path", owner, repo, path: filePath };
  }

  return null;
}

function getPlainLinkText(children: ReactNode): string | null {
  if (typeof children === "string") {
    return children;
  }
  if (Array.isArray(children) && children.every((child) => typeof child === "string")) {
    return children.join("");
  }
  return null;
}

function normalizeUrlComparison(value: string): string {
  const trimmed = value.trim();
  const withoutProtocol = trimmed.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "");
  try {
    return decodeURIComponent(withoutProtocol);
  } catch {
    return withoutProtocol;
  }
}

function isRawUrlText(children: ReactNode, href: string): boolean {
  const plainText = getPlainLinkText(children);
  if (!plainText) {
    return false;
  }
  return normalizeUrlComparison(plainText) === normalizeUrlComparison(href);
}

function truncatePath(path: string, maxLength = 42): string {
  if (path.length <= maxLength) {
    return path;
  }
  const parts = path.split("/");
  if (parts.length <= 2) {
    return `…${path.slice(-(maxLength - 1))}`;
  }
  const tail = parts.slice(-2).join("/");
  if (tail.length <= maxLength - 2) {
    return `…/${tail}`;
  }
  return `…/${parts[parts.length - 1]!.slice(-(maxLength - 3))}`;
}

function renderGitHubLabel(parsed: ParsedGitHubLink): ReactNode {
  const slug = `${parsed.owner}/${parsed.repo}`;
  switch (parsed.kind) {
    case "pr":
    case "issue":
    case "discussion":
      return (
        <>
          <span>{slug}</span>
          <span className="font-mono text-[0.92em]">#{parsed.number}</span>
        </>
      );
    case "commit":
      return (
        <>
          <span>{slug}@</span>
          <span className="font-mono text-[0.92em]">{parsed.shortSha}</span>
        </>
      );
    case "release":
      return `${slug} (${parsed.tag})`;
    case "run":
      return `${slug} · run #${parsed.runId}`;
    case "path":
      return `${slug}/${truncatePath(parsed.path)}`;
    case "repo":
      return slug;
  }
}

function GitHubIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="currentColor"
      className="h-[0.92em] w-[0.92em] shrink-0"
    >
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

function ExternalLinkFallbackIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-[0.85em] w-[0.85em] shrink-0 opacity-80"
    >
      <circle cx="8" cy="8" r="6" />
      <path d="M2.5 8h11" />
      <path d="M8 2a9.5 9.5 0 0 1 2.5 6A9.5 9.5 0 0 1 8 14a9.5 9.5 0 0 1-2.5-6A9.5 9.5 0 0 1 8 2Z" />
    </svg>
  );
}

function ExternalLinkFavicon({ url }: { url: URL }) {
  const faviconUrl = getPublicFaviconUrl(url);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  if (!faviconUrl || failedUrl === faviconUrl) {
    return <ExternalLinkFallbackIcon />;
  }

  return (
    <img
      src={faviconUrl}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      className="!m-0 h-[0.92em] w-[0.92em] shrink-0 rounded-[2px] object-contain"
      onError={() => setFailedUrl(faviconUrl)}
    />
  );
}

type EnrichableGitHubLink =
  | Extract<ParsedGitHubLink, { number: string }>
  | Extract<ParsedGitHubLink, { kind: "run" }>;

const EnrichedGitHubExternalLink = memo(function EnrichedGitHubExternalLink({
  href,
  parsedGitHub,
  isRawUrl,
  children,
  deferred = false,
}: {
  href: string;
  parsedGitHub: EnrichableGitHubLink;
  isRawUrl: boolean;
  children: ReactNode;
  deferred?: boolean;
}) {
  const isRun = parsedGitHub.kind === "run";
  const { ref: visibilityRef, visible } = useGitHubReferenceVisibility(isRun);
  const queryKind = isRun ? "run" : "issue_or_pr";
  const parsedQuery = GitHubReferenceQueryItemSchema.safeParse(
    parsedGitHub.kind === "run"
      ? { kind: "run", repository: `${parsedGitHub.owner}/${parsedGitHub.repo}`, number: Number(parsedGitHub.runId) }
      : { repository: `${parsedGitHub.owner}/${parsedGitHub.repo}`, number: Number(parsedGitHub.number) },
  );
  const resolution = useGitHubReference(
    parsedQuery.success ? (parsedQuery.data.repository ?? null) : null,
    parsedQuery.success ? parsedQuery.data.number : 0,
    deferred || !parsedQuery.success || (isRun && !visible),
    queryKind,
  );

  if (resolution?.status === "found") {
    return (
      <GitHubReferenceLink
        linkRef={isRun ? visibilityRef : undefined}
        item={resolution.item}
        showRepository={true}
        hrefOverride={href}
        customLabel={isRawUrl ? undefined : children}
      />
    );
  }

  return (
    <a
      ref={isRun ? visibilityRef : undefined}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={href}
      data-markdown-link-kind="github"
      className="inline text-[var(--wapp-primary)] no-underline underline-offset-2 hover:underline"
    >
      <span className="mr-1 inline-flex align-[-0.14em] no-underline">
        <GitHubIcon />
      </span>
      {isRawUrl ? renderGitHubLabel(parsedGitHub) : children}
    </a>
  );
});

export function MarkdownExternalLink({
  href,
  children,
  deferGitHubReference = false,
}: {
  href?: string;
  children: ReactNode;
  deferGitHubReference?: boolean;
}) {
  const parsedUrl = href ? parseHttpUrl(href) : null;

  if (!href || !parsedUrl) {
    const isInternalHash = Boolean(href?.startsWith("#"));
    return (
      <a
        href={href}
        target={isInternalHash ? undefined : "_blank"}
        rel={isInternalHash ? undefined : "noopener noreferrer"}
        className="text-[var(--wapp-primary)] no-underline underline-offset-2 hover:underline"
      >
        {children}
      </a>
    );
  }

  const github = isGitHubHost(parsedUrl.hostname);
  const parsedGitHub = github ? parseGitHubUrl(parsedUrl) : null;
  const isRawUrl = Boolean(parsedGitHub && isRawUrlText(children, href));

  if (
    parsedGitHub
    && (parsedGitHub.kind === "pr" || parsedGitHub.kind === "issue" || parsedGitHub.kind === "run")
  ) {
    return (
      <EnrichedGitHubExternalLink
        href={href}
        parsedGitHub={parsedGitHub}
        isRawUrl={isRawUrl}
        deferred={deferGitHubReference}
      >
        {children}
      </EnrichedGitHubExternalLink>
    );
  }

  const formattedContent = isRawUrl && parsedGitHub
    ? renderGitHubLabel(parsedGitHub)
    : children;

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={parsedGitHub ? href : undefined}
      data-markdown-link-kind={github ? "github" : "external"}
      className="inline text-[var(--wapp-primary)] no-underline underline-offset-2 hover:underline"
    >
      <span className="mr-1 inline-flex align-[-0.14em] no-underline">
        {github ? <GitHubIcon /> : <ExternalLinkFavicon url={parsedUrl} />}
      </span>
      {formattedContent}
    </a>
  );
}
