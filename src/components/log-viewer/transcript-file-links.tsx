import { Children, cloneElement, isValidElement, useMemo, type MouseEvent as ReactMouseEvent, type ReactElement, type ReactNode } from "react";
import { createLogger } from "@pablozaiden/webapp/web";
import type { WorkspaceFileEntry } from "@/shared";
import { getFileExplorerFileMetadataApi } from "../../hooks/workspaceFileActions";
import type { TranscriptFileLinkContext, TranscriptFileLinkTarget } from "./types";
import { renderRevealedText } from "./streaming-text";
import { findExactGitHubReference } from "./github-reference-parser";
import {
  GitHubReferenceChip,
  splitPlainTextGitHubReferenceParts,
  useGitHubReferenceContext,
} from "./github-reference-links";

const log = createLogger("transcript-file-links");

const EXTENSIONLESS_FILE_NAME_SET = new Set([
  "Appfile",
  "Brewfile",
  "Caddyfile",
  "Containerfile",
  "Dockerfile",
  "Fastfile",
  "Gemfile",
  "Jenkinsfile",
  "Justfile",
  "LICENSE",
  "Makefile",
  "Matchfile",
  "Podfile",
  "Procfile",
  "README",
  "Rakefile",
  "Vagrantfile",
  "justfile",
]);

const KNOWN_DOTFILE_NAME_SET = new Set([
  ".babelrc",
  ".bashrc",
  ".browserslistrc",
  ".clang-format",
  ".clang-tidy",
  ".dockerignore",
  ".editorconfig",
  ".env",
  ".eslintignore",
  ".eslintrc",
  ".gitattributes",
  ".gitconfig",
  ".gitignore",
  ".gitkeep",
  ".gitmodules",
  ".htaccess",
  ".mailmap",
  ".node-version",
  ".npmignore",
  ".npmrc",
  ".nvmrc",
  ".oxlintrc",
  ".prettierignore",
  ".prettierrc",
  ".profile",
  ".python-version",
  ".ruby-version",
  ".swift-version",
  ".swcrc",
  ".tool-versions",
  ".vimrc",
  ".yarnrc",
  ".zshrc",
]);

const KNOWN_FILE_EXTENSION_SET = new Set([
  "adoc", "apk", "astro", "bak", "bash", "bat", "bib", "bin", "bz2",
  "c", "cc", "cer", "cfg", "cjs", "clj", "cljs", "cmake", "cmd", "conf", "cpp", "crt", "cs", "css", "csv", "cxx",
  "dart", "dat", "db", "deb", "diff", "dmg", "dockerfile",
  "ejs", "entitlements", "env", "erl", "ex", "example", "exe", "exs",
  "fish",
  "gif", "go", "gql", "gradle", "graphql", "gz",
  "h", "hbs", "hcl", "hh", "hpp", "hrl", "hs", "htm", "html",
  "ico", "ini", "ipa",
  "j2", "java", "jinja", "jl", "jpeg", "jpg", "js", "json", "jsonc", "jsonl", "jsx",
  "kt", "kts",
  "less", "lock", "lockb", "log", "lua",
  "m4a", "map", "md", "mdx", "mjs", "mk", "ml", "mli", "mobileprovision", "mod", "mov", "mp3", "mp4", "msi",
  "nim", "nix",
  "p12", "patch", "pbxproj", "pdf", "pem", "php", "pkg", "plist", "png", "prisma", "properties", "proto", "ps1", "pub", "pug", "py",
  "r", "rb", "rmd", "rpm", "rs", "rst",
  "sample", "scala", "scss", "service", "sh", "socket", "sql", "sqlite", "storyboard", "sum", "svelte", "svg", "swift",
  "tar", "template", "tex", "tf", "tfvars", "tgz", "timer", "tmpl", "toml", "ts", "tsv", "tsx", "txt",
  "vue",
  "wasm", "wav", "webm", "webp",
  "xcconfig", "xib", "xml", "xz",
  "yaml", "yml",
  "zig", "zip", "zsh",
]);

const PATH_ONLY_EXTENSION_SET = new Set([
  "app",
  "desktop",
  "xcodeproj",
  "xcworkspace",
]);

const NON_FILE_BARE_NAME_SET = new Set([
  "bun.env",
  "bun.sh",
  "chart.js",
  "console.log",
  "d3.js",
  "docs.rs",
  "e.json",
  "highlight.js",
  "math.log",
  "next.js",
  "node.env",
  "node.js",
  "nuxt.js",
  "process.env",
  "r.json",
  "react.js",
  "req.json",
  "request.json",
  "res.json",
  "response.json",
  "three.js",
  "vue.js",
]);

const KNOWN_ABSOLUTE_DIRECTORY_ROOTS = [
  "/Applications/",
  "/Library/",
  "/Users/",
  "/Volumes/",
  "/etc/",
  "/home/",
  "/mnt/",
  "/opt/",
  "/private/",
  "/root/",
  "/srv/",
  "/tmp/",
  "/usr/",
  "/var/",
  "/workspace/",
  "/workspaces/",
];

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/");
}

function normalizePath(value: string): string {
  const normalizedValue = value.trim();
  const isAbsolute = normalizedValue.startsWith("/");
  const segments = normalizedValue.split("/");
  const resolvedSegments: string[] = [];

  for (const segment of segments) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      const previousSegment = resolvedSegments[resolvedSegments.length - 1];
      if (previousSegment && previousSegment !== "..") {
        resolvedSegments.pop();
        continue;
      }
      if (!isAbsolute) {
        resolvedSegments.push(segment);
      }
      continue;
    }
    resolvedSegments.push(segment);
  }

  const joinedSegments = resolvedSegments.join("/");
  if (isAbsolute) {
    return joinedSegments ? `/${joinedSegments}` : "/";
  }
  return joinedSegments || ".";
}

function dirname(value: string): string {
  const normalizedValue = normalizePath(value);
  const lastSlashIndex = normalizedValue.lastIndexOf("/");
  if (lastSlashIndex < 0) {
    return "";
  }
  return normalizedValue.slice(0, lastSlashIndex);
}

function parentDirectory(value: string): string {
  const normalizedValue = normalizePath(value);
  const directory = dirname(normalizedValue);
  if (directory) {
    return directory;
  }
  if (normalizedValue.startsWith("/")) {
    return "/";
  }
  return "";
}

function basename(value: string): string {
  const normalizedValue = normalizePath(value);
  if (normalizedValue === "." || normalizedValue === "/") {
    return normalizedValue;
  }
  const lastSlashIndex = normalizedValue.lastIndexOf("/");
  return lastSlashIndex >= 0 ? normalizedValue.slice(lastSlashIndex + 1) : normalizedValue;
}

function relativePath(from: string, to: string): string {
  const normalizedFrom = normalizePath(from);
  const normalizedTo = normalizePath(to);
  const fromSegments = normalizedFrom === "/" ? [] : normalizedFrom.split("/").filter(Boolean);
  const toSegments = normalizedTo === "/" ? [] : normalizedTo.split("/").filter(Boolean);
  const maxSharedLength = Math.min(fromSegments.length, toSegments.length);
  let sharedLength = 0;

  while (sharedLength < maxSharedLength && fromSegments[sharedLength] === toSegments[sharedLength]) {
    sharedLength += 1;
  }

  const upSegments = fromSegments.slice(sharedLength).map(() => "..");
  const downSegments = toSegments.slice(sharedLength);
  const relativeSegments = [...upSegments, ...downSegments];
  return relativeSegments.length > 0 ? relativeSegments.join("/") : ".";
}

function isSafePathCharacterString(value: string, allowSpaces = false): boolean {
  if (!allowSpaces && /\s/.test(value)) {
    return false;
  }
  return !/[<>"'|;&$*?={},:!\\]/.test(value);
}

function isRecognizedExtension(extension: string, hasDirectorySeparator: boolean): boolean {
  if (extension === "AppImage") {
    return true;
  }
  const isUniformCase = /^[a-z\d]+$/.test(extension) || /^[A-Z\d]+$/.test(extension);
  if (!isUniformCase) {
    return false;
  }
  const normalizedExtension = extension.toLowerCase();
  if (KNOWN_FILE_EXTENSION_SET.has(normalizedExtension)) {
    return true;
  }
  return hasDirectorySeparator && PATH_ONLY_EXTENSION_SET.has(normalizedExtension);
}

function hasFileNameShape(value: string, hasDirectorySeparator = value.includes("/")): boolean {
  const fileName = basename(value);
  if (!fileName || fileName === "." || fileName === "..") {
    return false;
  }
  if (EXTENSIONLESS_FILE_NAME_SET.has(fileName)) {
    return true;
  }
  if (fileName.startsWith(".")) {
    if (KNOWN_DOTFILE_NAME_SET.has(fileName) || /^\.env\.[a-z\d_-]+$/i.test(fileName)) {
      return true;
    }
    const dotfileBody = fileName.slice(1);
    const dotIndex = dotfileBody.lastIndexOf(".");
    if (dotIndex <= 0 || dotIndex >= dotfileBody.length - 1) {
      return false;
    }
    return isRecognizedExtension(dotfileBody.slice(dotIndex + 1), hasDirectorySeparator);
  }
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex >= fileName.length - 1) {
    return false;
  }
  const stem = fileName.slice(0, dotIndex);
  const extension = fileName.slice(dotIndex + 1);
  if (stem.endsWith(".")) {
    return false;
  }
  if (!hasDirectorySeparator && NON_FILE_BARE_NAME_SET.has(fileName.toLowerCase())) {
    return false;
  }
  return isRecognizedExtension(extension, hasDirectorySeparator);
}

function hasKnownAbsoluteDirectoryRoot(value: string, rootDirectory?: string): boolean {
  if (rootDirectory) {
    const normalizedRoot = normalizePath(rootDirectory);
    if (normalizedRoot !== "/" && (value === normalizedRoot || value.startsWith(`${normalizedRoot}/`))) {
      return true;
    }
  }
  return KNOWN_ABSOLUTE_DIRECTORY_ROOTS.some((prefix) => value.startsWith(prefix));
}

function hasAbsolutePathShape(value: string, rootDirectory?: string): boolean {
  const segments = value.split("/").filter(Boolean);
  if (segments.length < 2) {
    return false;
  }
  return hasFileNameShape(value, true) || hasKnownAbsoluteDirectoryRoot(value, rootDirectory);
}

export function looksLikeFileLinkCandidate(
  value: string,
  options?: { allowSpaces?: boolean; rootDirectory?: string },
): boolean {
  const trimmedValue = value.trim();
  if (
    !trimmedValue
    || trimmedValue.length > 260
    || trimmedValue.includes("\n")
    || trimmedValue.includes("\r")
    || trimmedValue.includes("`")
    || trimmedValue.startsWith("-")
    || trimmedValue.startsWith("@")
    || trimmedValue.startsWith("//")
    || !isSafePathCharacterString(trimmedValue, options?.allowSpaces)
  ) {
    return false;
  }

  const normalizedValue = normalizePath(trimmedValue);
  if (normalizedValue === "." || normalizedValue === "/") {
    return false;
  }

  if (isAbsolutePath(normalizedValue)) {
    return hasAbsolutePathShape(normalizedValue, options?.rootDirectory);
  }

  return hasFileNameShape(normalizedValue, normalizedValue.includes("/"));
}

function getMarkdownPathCandidate(value: string): string | null {
  const trimmedValue = value.trim();
  if (
    !trimmedValue
    || trimmedValue.startsWith("#")
    || trimmedValue.startsWith("?")
    || trimmedValue.startsWith("//")
    || /^[A-Za-z][A-Za-z\d+.-]*:/.test(trimmedValue)
  ) {
    return null;
  }

  const queryIndex = trimmedValue.search(/[?#]/);
  const pathCandidate = queryIndex >= 0
    ? trimmedValue.slice(0, queryIndex)
    : trimmedValue;

  try {
    return decodeURIComponent(pathCandidate);
  } catch {
    return null;
  }
}

function resolveCandidateTarget(
  candidate: string,
  context: TranscriptFileLinkContext,
  options?: { allowSpaces?: boolean },
): TranscriptFileLinkTarget | null {
  if (!looksLikeFileLinkCandidate(candidate, { allowSpaces: options?.allowSpaces, rootDirectory: context.rootDirectory })) {
    return null;
  }

  const normalizedRoot = normalizePath(context.rootDirectory);
  const normalizedCandidate = normalizePath(candidate);

  if (isAbsolutePath(normalizedCandidate)) {
    const isDirectoryShapedCandidate = !hasFileNameShape(normalizedCandidate, true);
    if (normalizedCandidate === normalizedRoot) {
      return null;
    }
    if (isDirectoryShapedCandidate) {
      return {
        kind: "directory",
        path: ".",
        startDirectory: normalizedCandidate,
      };
    }
    const absoluteRelativePath = relativePath(normalizedRoot, normalizedCandidate);
    if (
      absoluteRelativePath === "."
      || absoluteRelativePath.startsWith("../")
      || absoluteRelativePath === ".."
      || dirname(absoluteRelativePath).startsWith("../")
    ) {
      const outsideRootDirectory = parentDirectory(normalizedCandidate);
      const outsideRootFileName = basename(normalizedCandidate);
      return {
        kind: "file",
        path: outsideRootFileName,
        startDirectory: outsideRootDirectory,
      };
    }
    return {
      kind: "file",
      path: absoluteRelativePath,
      startDirectory: normalizedRoot,
    };
  }

  return {
    kind: "file",
    path: normalizedCandidate,
    startDirectory: normalizedRoot,
    allowFallback: true,
  };
}

export function resolveMarkdownFileLinkTarget(
  href: string,
  context: TranscriptFileLinkContext,
): TranscriptFileLinkTarget | null {
  const candidate = getMarkdownPathCandidate(href);
  return candidate ? resolveCandidateTarget(candidate, context, { allowSpaces: true }) : null;
}

interface ValidatedTranscriptFileLink {
  target: TranscriptFileLinkTarget;
  file: WorkspaceFileEntry;
}

async function validateFileLinkTarget(
  target: TranscriptFileLinkTarget,
  context: TranscriptFileLinkContext,
): Promise<ValidatedTranscriptFileLink> {
  const response = await getFileExplorerFileMetadataApi(
    context.fileExplorerTarget,
    target.path,
    {
      startDirectory: target.startDirectory,
      resolveFallback: target.allowFallback === true,
    },
  );
  if (response.file.kind === "directory") {
    return {
      target: {
        kind: "directory",
        path: ".",
        startDirectory: response.file.absolutePath,
      },
      file: response.file,
    };
  }
  return {
    target: {
      kind: "file",
      path: response.file.path,
      startDirectory: target.startDirectory,
    },
    file: response.file,
  };
}

function getInlineCodeClassName(className?: string): string {
  return [
    "break-all rounded bg-gray-100 px-1.5 py-0.5 font-mono text-[1em] text-gray-900 dark:bg-neutral-800 dark:text-gray-100",
    className,
  ].filter(Boolean).join(" ");
}

function getTextContent(children: ReactNode): string {
  if (typeof children === "string") {
    return children;
  }
  if (typeof children === "number") {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map((child) => getTextContent(child)).join("");
  }
  return "";
}

export function resetTranscriptFileLinkCache(): void {
}

function shouldHandleInlineFileLinkClick(event: ReactMouseEvent<HTMLAnchorElement>): boolean {
  return (
    !event.defaultPrevented
    && event.button === 0
    && !event.metaKey
    && !event.ctrlKey
    && !event.shiftKey
    && !event.altKey
  );
}

export function TranscriptInlineCode({
  children,
  className,
  fileLinkContext,
  enableGitHubReferences = true,
}: {
  children: ReactNode;
  className?: string;
  fileLinkContext?: TranscriptFileLinkContext;
  enableGitHubReferences?: boolean;
}) {
  const hasGitHubContext = useGitHubReferenceContext() !== null;
  const textContent = useMemo(() => getTextContent(children), [children]);
  const target = useMemo(() => {
    if (!fileLinkContext) {
      return null;
    }
    return resolveCandidateTarget(textContent, fileLinkContext);
  }, [fileLinkContext, textContent]);
  const githubReference = useMemo(() => {
    if (target || !enableGitHubReferences || !hasGitHubContext) {
      return null;
    }
    return findExactGitHubReference(textContent);
  }, [target, enableGitHubReferences, hasGitHubContext, textContent]);

  const codeElement = <code className={getInlineCodeClassName(className)}>{children}</code>;

  if (githubReference) {
    return (
      <GitHubReferenceChip
        kind={githubReference.kind}
        repository={githubReference.repository}
        number={githubReference.number}
        rawText={githubReference.rawText}
        overrideUrl={githubReference.overrideUrl}
        fallback={codeElement}
      />
    );
  }

  if (!target || !fileLinkContext) {
    return codeElement;
  }

  const href = fileLinkContext.getFileHref(target);

  return (
    <TranscriptPathLink target={target} fileLinkContext={fileLinkContext} href={href}>
      {codeElement}
    </TranscriptPathLink>
  );
}

function getTargetDisplayPath(target: TranscriptFileLinkTarget): string {
  return target.kind === "directory" ? target.startDirectory : target.path;
}

export function TranscriptPathLink({
  children,
  target,
  fileLinkContext,
  href,
}: {
  children: ReactNode;
  target: TranscriptFileLinkTarget;
  fileLinkContext: TranscriptFileLinkContext;
  href: string;
}) {
  return (
    <a
      href={href}
      onClick={(event) => {
        if (!shouldHandleInlineFileLinkClick(event)) {
          return;
        }
        event.preventDefault();
        void validateFileLinkTarget(target, fileLinkContext)
          .then(({ target: validatedTarget, file }) => {
            if (file.kind === "file" && file.isImage && fileLinkContext.openImagePreview) {
              fileLinkContext.openImagePreview(validatedTarget, file);
              return;
            }
            fileLinkContext.openFile(validatedTarget);
          })
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            const fallbackMessage = message || `Could not open "${getTargetDisplayPath(target)}".`;
            if (fileLinkContext.onFileOpenError) {
              fileLinkContext.onFileOpenError(fallbackMessage);
              return;
            }
            log.warn(fallbackMessage);
          });
      }}
      className="inline underline decoration-dotted underline-offset-2 hover:decoration-solid"
      data-file-link-path={getTargetDisplayPath(target)}
    >
      {children}
    </a>
  );
}

function trimTrailingPathPunctuation(value: string): { candidate: string; trailing: string } {
  let candidate = value;
  let trailing = "";

  while (candidate.length > 0) {
    const lastCharacter = candidate[candidate.length - 1];
    if (
      (lastCharacter && /[.,;:!?]/.test(lastCharacter))
      || (lastCharacter === ")" && candidate.split(")").length > candidate.split("(").length)
      || (lastCharacter === "]" && candidate.split("]").length > candidate.split("[").length)
      || (lastCharacter === "}" && candidate.split("}").length > candidate.split("{").length)
    ) {
      candidate = candidate.slice(0, -1);
      trailing = `${lastCharacter}${trailing}`;
      continue;
    }
    break;
  }

  return { candidate, trailing };
}

const EXTENSIONLESS_FILE_NAME_PATTERN = new RegExp(
  `\\b(?:${[...EXTENSIONLESS_FILE_NAME_SET].join("|")})\\b`,
);
// A dot can only participate in a file link candidate when followed by an
// alphanumeric character (an extension like `.ts` or a dotfile like `.env`).
const FILE_LINK_TEXT_PRECHECK_PATTERN = /\/|\.[A-Za-z0-9]/;
const FILE_PATH_CANDIDATE_PATTERN = /(^|[\s([{<])([([{<]*)([^\s`<>"'|;&$([{<][^\s`<>"'|;&$]*)/g;
const CODE_TOKEN_PATTERN =
  /((?:^|\r?\n) {0,3}(?:(`{3,})[^`\n]*\r?\n[\s\S]*?(?:\r?\n {0,3}\2`*[ \t]*(?=\r?\n|$)|$)|(~{3,})[^\n]*\r?\n[\s\S]*?(?:\r?\n {0,3}\3~*[ \t]*(?=\r?\n|$)|$)))|`([^`\n\r]+)`/g;

function mayContainFileLinkCandidate(text: string): boolean {
  return FILE_LINK_TEXT_PRECHECK_PATTERN.test(text)
    || EXTENSIONLESS_FILE_NAME_PATTERN.test(text);
}

function mayContainGitHubReference(text: string): boolean {
  return text.includes("#") || text.includes("github.com/");
}

export interface TranscriptTextRenderOptions {
  enableGitHubReferences?: boolean;
  deferTrailingGitHubReference?: boolean;
}

function splitPlainTextPathParts({
  content,
  fileLinkContext,
  revealFrom = content.length,
  offset = 0,
  enableGitHubReferences = false,
  deferTrailingGitHubReference = false,
}: {
  content: string;
  fileLinkContext?: TranscriptFileLinkContext;
  revealFrom?: number;
  offset?: number;
  enableGitHubReferences?: boolean;
  deferTrailingGitHubReference?: boolean;
}): ReactNode[] {
  const renderSegment = (segment: string, segmentOffset: number, isTrailing: boolean): ReactNode[] => {
    if (enableGitHubReferences) {
      return splitPlainTextGitHubReferenceParts({
        content: segment,
        offset: segmentOffset,
        revealFrom,
        deferTrailing: deferTrailingGitHubReference && isTrailing,
      });
    }
    return [renderRevealedText(segment, segmentOffset, revealFrom)];
  };

  if (!fileLinkContext || !mayContainFileLinkCandidate(content)) {
    return renderSegment(content, offset, true);
  }

  const result: ReactNode[] = [];
  let currentIndex = 0;

  for (const match of content.matchAll(FILE_PATH_CANDIDATE_PATTERN)) {
    const [fullMatch, prefix = "", leadingDelimiters = "", rawCandidate = ""] = match;
    if (!FILE_LINK_TEXT_PRECHECK_PATTERN.test(rawCandidate) && !EXTENSIONLESS_FILE_NAME_PATTERN.test(rawCandidate)) {
      continue;
    }
    const matchIndex = match.index ?? 0;
    const candidateStartIndex = matchIndex + prefix.length + leadingDelimiters.length;
    const { candidate, trailing } = trimTrailingPathPunctuation(rawCandidate);
    const target = resolveCandidateTarget(candidate, fileLinkContext);

    if (!target) {
      continue;
    }

    if (candidateStartIndex > currentIndex) {
      result.push(...renderSegment(content.slice(currentIndex, candidateStartIndex), offset + currentIndex, false));
    }

    const href = fileLinkContext.getFileHref(target);
    result.push(
      <TranscriptPathLink
        key={`path-${candidateStartIndex}-${candidate}`}
        target={target}
        fileLinkContext={fileLinkContext}
        href={href}
      >
        {candidate}
      </TranscriptPathLink>,
    );

    const matchEnd = matchIndex + fullMatch.length;
    if (trailing) {
      result.push(
        ...renderSegment(
          trailing,
          offset + candidateStartIndex + candidate.length,
          matchEnd >= content.length,
        ),
      );
    }

    currentIndex = matchEnd;
  }

  if (currentIndex < content.length) {
    result.push(...renderSegment(content.slice(currentIndex), offset + currentIndex, true));
  }

  return result.length > 0 ? result : renderSegment(content, offset, true);
}

export function TranscriptInlineTextContent({
  content,
  fileLinkContext,
  revealFrom,
  offset,
  enableGitHubReferences = false,
  deferTrailingGitHubReference = false,
}: {
  content: string;
  fileLinkContext?: TranscriptFileLinkContext;
  revealFrom?: number;
  offset?: number;
  enableGitHubReferences?: boolean;
  deferTrailingGitHubReference?: boolean;
}) {
  const hasGitHubContext = useGitHubReferenceContext() !== null;
  const activeGitHubReferences = enableGitHubReferences && hasGitHubContext;
  const parts = useMemo(
    () => splitPlainTextPathParts({
      content,
      fileLinkContext,
      revealFrom,
      offset,
      enableGitHubReferences: activeGitHubReferences,
      deferTrailingGitHubReference,
    }),
    [content, fileLinkContext, revealFrom, offset, activeGitHubReferences, deferTrailingGitHubReference],
  );
  return <>{parts}</>;
}

export function renderTranscriptTextNodes(
  children: ReactNode,
  fileLinkContext?: TranscriptFileLinkContext,
  options?: TranscriptTextRenderOptions,
): ReactNode {
  const childCount = Children.count(children);
  const enableGitHubReferences = options?.enableGitHubReferences ?? false;
  const deferTrailing = options?.deferTrailingGitHubReference ?? false;

  return Children.map(children, (child, index) => {
    const isLastChild = index === childCount - 1;
    const childDeferTrailing = deferTrailing && isLastChild;

    if (typeof child === "string") {
      const mightHaveFileLink = Boolean(fileLinkContext) && mayContainFileLinkCandidate(child);
      const mightHaveGitHubRef = enableGitHubReferences && mayContainGitHubReference(child);
      if (!mightHaveFileLink && !mightHaveGitHubRef) {
        return child;
      }
      return (
        <TranscriptInlineTextContent
          content={child}
          fileLinkContext={fileLinkContext}
          enableGitHubReferences={enableGitHubReferences}
          deferTrailingGitHubReference={childDeferTrailing}
        />
      );
    }
    if (!isValidElement(child)) {
      return child;
    }
    if (child.type === "a" || child.type === "code" || child.type === "pre" || child.type === TranscriptInlineCode) {
      return child;
    }
    const props = child.props as {
      children?: ReactNode;
      href?: unknown;
      node?: { tagName?: string };
    };
    if (
      props.node?.tagName === "a"
      || props.node?.tagName === "code"
      || props.node?.tagName === "pre"
    ) {
      return child;
    }
    if (typeof props.href === "string" || props.children === undefined) {
      return child;
    }
    return cloneElement(child as ReactElement<{ children?: ReactNode }>, {
      children: renderTranscriptTextNodes(props.children, fileLinkContext, {
        enableGitHubReferences,
        deferTrailingGitHubReference: childDeferTrailing,
      }),
    });
  });
}

export function TranscriptTextContent({
  content,
  className,
  dimmed = false,
  fileLinkContext,
  revealFrom = content.length,
  isStreaming = false,
}: {
  content: string;
  className: string;
  dimmed?: boolean;
  fileLinkContext?: TranscriptFileLinkContext;
  revealFrom?: number;
  isStreaming?: boolean;
}) {
  const parts = useMemo(() => {
    if (!content.includes("`") && !content.includes("~~~")) {
      return content.length > 0
        ? [{ type: "text" as const, value: content, offset: 0 }]
        : [];
    }
    const result: Array<{ type: "text" | "code" | "fenced"; value: string; offset: number }> = [];
    let currentIndex = 0;

    for (const match of content.matchAll(CODE_TOKEN_PATTERN)) {
      const [fullMatch, fencedValue, , , inlineCodeValue] = match;
      const matchIndex = match.index ?? 0;
      if (matchIndex > currentIndex) {
        result.push({ type: "text", value: content.slice(currentIndex, matchIndex), offset: currentIndex });
      }
      if (fencedValue !== undefined) {
        result.push({ type: "fenced", value: fencedValue, offset: matchIndex });
      } else {
        result.push({ type: "code", value: inlineCodeValue ?? "", offset: matchIndex });
      }
      currentIndex = matchIndex + fullMatch.length;
    }

    if (currentIndex < content.length) {
      result.push({ type: "text", value: content.slice(currentIndex), offset: currentIndex });
    }

    return result;
  }, [content]);

  if (
    parts.length === 1
    && parts[0]!.type === "text"
    && revealFrom >= content.length
    && (!fileLinkContext || !mayContainFileLinkCandidate(content))
    && !mayContainGitHubReference(content)
  ) {
    return (
      <div className={className} data-dimmed={dimmed ? "true" : "false"}>
        {content}
      </div>
    );
  }

  return (
    <div className={className} data-dimmed={dimmed ? "true" : "false"}>
      {parts.map((part, index) => (
        part.type === "code"
          ? <TranscriptInlineCode key={`code-${index}`} fileLinkContext={fileLinkContext}>{part.value}</TranscriptInlineCode>
          : part.type === "fenced"
            ? (
              <TranscriptInlineTextContent
                key={`fenced-${index}`}
                content={part.value}
                fileLinkContext={fileLinkContext}
                revealFrom={revealFrom}
                offset={part.offset}
                enableGitHubReferences={false}
              />
            )
            : (
              <TranscriptInlineTextContent
                key={`text-${index}`}
                content={part.value}
                fileLinkContext={fileLinkContext}
                revealFrom={revealFrom}
                offset={part.offset}
                enableGitHubReferences={true}
                deferTrailingGitHubReference={isStreaming && index === parts.length - 1}
              />
            )
      ))}
    </div>
  );
}
