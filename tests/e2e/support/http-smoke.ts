/**
 * Deterministic HTTP checks for the production Clanky application surface.
 *
 * This module can be used by the compiled-binary smoke runner and by CI
 * checks against an already-running Docker container. It never starts a
 * process or follows discovered URLs to another origin.
 */

import { operationSignal } from "./timeouts";

type AssetKind =
  | "html-document"
  | "javascript"
  | "stylesheet"
  | "manifest"
  | "html-icon"
  | "manifest-icon";

interface RawDocumentReferences {
  javascript: string[];
  stylesheet: string[];
  manifest: string[];
  htmlIcon: string[];
}

interface ProductionHttpSmokeOptions {
  baseUrl: string;
  ensureProcessRunning?: () => void;
}

function normalizeBaseUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Invalid smoke base URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Smoke base URL must use HTTP or HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Smoke base URL must not contain credentials");
  }

  parsed.pathname = "/";
  parsed.search = "";
  parsed.hash = "";
  return parsed;
}

function mediaType(response: Response): string {
  return response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function fetchBody(url: URL, kind?: AssetKind): Promise<ArrayBuffer> {
  const label = `GET ${url.pathname}`;
  let response: Response;
  let body: ArrayBuffer;
  try {
    response = await fetch(url, {
      headers: { accept: kind ? "*/*" : "application/json" },
      signal: operationSignal(),
      redirect: "error",
    });
    body = await response.arrayBuffer();
  } catch (error) {
    throw new Error(`${label} failed`, { cause: error });
  }
  if (!response.ok) {
    throw new Error(`${label} returned HTTP ${response.status}`);
  }
  if (kind && !acceptsAssetContentType(kind, mediaType(response))) {
    throw new Error(`${label} expected ${kind}, got Content-Type ${mediaType(response) || "(missing)"}`);
  }
  if (body.byteLength === 0) throw new Error(`${label} returned an empty response`);
  return body;
}

async function fetchJson(url: URL, kind?: "manifest"): Promise<unknown> {
  const body = await fetchBody(url, kind);
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch (error) {
    throw new Error(`GET ${url.pathname} returned invalid JSON`, { cause: error });
  }
}

async function checkHealth(baseUrl: URL): Promise<void> {
  const parsed = await fetchJson(new URL("/api/health", baseUrl));
  if (
    !isRecord(parsed)
    || parsed["ok"] !== true
    || typeof parsed["version"] !== "string"
    || parsed["version"].trim().length === 0
  ) {
    throw new Error("GET /api/health did not match the healthy contract");
  }
  console.log(`Health check passed (version ${parsed["version"]})`);
}

function collectDocumentReferences(html: string): RawDocumentReferences {
  const references: RawDocumentReferences = {
    javascript: [],
    stylesheet: [],
    manifest: [],
    htmlIcon: [],
  };

  new HTMLRewriter()
    .on("script[src]", {
      element(element) {
        const source = element.getAttribute("src");
        if (source !== null) {
          references.javascript.push(source);
        }
      },
    })
    .on("link[href]", {
      element(element) {
        const href = element.getAttribute("href");
        if (href === null) {
          return;
        }

        const relValues = (element.getAttribute("rel") ?? "")
          .toLowerCase()
          .split(/\s+/)
          .filter((value) => value.length > 0);
        if (relValues.includes("stylesheet")) {
          references.stylesheet.push(href);
        }
        if (relValues.includes("manifest")) {
          references.manifest.push(href);
        }
        if (relValues.some((value) => value === "icon" || value.endsWith("-icon"))) {
          references.htmlIcon.push(href);
        }
      },
    })
    .transform(html);

  // @pablozaiden/webapp adds the manifest link at runtime from its generated
  // document template, so it is not present as a static link element.
  if (references.manifest.length === 0) {
    references.manifest.push("/site.webmanifest");
  }

  return references;
}

function resolveSameOriginReference(
  rawReference: string,
  baseUrl: URL,
  label: string,
): URL | undefined {
  const trimmedReference = rawReference.trim();
  if (trimmedReference.length === 0) {
    throw new Error(`${label} contained an empty resource reference`);
  }

  let resolved: URL;
  try {
    resolved = new URL(trimmedReference, baseUrl);
  } catch {
    throw new Error(`Invalid ${label} reference`);
  }

  if (resolved.origin !== baseUrl.origin) {
    console.log(`Skipping external ${label} reference`);
    return undefined;
  }

  resolved.hash = "";
  return resolved;
}

function resolveUniqueReferences(
  rawReferences: readonly string[],
  baseUrl: URL,
  label: string,
): URL[] {
  const resolved = new Map<string, URL>();
  for (const rawReference of rawReferences) {
    const url = resolveSameOriginReference(rawReference, baseUrl, label);
    if (url !== undefined) {
      resolved.set(url.href, url);
    }
  }
  return [...resolved.values()];
}

function acceptsAssetContentType(kind: AssetKind, value: string): boolean {
  switch (kind) {
    case "html-document":
      return value === "text/html";
    case "javascript":
      return value === "application/javascript"
        || value === "application/x-javascript"
        || value === "text/javascript";
    case "stylesheet":
      return value === "text/css";
    case "manifest":
      return value === "application/manifest+json";
    case "html-icon":
    case "manifest-icon":
      return value.startsWith("image/");
  }
}

async function checkManifest(manifestUrl: URL): Promise<void> {
  const manifest = await fetchJson(manifestUrl, "manifest");

  if (!isRecord(manifest) || !Array.isArray(manifest["icons"]) || manifest["icons"].length === 0) {
    throw new Error(`GET ${manifestUrl.pathname} did not contain a non-empty icons array`);
  }

  const iconUrls = new Map<string, URL>();
  for (const [index, icon] of manifest["icons"].entries()) {
    if (!isRecord(icon) || typeof icon["src"] !== "string") {
      throw new Error(`GET ${manifestUrl.pathname} has an invalid icon at index ${String(index)}`);
    }

    const iconUrl = resolveSameOriginReference(
      icon["src"],
      manifestUrl,
      "manifest icon",
    );
    if (iconUrl !== undefined) {
      iconUrls.set(iconUrl.href, iconUrl);
    }
  }

  if (iconUrls.size === 0) {
    throw new Error(`GET ${manifestUrl.pathname} did not contain a same-origin icon`);
  }

  for (const iconUrl of iconUrls.values()) {
    await fetchBody(iconUrl, "manifest-icon");
    console.log(`Checked manifest icon: ${iconUrl.pathname}`);
  }
}

async function checkDocumentAndAssets(documentUrl: URL): Promise<void> {
  const html = new TextDecoder().decode(await fetchBody(documentUrl, "html-document"));
  let references: RawDocumentReferences;
  try {
    references = collectDocumentReferences(html);
  } catch (error) {
    throw new Error(`Unable to parse HTML from GET ${documentUrl.pathname}`, { cause: error });
  }

  const javascriptUrls = resolveUniqueReferences(
    references.javascript,
    documentUrl,
    "JavaScript",
  );
  const stylesheetUrls = resolveUniqueReferences(
    references.stylesheet,
    documentUrl,
    "stylesheet",
  );
  const manifestUrls = resolveUniqueReferences(
    references.manifest,
    documentUrl,
    "web manifest",
  );
  const htmlIconUrls = resolveUniqueReferences(
    references.htmlIcon,
    documentUrl,
    "HTML icon",
  );

  if (javascriptUrls.length === 0) {
    throw new Error("HTML document did not contain a same-origin JavaScript asset");
  }
  if (stylesheetUrls.length === 0) {
    throw new Error("HTML document did not contain a same-origin stylesheet");
  }
  if (manifestUrls.length === 0) {
    throw new Error("HTML document did not contain a same-origin web manifest");
  }
  if (htmlIconUrls.length === 0) {
    throw new Error("HTML document did not contain a same-origin icon");
  }

  for (const javascriptUrl of javascriptUrls) {
    await fetchBody(javascriptUrl, "javascript");
    console.log(`Checked JavaScript asset: ${javascriptUrl.pathname}`);
  }
  for (const stylesheetUrl of stylesheetUrls) {
    await fetchBody(stylesheetUrl, "stylesheet");
    console.log(`Checked stylesheet: ${stylesheetUrl.pathname}`);
  }
  for (const htmlIconUrl of htmlIconUrls) {
    await fetchBody(htmlIconUrl, "html-icon");
    console.log(`Checked HTML icon: ${htmlIconUrl.pathname}`);
  }
  for (const manifestUrl of manifestUrls) {
    await checkManifest(manifestUrl);
  }
}

async function checkInitialWorkspaces(baseUrl: URL): Promise<void> {
  const workspaces = await fetchJson(new URL("/api/workspaces", baseUrl));
  if (!Array.isArray(workspaces) || workspaces.length !== 0) {
    throw new Error("GET /api/workspaces did not return the expected empty initial array");
  }
  console.log("Checked initial workspace API response: empty list");
}

export async function runProductionHttpSmoke(
  options: ProductionHttpSmokeOptions,
): Promise<void> {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  console.log(`Checking production HTTP surface at ${baseUrl.origin}`);
  options.ensureProcessRunning?.();
  await checkHealth(baseUrl);
  await checkDocumentAndAssets(baseUrl);
  await checkInitialWorkspaces(baseUrl);
  console.log("Production HTTP surface checks passed");
}

function parseBaseUrlArguments(args: readonly string[]): string {
  if (args.length === 2 && args[0] === "--base-url" && args[1] !== undefined) {
    return args[1];
  }
  throw new Error("Usage: bun tests/e2e/support/http-smoke.ts --base-url URL");
}

if (import.meta.main) {
  try {
    await runProductionHttpSmoke({
      baseUrl: parseBaseUrlArguments(process.argv.slice(2)),
    });
  } catch (error) {
    console.error("Production HTTP smoke failed:", error);
    process.exitCode = 1;
  }
}
