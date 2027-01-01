/**
 * Language detection, text chunking, and Kokoro/Canora G2P planning for local TTS.
 *
 * Single source of truth for vocabulary, IPA normalization rules, English
 * technical loanword detection inside Argentine Spanish text, and WAV parameters.
 */

import { franc } from "franc-min";
import type { VoiceLanguageHint } from "@/shared";

export type LocalSpeechPhonemeMode = "en" | "es" | "en_in_es";
export type LocalSpeechEspeakVoice = "en-us" | "es-419";

export interface LocalSpeechRun {
  voice: LocalSpeechEspeakVoice;
  mode: LocalSpeechPhonemeMode;
  text: string;
  stripTrailingWordStress?: boolean;
  literalIpa?: string;
}

export interface LocalSpeechChunk {
  runs: LocalSpeechRun[];
}

export interface LocalSpeechIpaRule {
  pattern: string;
  replacement: string;
}

export interface LocalSpeechWorkerPayload {
  ortBindingPath: string;
  espeakDirectory: string;
  modelPath: string;
  voicePath: string;
  outputPath: string;
  sampleRate: number;
  maxStyleRow: number;
  maxChunkTokens: number;
  interChunkSilenceMs: number;
  vocab: Record<string, number>;
  ipaRules: Record<LocalSpeechPhonemeMode, LocalSpeechIpaRule[]>;
  chunks: LocalSpeechChunk[];
}

export const KOKORO_SAMPLE_RATE = 24_000;
export const KOKORO_MAX_STYLE_ROW = 509;
export const KOKORO_MAX_CHUNK_TOKENS = 450;
export const KOKORO_INTER_CHUNK_SILENCE_MS = 120;

const LANGUAGE_DETECTION_MIN_LENGTH = 10;
const MAX_CHUNK_CHARS = 320;

/**
 * Shared 114-symbol Kokoro-82M v1.0 / Canora Spanish phoneme vocabulary.
 */
export const KOKORO_VOCAB: Record<string, number> = {
  ";": 1, ":": 2, ",": 3, ".": 4, "!": 5, "?": 6, "—": 9, "…": 10, "\"": 11,
  "(": 12, ")": 13, "“": 14, "”": 15, " ": 16, "\u0303": 17, "ʣ": 18, "ʥ": 19,
  "ʦ": 20, "ʨ": 21, "ᵝ": 22, "\uAB67": 23, "A": 24, "I": 25, "O": 31, "Q": 33,
  "S": 35, "T": 36, "W": 39, "Y": 41, "ᵊ": 42, "a": 43, "b": 44, "c": 45,
  "d": 46, "e": 47, "f": 48, "h": 50, "i": 51, "j": 52, "k": 53, "l": 54,
  "m": 55, "n": 56, "o": 57, "p": 58, "q": 59, "r": 60, "s": 61, "t": 62,
  "u": 63, "v": 64, "w": 65, "x": 66, "y": 67, "z": 68, "ɑ": 69, "ɐ": 70,
  "ɒ": 71, "æ": 72, "β": 75, "ɔ": 76, "ɕ": 77, "ç": 78, "ɖ": 80, "ð": 81,
  "ʤ": 82, "ə": 83, "ɚ": 85, "ɛ": 86, "ɜ": 87, "ɟ": 90, "ɡ": 92, "ɥ": 99,
  "ɨ": 101, "ɪ": 102, "ʝ": 103, "ɯ": 110, "ɰ": 111, "ŋ": 112, "ɳ": 113,
  "ɲ": 114, "ɴ": 115, "ø": 116, "ɸ": 118, "θ": 119, "œ": 120, "ɹ": 123,
  "ɾ": 125, "ɻ": 126, "ʁ": 128, "ɽ": 129, "ʂ": 130, "ʃ": 131, "ʈ": 132,
  "ʧ": 133, "ʊ": 135, "ʋ": 136, "ʌ": 138, "ɣ": 139, "ɤ": 140, "χ": 142,
  "ʎ": 143, "ʒ": 147, "ʔ": 148, "ˈ": 156, "ˌ": 157, "ː": 158, "ʰ": 162,
  "ʲ": 164, "↓": 169, "→": 171, "↗": 172, "↘": 173, "ᵻ": 177,
};

/**
 * Post-eSpeak IPA normalization rules per mode.
 *
 * - `en`: Kokoro-82M v1.0 Misaki E2M ligature/diphthong dialect.
 * - `es`: Canora Spanish affricate mapping + Rioplatense sheísmo (`jj|[ʝʎ] -> ʃ`).
 *   English diphthong substitutions (`eɪ -> A`, `aʊ -> W`) are intentionally omitted
 *   so Spanish diphthongs (`treinta`, `veinte`, `auxiliar`) stay intact.
 * - `en_in_es`: Direct `en-us` IPA injected into Canora Spanish (affricates + `g -> ɡ`).
 */
export const KOKORO_IPA_RULES: Record<LocalSpeechPhonemeMode, LocalSpeechIpaRule[]> = {
  en: [
    { pattern: "t\\u0361s|ts", replacement: "ʦ" },
    { pattern: "d\\u0361z|dz", replacement: "ʣ" },
    { pattern: "t\\u0361ʃ|tʃ", replacement: "ʧ" },
    { pattern: "d\\u0361ʒ|dʒ", replacement: "ʤ" },
    { pattern: "t\\u0361ɕ|tɕ", replacement: "ʨ" },
    { pattern: "d\\u0361ʑ|dʑ", replacement: "ʥ" },
    { pattern: "aɪ", replacement: "I" },
    { pattern: "aʊ", replacement: "W" },
    { pattern: "eɪ", replacement: "A" },
    { pattern: "oʊ", replacement: "O" },
    { pattern: "əʊ", replacement: "Q" },
    { pattern: "ɔɪ", replacement: "Y" },
    { pattern: "ss", replacement: "S" },
    { pattern: "g", replacement: "ɡ" },
  ],
  es: [
    { pattern: "t\\u0361s|ts", replacement: "ʦ" },
    { pattern: "d\\u0361z|dz", replacement: "ʣ" },
    { pattern: "t\\u0361ʃ|tʃ", replacement: "ʧ" },
    { pattern: "d\\u0361ʒ|dʒ", replacement: "ʤ" },
    { pattern: "t\\u0361ɕ|tɕ", replacement: "ʨ" },
    { pattern: "d\\u0361ʑ|dʑ", replacement: "ʥ" },
    { pattern: "jj|[ʝʎ]", replacement: "ʃ" },
    { pattern: "g", replacement: "ɡ" },
  ],
  en_in_es: [
    { pattern: "t\\u0361s|ts", replacement: "ʦ" },
    { pattern: "d\\u0361z|dz", replacement: "ʣ" },
    { pattern: "t\\u0361ʃ|tʃ", replacement: "ʧ" },
    { pattern: "d\\u0361ʒ|dʒ", replacement: "ʤ" },
    { pattern: "t\\u0361ɕ|tɕ", replacement: "ʨ" },
    { pattern: "d\\u0361ʑ|dʑ", replacement: "ʥ" },
    { pattern: "g", replacement: "ɡ" },
  ],
};

/**
 * Literal IPA overrides for specific words inside Spanish sentences.
 */
const SPANISH_LITERAL_IPA_OVERRIDES: Record<string, string> = {
  "caché": "kaʃˈe",
};

/**
 * English pronunciation text overrides when an English technical term or
 * acronym appears inside a Spanish sentence.
 */
const ENGLISH_TECH_OVERRIDES: Record<string, string> = {
  api: "a p i",
  apis: "a p i s",
  ast: "a s t",
  aws: "a w s",
  cd: "c d",
  ci: "c i",
  cli: "c l i",
  cpu: "c p u",
  css: "c s s",
  csv: "c s v",
  db: "d b",
  dns: "d n s",
  eof: "e o f",
  gcp: "g c p",
  gif: "gif",
  github: "git hub",
  gitlab: "git lab",
  gpu: "g p u",
  graphql: "graph q l",
  grpc: "g r p c",
  headless: "head less",
  heartbeat: "heart beat",
  html: "h t m l",
  http: "h t t p",
  https: "h t t p s",
  ios: "i o s",
  ip: "i p",
  javascript: "java script",
  jpeg: "j peg",
  jpg: "j peg",
  json: "j son",
  jwt: "j w t",
  kubernetes: "kuber netes",
  llm: "l l m",
  llms: "l l m s",
  macos: "mac o s",
  mcp: "m c p",
  middleware: "middle ware",
  npm: "n p m",
  oauth: "o auth",
  onnx: "onnix",
  openai: "open a i",
  pdf: "p d f",
  playwright: "play wright",
  png: "p n g",
  postgres: "post gres",
  postgresql: "post gres q l",
  pr: "p r",
  prs: "p r s",
  qa: "q a",
  ram: "ram",
  readme: "read me",
  redis: "reddis",
  rollback: "roll back",
  sdk: "s d k",
  sql: "s q l",
  sqlite: "s q lite",
  ssh: "s s h",
  ssl: "s s l",
  stderr: "standard error",
  stdin: "standard in",
  stdout: "standard out",
  stt: "s t t",
  svg: "s v g",
  tcp: "t c p",
  timeout: "time out",
  timeouts: "time outs",
  tls: "t l s",
  toml: "tommel",
  trpc: "t r p c",
  tts: "t t s",
  typescript: "type script",
  udp: "u d p",
  ui: "u i",
  url: "u r l",
  urls: "u r l s",
  ux: "u x",
  wasm: "wazm",
  webhook: "web hook",
  webhooks: "web hooks",
  websocket: "web socket",
  websockets: "web sockets",
  worktree: "work tree",
  worktrees: "work trees",
  xcode: "x code",
  yaml: "yammel",
};

/**
 * Curated English technical vocabulary commonly embedded verbatim in Spanish
 * engineering summaries.
 */
const ENGLISH_TECH_WORDS = new Set<string>([
  "adapter", "adapters", "addon", "addons", "agent", "agents", "alpine", "angular",
  "anthropic", "app", "apps", "apple", "appstore", "arg", "args", "array", "arrays",
  "async", "astro", "auth", "automerge", "await", "azure",
  "backend", "backends", "backoff", "backlog", "backup", "backups", "badge", "badges",
  "banner", "bash", "batch", "batches", "benchmark", "benchmarks", "binary",
  "bit", "bitbucket", "bits", "blob", "blobs", "blur", "board", "boards", "bool",
  "boolean", "boot", "border", "branch", "branches", "brew", "bridge", "broker",
  "browser", "browsers", "buffer", "buffers", "bug", "bugs", "build", "builds", "bun",
  "bundle", "bundler", "bundles", "button", "buttons", "byte", "bytes",
  "cache", "caches", "caching", "caddy", "call", "callback", "callbacks", "calls",
  "canary", "capacitor", "card", "cards", "cell", "cert", "certs", "changelog",
  "chart", "charts", "chat", "chats", "check", "checkbox", "checks", "checksum",
  "chip", "chrome", "chromium", "chunk", "chunks", "claude", "clean", "cleanup",
  "click", "client", "clients", "clone", "cloud", "cloudflare", "cluster", "clusters",
  "codex", "column", "command", "commands", "comment", "comments", "commit", "commits",
  "compiler", "config", "configs", "container", "containers", "cookie", "cookies",
  "copilot", "copy", "core", "coverage", "crash", "cron", "crop", "cypress",
  "daemon", "dark", "dashboard", "dashboards", "debian", "debug", "debugger", "decode",
  "decrypt", "default", "defaults", "delete", "deploy", "deployed", "deploys",
  "desktop", "dev", "dialog", "diff", "diffs", "digest", "dir", "discord", "docker",
  "dockerfile", "domain", "dotenv", "downgrade", "download", "downloads", "downstream", "draft",
  "drafts", "drag", "drawer", "driver", "drivers", "drizzle", "drop", "dropdown",
  "edge", "effect", "egress", "electron", "emitter", "encode", "encrypt", "endpoint",
  "endpoints", "engine", "env", "epic", "eslint", "event", "events", "export",
  "express", "extension",
  "fade", "fallback", "fallbacks", "fastify", "feature", "features", "feed",
  "feedback", "fetch", "figma", "file", "files", "filter", "filters", "firefox", "fix",
  "fixes", "fixture", "fixtures", "flag", "flags", "flex", "flip", "float", "flush",
  "flutter", "focus", "folder", "folders", "font", "footer", "fork", "forks", "form", "format",
  "formatter", "frame", "frames", "framework", "frontend", "function",
  "gateway", "gemini", "git", "gitignore", "glob", "golang", "google", "grant", "graph",
  "grid", "group", "gzip",
  "handler", "handlers", "harness", "hash", "header", "headers", "health", "heap",
  "heatmap", "height", "helper", "helpers", "homebrew", "hono", "hook", "hooks", "host",
  "hosts", "hotfix", "hover",
  "icon", "icons", "image", "images", "import", "index", "ingress", "init", "input",
  "inputs", "int", "ipad", "iphone", "issue", "issues",
  "jest", "jira", "job", "jobs", "join",
  "kafka", "key", "keys", "kokoro",
  "label", "labels", "lambda", "layout", "lexer", "library", "license", "light",
  "link", "links", "lint", "linter", "linux", "list", "listener", "listeners", "live",
  "loader", "lock", "locks", "log", "login", "logout", "logs", "loop", "loops",
  "macbook", "main", "makefile", "map", "margin", "markdown", "match", "mdx", "mention", "merge",
  "merges", "mesh", "metric", "metrics", "mic", "migrate", "migration", "milestone",
  "mock", "mocks", "module", "modules", "mongo", "monorepo", "mount", "move", "mute", "mutex",
  "mysql",
  "navbar", "network", "next", "nginx", "node", "nodes", "nonce", "notion", "nuxt",
  "object", "ogg", "option", "options", "org", "override", "overrides",
  "package", "packages", "packet", "packets", "padding", "page", "pages", "pager",
  "panic", "parse", "parser", "patch", "patches", "path", "paths", "payload",
  "payloads", "peer", "peers", "pill", "ping", "pip", "pipe", "pipeline", "pipelines",
  "piper", "plot", "plugin", "plugins", "pod", "podman", "pods", "policy", "polling",
  "pong", "pool", "pools", "popup", "port", "ports", "prettier", "preview", "print",
  "prisma", "prod", "profile", "profiler", "progress", "project", "promise", "promises",
  "prompt", "prompts", "props", "proxies", "proxy", "pull", "pulse", "push", "python",
  "queries", "query", "queue", "queues",
  "rabbit", "radius", "react", "rebase", "rebases", "reducer", "refactor", "refresh",
  "regex", "reject", "relay", "release", "releases", "reload", "remix", "remote",
  "remove", "rename", "render", "repo", "repos", "request", "requests", "reset", "resize", "restart",
  "retries", "retry", "review", "reviews", "roadmap", "role", "rollout", "root",
  "rotate", "route", "router", "routes", "row", "rows", "rule", "rules", "runtime",
  "rust",
  "safari", "salt", "sandbox", "scale", "schema", "schemas", "scope", "scopes", "screen",
  "script", "scripts", "scroll", "search", "secret", "secrets", "seed", "server",
  "serverless", "servers", "service", "session", "sessions", "set", "settings", "setup",
  "shadow", "share", "sheet", "shell", "shimmer", "shutdown", "sidebar", "signature",
  "signin", "signup", "site", "size", "skeleton", "slack", "sleep", "slice", "slide",
  "snapshot", "snapshots", "socket", "sockets", "sort", "spacing", "span", "sparkle",
  "sparkline", "speaker", "speech", "speed", "spin", "spinner", "split", "sprint",
  "stack", "staging", "start", "stash", "state", "status", "stop", "store", "stores",
  "story", "storybook", "stream", "streaming", "streams", "string", "stripe", "stub",
  "stubs", "style", "subagent", "subagents", "subdomain", "suite", "svelte", "swift",
  "sync",
  "tab", "table", "tabs", "tag", "tags", "tailscale", "tailwind", "tar", "task", "tasks",
  "tauri", "team", "teams", "test", "testflight", "tests", "theme", "thread", "threads",
  "ticket", "tickets", "toast", "toggle", "token", "tokenizer", "tokens", "tool", "toolbar", "toolchain", "tools",
  "tooltip", "trace", "traces", "transpile", "tree", "trigger", "trim", "tunnel", "tvos",
  "typecheck",
  "ubuntu", "unmute", "upgrade", "upload", "uploads", "upstream",
  "vault", "vercel", "verify", "view", "views", "vite", "vitest", "voice", "volume",
  "vue",
  "warning", "watchos", "wav", "web", "webapp", "webkit", "webm", "webp", "whisper",
  "widget", "widgets", "width", "window", "windows", "wireguard", "workaround", "worker",
  "workers", "workflow", "workflows", "workspace", "workspaces",
  "zip", "zod", "zoom", "zsh",
]);

/**
 * Unstressed Spanish function words that eSpeak stresses artificially when a
 * Spanish run ends right before an embedded English word.
 */
const TRAILING_UNSTRESSED_SPANISH_WORDS = new Set<string>([
  "a", "al", "como", "con", "de", "del", "el", "en", "la", "las", "lo", "los",
  "mi", "mis", "o", "para", "por", "que", "sin", "su", "sus", "tu", "tus",
  "un", "una", "unas", "unos", "y",
]);

/**
 * Unmistakable English orthographic patterns absent from standard Spanish.
 */
const ENGLISH_ORTHOGRAPHY_PATTERN = /(?:sh|th|wh|ck|gh|ph|tch|dge|igh|ing$|ness$|ship$|ware$|less$|w[a-z]|[a-z]w)/i;
const SPANISH_DIACRITIC_PATTERN = /[áéíóúüñÁÉÍÓÚÜÑ]/;
const CAMEL_CASE_BOUNDARY_PATTERN = /[a-z][A-Z]|[A-Z]{2,}[a-z]/;
const WORD_TOKEN_PATTERN = /([A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9]+(?:['’][A-Za-z]+)?)/;

function stripMarkdownForLanguageDetection(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function detectLocalSpeechLanguage(text: string): VoiceLanguageHint {
  const languageInput = stripMarkdownForLanguageDetection(text);
  if (languageInput.length < LANGUAGE_DETECTION_MIN_LENGTH) {
    return "es";
  }

  const language = franc(languageInput, {
    minLength: LANGUAGE_DETECTION_MIN_LENGTH,
    only: ["eng", "spa"],
  });
  if (language === "eng") {
    return "en";
  }
  return "es";
}

const SPEECH_PUNCTUATION_PATTERN = /([!?…—;¿¡]|(?<!\d):|:(?!\d)|(?<!\d),|,(?!\d)|\.(?![A-Za-z0-9ÁÉÍÓÚÜÑáéíóúüñ]))+/g;
const KOKORO_PUNCTUATION_PRIORITY = ["?", "!", "…", ".", ";", ":", "—", ","] as const;

function stripMarkdownLinksAndImages(input: string): string {
  let out = "";
  let i = 0;

  while (i < input.length) {
    const isImage = input[i] === "!" && input[i + 1] === "[";
    if (!isImage && input[i] !== "[") {
      out += input[i];
      i++;
      continue;
    }

    const labelStart = isImage ? i + 2 : i + 1;
    let labelEnd = -1;
    let bracketDepth = 1;
    for (let j = labelStart; j < input.length; j++) {
      const ch = input[j];
      if (ch === "\\" && j + 1 < input.length) {
        j++;
        continue;
      }
      if (ch === "[") {
        bracketDepth++;
      } else if (ch === "]") {
        bracketDepth--;
        if (bracketDepth === 0) {
          labelEnd = j;
          break;
        }
      }
    }

    if (labelEnd === -1 || input[labelEnd + 1] !== "(") {
      out += input[i];
      i++;
      continue;
    }

    let destStart = labelEnd + 2;
    while (destStart < input.length && (input[destStart] === " " || input[destStart] === "\t")) {
      destStart++;
    }

    let destEnd = -1;
    let parenDepth = 1;
    let inAngle = input[destStart] === "<";
    for (let j = inAngle ? destStart + 1 : destStart; j < input.length; j++) {
      const ch = input[j];
      if (ch === "\\" && j + 1 < input.length) {
        j++;
        continue;
      }
      if (inAngle) {
        if (ch === ">") {
          inAngle = false;
        }
        continue;
      }
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        parenDepth--;
        if (parenDepth === 0) {
          destEnd = j;
          break;
        }
      }
    }

    if (destEnd === -1) {
      out += input[i];
      i++;
      continue;
    }

    const label = input.slice(labelStart, labelEnd);
    out += stripMarkdownLinksAndImages(label);
    i = destEnd + 1;
  }

  return out;
}

function protectMarkdownCodeSpans(text: string): {
  prose: string;
  restore: (normalized: string) => string;
} {
  let sentinel = "\uE000";
  while (text.includes(sentinel)) {
    sentinel += "\uE001";
  }

  const codeSpans: string[] = [];
  let prose = "";
  let i = 0;

  while (i < text.length) {
    if (text[i] !== "`") {
      prose += text[i];
      i++;
      continue;
    }

    let tickCount = 0;
    while (i + tickCount < text.length && text[i + tickCount] === "`") {
      tickCount++;
    }

    const contentStart = i + tickCount;
    let closeIndex = -1;
    let j = contentStart;
    while (j < text.length) {
      if (text[j] !== "`") {
        j++;
        continue;
      }
      let runLength = 0;
      while (j + runLength < text.length && text[j + runLength] === "`") {
        runLength++;
      }
      if (runLength === tickCount) {
        closeIndex = j;
        break;
      }
      j += runLength;
    }

    if (closeIndex === -1) {
      i = contentStart;
      continue;
    }

    let inner = text.slice(contentStart, closeIndex);
    const lineStart = text.lastIndexOf("\n", i - 1) + 1;
    const isAtLineStart = /^[ \t]*$/.test(text.slice(lineStart, i));
    if (tickCount >= 3 && isAtLineStart && /\r?\n/.test(inner)) {
      // Strip fenced-block language header only when at line start and followed by a newline.
      inner = inner.replace(/^[^\r\n]*\r?\n/, "");
    }
    const slot = codeSpans.push(inner.trim()) - 1;
    prose += `${sentinel}${slot}${sentinel}`;
    i = closeIndex + tickCount;
  }

  const restorePattern = new RegExp(
    `${sentinel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)${sentinel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    "g",
  );
  return {
    prose,
    restore: (normalized: string) => normalized.replace(restorePattern, (_match, idx) => codeSpans[Number(idx)] ?? ""),
  };
}

export function normalizeSpeechText(text: string): string {
  const { prose, restore } = protectMarkdownCodeSpans(text);
  const normalizedProse = stripMarkdownLinksAndImages(prose)
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=$|[\s.,!?;:)])/g, "$1$2");

  return restore(normalizedProse)
    .replace(/(^|\s)#(?=\d)/g, "$1")
    .replace(/\.{3,}/g, "…")
    .replace(/\s+[–—-]+\s+/g, " — ")
    .replace(/[–—]/g, " — ")
    .replace(/\s+/g, " ")
    .trim();
}

function selectStrongestKokoroPunctuation(raw: string): string {
  for (const mark of KOKORO_PUNCTUATION_PRIORITY) {
    if (raw.includes(mark)) {
      return mark;
    }
  }
  return "";
}

function splitPunctuationSegments(chunkText: string): Array<{ text: string; punct: string }> {
  const segments: Array<{ text: string; punct: string }> = [];
  let cursor = 0;

  for (const match of chunkText.matchAll(SPEECH_PUNCTUATION_PATTERN)) {
    const start = match.index;
    const rawPunct = match[0];
    const text = chunkText.slice(cursor, start).trim();
    const punct = selectStrongestKokoroPunctuation(rawPunct);
    cursor = start + rawPunct.length;

    if (text) {
      segments.push({ text, punct });
    } else if (punct) {
      const previous = segments[segments.length - 1];
      if (previous) {
        previous.punct = selectStrongestKokoroPunctuation(previous.punct + punct);
      }
    }
  }

  const trailing = chunkText.slice(cursor).trim();
  if (trailing) {
    segments.push({ text: trailing, punct: "" });
  }

  return segments;
}

function splitCamelCase(token: string): string {
  return token
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
}

function classifySpanishWordToken(token: string): {
  isEnglish: boolean;
  spokenText: string;
  literalIpa?: string;
} {
  const lower = token.toLowerCase();
  const literalIpa = SPANISH_LITERAL_IPA_OVERRIDES[lower];
  if (literalIpa) {
    return { isEnglish: false, spokenText: token, literalIpa };
  }

  // Keep pure numbers and Spanish diacritic words in Spanish.
  if (/^\d+$/.test(token) || SPANISH_DIACRITIC_PATTERN.test(token)) {
    return { isEnglish: false, spokenText: token };
  }

  const override = ENGLISH_TECH_OVERRIDES[lower];
  if (override) {
    return { isEnglish: true, spokenText: override };
  }

  if (ENGLISH_TECH_WORDS.has(lower)) {
    return { isEnglish: true, spokenText: token };
  }

  if (CAMEL_CASE_BOUNDARY_PATTERN.test(token)) {
    return { isEnglish: true, spokenText: splitCamelCase(token) };
  }

  if (token.length >= 3 && ENGLISH_ORTHOGRAPHY_PATTERN.test(lower)) {
    return { isEnglish: true, spokenText: token };
  }

  return { isEnglish: false, spokenText: token };
}

function endsWithUnstressedSpanishFunctionWord(text: string): boolean {
  const match = text.trimEnd().match(/([A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+)$/);
  if (!match?.[1]) {
    return false;
  }
  return TRAILING_UNSTRESSED_SPANISH_WORDS.has(match[1].toLowerCase());
}

/**
 * Segments a Spanish chunk into alternating `es-419` and `en-us` runs while
 * preserving punctuation, spaces, and natural multi-word coarticulation.
 */
export function buildSpanishRuns(chunkText: string): LocalSpeechRun[] {
  const rawTokens = chunkText.split(WORD_TOKEN_PATTERN).filter((part) => part.length > 0);
  const runs: LocalSpeechRun[] = [];

  const appendRun = (
    voice: LocalSpeechEspeakVoice,
    mode: LocalSpeechPhonemeMode,
    text: string,
    literalIpa?: string,
  ): void => {
    if (!text && !literalIpa) {
      return;
    }
    const previous = runs[runs.length - 1];
    if (!literalIpa && previous && !previous.literalIpa && previous.voice === voice && previous.mode === mode) {
      previous.text += text;
      return;
    }
    runs.push(literalIpa ? { voice, mode, text, literalIpa } : { voice, mode, text });
  };

  let pendingWhitespace = "";

  for (let i = 0; i < rawTokens.length; i++) {
    const token = rawTokens[i] ?? "";
    if (/^\s+$/.test(token)) {
      pendingWhitespace += token;
      continue;
    }

    if (!WORD_TOKEN_PATTERN.test(token)) {
      // Attach punctuation to the active run (or Spanish by default).
      const target = runs[runs.length - 1];
      if (target && !target.literalIpa) {
        target.text += pendingWhitespace + token;
      } else {
        appendRun("es-419", "es", pendingWhitespace + token);
      }
      pendingWhitespace = "";
      continue;
    }

    const classified = classifySpanishWordToken(token);
    if (classified.literalIpa) {
      if (pendingWhitespace) {
        const previous = runs[runs.length - 1];
        if (previous && !previous.literalIpa) {
          previous.text += pendingWhitespace;
        }
        pendingWhitespace = "";
      }
      appendRun("es-419", "es", classified.spokenText, classified.literalIpa);
      continue;
    }

    const voice: LocalSpeechEspeakVoice = classified.isEnglish ? "en-us" : "es-419";
    const mode: LocalSpeechPhonemeMode = classified.isEnglish ? "en_in_es" : "es";
    if (pendingWhitespace) {
      const previous = runs[runs.length - 1];
      if (previous && !previous.literalIpa && previous.voice === voice && previous.mode === mode) {
        previous.text += pendingWhitespace + classified.spokenText;
      } else {
        appendRun(voice, mode, classified.spokenText);
      }
      pendingWhitespace = "";
    } else {
      appendRun(voice, mode, classified.spokenText);
    }
  }

  if (pendingWhitespace) {
    const previous = runs[runs.length - 1];
    if (previous && !previous.literalIpa) {
      previous.text += pendingWhitespace;
    }
  }

  // Flag Spanish runs ending on an unstressed function word directly before an
  // English word so the worker strips eSpeak's artificial end-of-phrase stress.
  for (let i = 0; i < runs.length - 1; i++) {
    const current = runs[i];
    const next = runs[i + 1];
    if (
      current
      && next
      && current.mode === "es"
      && !current.literalIpa
      && (next.mode === "en_in_es" || next.literalIpa !== undefined)
      && endsWithUnstressedSpanishFunctionWord(current.text)
    ) {
      current.stripTrailingWordStress = true;
    }
  }

  return runs
    .map((run) => ({ ...run, text: run.text.trim() }))
    .filter((run) => run.literalIpa !== undefined || run.text.length > 0);
}

/**
 * Splits normalized input text into sentence/clause chunks small enough to stay
 * comfortably within Kokoro's 510-phoneme per-pass window.
 */
export function splitTextIntoSpeechChunks(text: string): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return [];
  }

  const rawSentences = normalized
    .split(/(?<=[.!?…;])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const chunks: string[] = [];
  let current = "";

  const pushOversizedSentence = (sentence: string): void => {
    const clauses = sentence
      .split(/(?<=[,:—])\s+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);

    let clauseBuffer = "";
    for (const clause of clauses) {
      if (clause.length > MAX_CHUNK_CHARS) {
        if (clauseBuffer) {
          chunks.push(clauseBuffer);
          clauseBuffer = "";
        }
        const words = clause.split(/\s+/);
        let wordBuffer = "";
        for (const word of words) {
          const candidate = wordBuffer ? `${wordBuffer} ${word}` : word;
          if (candidate.length > MAX_CHUNK_CHARS && wordBuffer) {
            chunks.push(wordBuffer);
            wordBuffer = word;
          } else {
            wordBuffer = candidate;
          }
        }
        if (wordBuffer) {
          chunks.push(wordBuffer);
        }
        continue;
      }

      const candidate = clauseBuffer ? `${clauseBuffer} ${clause}` : clause;
      if (candidate.length > MAX_CHUNK_CHARS && clauseBuffer) {
        chunks.push(clauseBuffer);
        clauseBuffer = clause;
      } else {
        clauseBuffer = candidate;
      }
    }
    if (clauseBuffer) {
      chunks.push(clauseBuffer);
    }
  };

  for (const sentence of rawSentences) {
    if (sentence.length > MAX_CHUNK_CHARS) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      pushOversizedSentence(sentence);
      continue;
    }

    const candidate = current ? `${current} ${sentence}` : sentence;
    if (candidate.length > MAX_CHUNK_CHARS && current) {
      chunks.push(current);
      current = sentence;
    } else {
      current = candidate;
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

export function buildEnglishRuns(chunkText: string): LocalSpeechRun[] {
  const runs: LocalSpeechRun[] = [];
  for (const segment of splitPunctuationSegments(chunkText)) {
    if (segment.text) {
      runs.push({ voice: "en-us", mode: "en", text: segment.text });
    }
    if (segment.punct) {
      runs.push({ voice: "en-us", mode: "en", text: segment.punct, literalIpa: segment.punct });
    }
  }
  return runs;
}

export function buildLocalSpeechPayload(
  text: string,
  language: VoiceLanguageHint,
  files: {
    ortBindingPath: string;
    espeakDirectory: string;
    modelPath: string;
    voicePath: string;
    outputPath: string;
  },
): LocalSpeechWorkerPayload {
  const textChunks = splitTextIntoSpeechChunks(normalizeSpeechText(text));
  const chunks: LocalSpeechChunk[] = textChunks.map((chunkText): LocalSpeechChunk => {
    if (language === "en") {
      return { runs: buildEnglishRuns(chunkText) };
    }
    const runs: LocalSpeechRun[] = [];
    for (const segment of splitPunctuationSegments(chunkText)) {
      if (segment.text) {
        runs.push(...buildSpanishRuns(segment.text));
      }
      if (segment.punct) {
        runs.push({ voice: "es-419", mode: "es", text: segment.punct, literalIpa: segment.punct });
      }
    }
    return { runs };
  }).filter((chunk) => chunk.runs.length > 0);

  return {
    ortBindingPath: files.ortBindingPath,
    espeakDirectory: files.espeakDirectory,
    modelPath: files.modelPath,
    voicePath: files.voicePath,
    outputPath: files.outputPath,
    sampleRate: KOKORO_SAMPLE_RATE,
    maxStyleRow: KOKORO_MAX_STYLE_ROW,
    maxChunkTokens: KOKORO_MAX_CHUNK_TOKENS,
    interChunkSilenceMs: KOKORO_INTER_CHUNK_SILENCE_MS,
    vocab: KOKORO_VOCAB,
    ipaRules: KOKORO_IPA_RULES,
    chunks,
  };
}
