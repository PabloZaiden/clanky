import { Children, cloneElement, isValidElement, useMemo, type MouseEvent as ReactMouseEvent, type ReactElement, type ReactNode } from "react";
import { createLogger } from "@pablozaiden/webapp/web";
import type { WorkspaceFileEntry } from "@/shared";
import { getFileExplorerFileMetadataApi } from "../../hooks/workspaceFileActions";
import type { TranscriptFileLinkContext, TranscriptFileLinkTarget } from "./types";
import { renderRevealedText } from "./streaming-text";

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
  "import.meta",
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

function collapseSlashes(value: string): string {
  return value.replace(/\/{2,}/g, "/");
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/");
}

function normalizePath(value: string): string {
  const normalizedValue = collapseSlashes(value.trim());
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
  if (normalizedValue === "." || normalizedValue === "/") {
    return "";
  }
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
  if (!isAbsolutePath(value) || value.endsWith("/")) {
    return false;
  }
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
    || trimmedValue.includes("://")
    || trimmedValue.includes("\n")
    || trimmedValue.includes("\r")
    || trimmedValue.includes("`")
    || trimmedValue.startsWith("-")
    || trimmedValue.startsWith("@")
    || trimmedValue.startsWith("//")
    || /^[A-Za-z][A-Za-z\d+.-]*:/.test(trimmedValue)
    || !isSafePathCharacterString(trimmedValue, options?.allowSpaces)
  ) {
    return false;
  }

  const normalizedValue = normalizePath(trimmedValue);
  if (normalizedValue === "." || normalizedValue === "/" || normalizedValue.endsWith("/")) {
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
  if (!pathCandidate) {
    return null;
  }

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
  if (normalizedCandidate === "." || normalizedCandidate === "/" || normalizedCandidate.endsWith("/")) {
    return null;
  }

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
      if (
        !outsideRootDirectory
        || outsideRootFileName === "."
        || outsideRootFileName === ".."
      ) {
        return null;
      }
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

export function resolveTranscriptFileLinkTarget(
  candidate: string,
  context: TranscriptFileLinkContext,
): TranscriptFileLinkTarget | null {
  return resolveCandidateTarget(candidate, context);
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
}: {
  children: ReactNode;
  className?: string;
  fileLinkContext?: TranscriptFileLinkContext;
}) {
  const textContent = useMemo(() => getTextContent(children), [children]);
  const target = useMemo(() => {
    if (!fileLinkContext) {
      return null;
    }
    return resolveTranscriptFileLinkTarget(textContent, fileLinkContext);
  }, [fileLinkContext, textContent]);

  if (!target || !fileLinkContext) {
    return <code className={getInlineCodeClassName(className)}>{children}</code>;
  }

  const href = fileLinkContext.getFileHref(target);

  return (
    <TranscriptPathLink target={target} fileLinkContext={fileLinkContext} href={href}>
      <code className={getInlineCodeClassName(className)}>{children}</code>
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
    if (lastCharacter && /[.,;:!?]/.test(lastCharacter)) {
      candidate = candidate.slice(0, -1);
      trailing = `${lastCharacter}${trailing}`;
      continue;
    }
    if (
      (lastCharacter === ")" && candidate.split(")").length > candidate.split("(").length)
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

function splitPlainTextPathParts({
  content,
  fileLinkContext,
  revealFrom = content.length,
  offset = 0,
}: {
  content: string;
  fileLinkContext?: TranscriptFileLinkContext;
  revealFrom?: number;
  offset?: number;
}): ReactNode[] {
  if (!fileLinkContext) {
    return [renderRevealedText(content, offset, revealFrom)];
  }

  const result: ReactNode[] = [];
  const filePathCandidatePattern = /(^|[\s([{<])([([{<]*)([^\s`<>"'|;&$([{<][^\s`<>"'|;&$]*)/g;
  let currentIndex = 0;

  for (const match of content.matchAll(filePathCandidatePattern)) {
    const [fullMatch, prefix = "", leadingDelimiters = "", rawCandidate = ""] = match;
    const matchIndex = match.index ?? 0;
    const candidateStartIndex = matchIndex + prefix.length + leadingDelimiters.length;
    const { candidate, trailing } = trimTrailingPathPunctuation(rawCandidate);
    const target = resolveTranscriptFileLinkTarget(candidate, fileLinkContext);

    if (!target) {
      continue;
    }

    if (candidateStartIndex > currentIndex) {
      result.push(renderRevealedText(content.slice(currentIndex, candidateStartIndex), offset + currentIndex, revealFrom));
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

    if (trailing) {
      result.push(renderRevealedText(trailing, offset + candidateStartIndex + candidate.length, revealFrom));
    }

    currentIndex = matchIndex + fullMatch.length;
  }

  if (currentIndex < content.length) {
    result.push(renderRevealedText(content.slice(currentIndex), offset + currentIndex, revealFrom));
  }

  return result.length > 0 ? result : [renderRevealedText(content, offset, revealFrom)];
}

export function TranscriptInlineTextContent({
  content,
  fileLinkContext,
  revealFrom,
  offset,
}: {
  content: string;
  fileLinkContext?: TranscriptFileLinkContext;
  revealFrom?: number;
  offset?: number;
}) {
  const parts = useMemo(
    () => splitPlainTextPathParts({ content, fileLinkContext, revealFrom, offset }),
    [content, fileLinkContext, revealFrom, offset],
  );
  return <>{parts}</>;
}

export function renderTranscriptTextNodes(children: ReactNode, fileLinkContext?: TranscriptFileLinkContext): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child === "string") {
      return <TranscriptInlineTextContent content={child} fileLinkContext={fileLinkContext} />;
    }
    if (!isValidElement(child)) {
      return child;
    }
    if (child.type === "a" || child.type === "code" || child.type === "pre" || child.type === TranscriptInlineCode) {
      return child;
    }
    const props = child.props as { children?: ReactNode; href?: unknown };
    if (typeof props.href === "string" || props.children === undefined) {
      return child;
    }
    return cloneElement(child as ReactElement<{ children?: ReactNode }>, {
      children: renderTranscriptTextNodes(props.children, fileLinkContext),
    });
  });
}

export function TranscriptTextContent({
  content,
  className,
  dimmed = false,
  fileLinkContext,
  revealFrom = content.length,
}: {
  content: string;
  className: string;
  dimmed?: boolean;
  fileLinkContext?: TranscriptFileLinkContext;
  revealFrom?: number;
}) {
  const parts = useMemo(() => {
    const result: Array<{ type: "text" | "code"; value: string; offset: number }> = [];
    const inlineCodePattern = /`([^`\n\r]+)`/g;
    let currentIndex = 0;

    for (const match of content.matchAll(inlineCodePattern)) {
      const [fullMatch, inlineCodeValue = ""] = match;
      const matchIndex = match.index ?? 0;
      if (matchIndex > currentIndex) {
        result.push({ type: "text", value: content.slice(currentIndex, matchIndex), offset: currentIndex });
      }
      result.push({ type: "code", value: inlineCodeValue, offset: matchIndex });
      currentIndex = matchIndex + fullMatch.length;
    }

    if (currentIndex < content.length) {
      result.push({ type: "text", value: content.slice(currentIndex), offset: currentIndex });
    }

    return result;
  }, [content]);

  return (
    <div className={className} data-dimmed={dimmed ? "true" : "false"}>
      {parts.map((part, index) => (
        part.type === "code"
          ? <TranscriptInlineCode key={`code-${index}`} fileLinkContext={fileLinkContext}>{part.value}</TranscriptInlineCode>
          : <TranscriptInlineTextContent key={`text-${index}`} content={part.value} fileLinkContext={fileLinkContext} revealFrom={revealFrom} offset={part.offset} />
      ))}
    </div>
  );
}
