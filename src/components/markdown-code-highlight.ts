import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const MAX_HIGHLIGHT_CHARS = 200_000;
const MAX_HIGHLIGHT_CACHE_ENTRIES = 512;
const MAX_CACHED_SNIPPET_CHARS = 16_000;

const highlightCache = new Map<string, { nodes: HighlightedCodeNode[]; language: string }>();

const LANGUAGES = [
  ["bash", bash],
  ["c", c],
  ["cpp", cpp],
  ["css", css],
  ["diff", diff],
  ["dockerfile", dockerfile],
  ["go", go],
  ["ini", ini],
  ["java", java],
  ["javascript", javascript],
  ["json", json],
  ["markdown", markdown],
  ["plaintext", plaintext],
  ["python", python],
  ["rust", rust],
  ["shell", shell],
  ["sql", sql],
  ["swift", swift],
  ["typescript", typescript],
  ["xml", xml],
  ["yaml", yaml],
] as const;

const LANGUAGE_ALIASES = new Map<string, string>([
  ["c++", "cpp"],
  ["cc", "cpp"],
  ["cjs", "javascript"],
  ["conf", "ini"],
  ["console", "shell"],
  ["cxx", "cpp"],
  ["docker", "dockerfile"],
  ["env", "ini"],
  ["h", "c"],
  ["hpp", "cpp"],
  ["htm", "xml"],
  ["html", "xml"],
  ["js", "javascript"],
  ["json5", "json"],
  ["jsonc", "json"],
  ["jsx", "javascript"],
  ["less", "css"],
  ["md", "markdown"],
  ["mjs", "javascript"],
  ["patch", "diff"],
  ["plain", "plaintext"],
  ["py", "python"],
  ["rs", "rust"],
  ["scss", "css"],
  ["sh", "bash"],
  ["svg", "xml"],
  ["text", "plaintext"],
  ["toml", "ini"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["txt", "plaintext"],
  ["yml", "yaml"],
  ["zsh", "bash"],
]);

export type HighlightedCodeNode =
  | string
  | { className: string; children: HighlightedCodeNode[] };

const HTML_ENTITY_PATTERN = /&(?:amp|lt|gt|quot|#x27|#39);/g;
const HLJS_TAG_PATTERN = /<span class="([^"]*)">|<\/span>/g;

function decodeHljsEntities(text: string): string {
  return text.replace(HTML_ENTITY_PATTERN, (entity) => {
    switch (entity) {
      case "&amp;":
        return "&";
      case "&lt;":
        return "<";
      case "&gt;":
        return ">";
      case "&quot;":
        return "\"";
      case "&#x27;":
      case "&#39;":
        return "'";
      default:
        return entity;
    }
  });
}

function parseHighlightedHtml(html: string): HighlightedCodeNode[] {
  const root: HighlightedCodeNode[] = [];
  const stack: HighlightedCodeNode[][] = [root];
  let lastIndex = 0;

  for (const match of html.matchAll(HLJS_TAG_PATTERN)) {
    const matchIndex = match.index ?? 0;
    const current = stack[stack.length - 1] ?? root;
    if (matchIndex > lastIndex) {
      current.push(decodeHljsEntities(html.slice(lastIndex, matchIndex)));
    }
    const className = match[1];
    if (className !== undefined) {
      const children: HighlightedCodeNode[] = [];
      current.push({ className, children });
      stack.push(children);
    } else if (stack.length > 1) {
      stack.pop();
    }
    lastIndex = matchIndex + match[0].length;
  }

  if (lastIndex < html.length) {
    (stack[stack.length - 1] ?? root).push(decodeHljsEntities(html.slice(lastIndex)));
  }

  return root;
}

let languagesRegistered = false;

function ensureLanguagesRegistered(): void {
  if (languagesRegistered) {
    return;
  }
  for (const [name, definition] of LANGUAGES) {
    if (!hljs.getLanguage(name)) {
      hljs.registerLanguage(name, definition);
    }
  }
  languagesRegistered = true;
}

export function extractCodeLanguage(className: unknown): string | null {
  const tokens = Array.isArray(className)
    ? className.filter((item): item is string => typeof item === "string")
    : typeof className === "string"
      ? className.split(/\s+/)
      : [];

  for (const token of tokens) {
    if (token.startsWith("language-") && token.length > "language-".length) {
      return token.slice("language-".length).trim().toLowerCase() || null;
    }
  }
  return null;
}

export function resolveHighlightLanguage(rawLanguage: string | null): string | null {
  if (!rawLanguage) {
    return null;
  }
  const normalized = rawLanguage.trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  const canonical = LANGUAGE_ALIASES.get(normalized) ?? normalized;
  if (canonical === "plaintext") {
    return null;
  }
  ensureLanguagesRegistered();
  return hljs.getLanguage(canonical) ? canonical : null;
}

export function highlightMarkdownCode(
  code: string,
  rawLanguage: string | null,
): { nodes: HighlightedCodeNode[]; language: string } | null {
  if (!code || code.length > MAX_HIGHLIGHT_CHARS) {
    return null;
  }
  const language = resolveHighlightLanguage(rawLanguage);
  if (!language) {
    return null;
  }
  try {
    const trimmed = code.endsWith("\n") ? code.slice(0, -1) : code;
    const cacheable = trimmed.length <= MAX_CACHED_SNIPPET_CHARS;
    const cacheKey = cacheable ? `${language}\0${trimmed}` : "";
    if (cacheable) {
      const cached = highlightCache.get(cacheKey);
      if (cached) {
        highlightCache.delete(cacheKey);
        highlightCache.set(cacheKey, cached);
        return cached;
      }
    }
    const html = hljs.highlight(trimmed, {
      language,
      ignoreIllegals: true,
    }).value;
    const result = { nodes: parseHighlightedHtml(html), language };
    if (cacheable) {
      if (highlightCache.size >= MAX_HIGHLIGHT_CACHE_ENTRIES) {
        const oldest = highlightCache.keys().next().value;
        if (oldest !== undefined) {
          highlightCache.delete(oldest);
        }
      }
      highlightCache.set(cacheKey, result);
    }
    return result;
  } catch {
    return null;
  }
}
