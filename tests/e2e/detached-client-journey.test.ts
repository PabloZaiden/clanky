import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { E2EApplication } from "./support/application";
import { bootstrapOwner, CookieJar, requestWithCookies } from "./support/passkey";
import { operationSignal } from "./support/timeouts";

interface Tokens {
  access_token: string;
  refresh_token: string;
}

async function verifyStaticArtifacts(origin: string): Promise<void> {
  for (const mount of ["/", "/client/"]) {
    const page = await fetch(`${origin}${mount}`, { signal: operationSignal() });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    const references = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)]
      .map(match => new URL(match[1]!, page.url))
      .filter(url => url.origin === origin && !url.hash);
    expect(references.some(url => /\.m?js$/.test(url.pathname)), `Entry script under ${mount}`).toBe(true);
    for (const asset of references) {
      expect(asset.pathname).toStartWith(mount);
      const response = await fetch(asset, { signal: operationSignal() });
      expect(response.status, asset.pathname).toBe(200);
      expect((await response.arrayBuffer()).byteLength, asset.pathname).toBeGreaterThan(0);
    }
    const bootstrap = await fetch(new URL("webapp-client.json", page.url), { signal: operationSignal() });
    expect(bootstrap.status).toBe(200);
    expect(await bootstrap.json()).toMatchObject({ mode: "remote", version: expect.any(String) });
  }
}

async function verifyControllerFrontendPackage(
  remote: (path: string, options?: RequestInit) => Promise<Response>,
): Promise<void> {
  const buildInfoHead = await remote("/api/frontend/build-info.json", { method: "HEAD" });
  expect(buildInfoHead.status).toBe(200);
  expect(buildInfoHead.headers.get("cache-control")).toContain("no-store");
  await buildInfoHead.body?.cancel();

  const buildInfoResponse = await remote("/api/frontend/build-info.json");
  expect(buildInfoResponse.status).toBe(200);
  expect(buildInfoResponse.headers.get("content-type")).toContain("application/json");
  expect(buildInfoResponse.headers.get("cache-control")).toContain("no-store");
  expect(buildInfoResponse.headers.get("access-control-allow-origin")).toBe("*");
  const buildInfo = await buildInfoResponse.json() as {
    revision: string;
    version: string;
    builtAt: string;
    update: { manifest: string; bytes: number; sha256: string };
  };
  expect(buildInfo.revision).toMatch(/^[a-f0-9]{40}$/);
  expect(buildInfo.version.length).toBeGreaterThan(0);
  expect(buildInfo.builtAt.length).toBeGreaterThan(0);
  expect(buildInfo.update.manifest).toBe("frontend-update.json");

  const manifestResponse = await remote(`/api/frontend/${buildInfo.update.manifest}`);
  expect(manifestResponse.status).toBe(200);
  expect(manifestResponse.headers.get("cache-control")).toContain("no-store");
  const manifestBytes = new Uint8Array(await manifestResponse.arrayBuffer());
  expect(manifestBytes.byteLength).toBe(buildInfo.update.bytes);
  expect(new Bun.CryptoHasher("sha256").update(manifestBytes).digest("hex")).toBe(buildInfo.update.sha256);

  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as {
    revision: string;
    version: string;
    files: Array<{ path: string; bytes: number; sha256: string }>;
  };
  expect(manifest.revision).toBe(buildInfo.revision);
  expect(manifest.version).toBe(buildInfo.version);

  const paths = new Set(manifest.files.map(file => file.path));
  for (const required of [
    "index.html",
    "favicon.svg",
    "privacy/index.html",
    "api/index.html",
    "api/webapp-client.json",
    "collaboration/index.html",
    "collaboration/webapp-client.json",
  ]) {
    expect(paths.has(required)).toBe(true);
  }

  for (const entry of manifest.files) {
    const response = await remote(`/api/frontend/${entry.path}`);
    expect(response.status).toBe(200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.byteLength).toBe(entry.bytes);
    expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(entry.sha256);
    if (entry.path === "api/webapp-client.json") {
      expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
        mode: "remote",
        version: buildInfo.version,
      });
    } else if (entry.path === "collaboration/webapp-client.json") {
      expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
        mode: "external",
        version: buildInfo.version,
      });
    }
  }

  for (const rejected of [
    "/api/frontend/",
    "/api/frontend/missing-file.txt",
    "/api/frontend/..%2Fpackage.json",
    "/api/frontend/api/..%2F..%2Fpackage.json",
  ]) {
    const response = await remote(rejected);
    expect(response.status).toBe(404);
    await response.body?.cancel();
  }
}

test("a statically hosted client authorizes, works with private files and retires its own session", async () => {
  const application = await E2EApplication.create();
  let staticHost: ReturnType<typeof Bun.serve> | undefined;
  try {
    const root = resolve(import.meta.dir, "../../dist/client");
    staticHost = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname.replace(/^\/client\//, "/").replace(/\/$/, "/index.html");
        const file = Bun.file(join(root, path));
        return await file.exists() ? new Response(file) : new Response("Not found", { status: 404 });
      },
    });
    const origin = `http://127.0.0.1:${staticHost.port}`;
    async function remote(path: string, options: RequestInit = {}, accessToken?: string): Promise<Response> {
      const headers = new Headers(options.headers);
      headers.set("origin", origin);
      if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);
      return await application.request(path, { ...options, headers, includeOrigin: false });
    }
    async function remoteJson<T>(path: string, body: object, accessToken?: string): Promise<T> {
      const response = await remote(path, { method: "POST", body: JSON.stringify(body) }, accessToken);
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`POST ${path.split("?")[0]} returned HTTP ${response.status}`);
      }
      return await response.json() as T;
    }
    await verifyStaticArtifacts(origin);
    await application.start({
      disablePasskey: false,
      requestHostname: "localhost",
      env: { CLANKY_API_ONLY: "true" },
    });
    await verifyControllerFrontendPackage(remote);
    const cookies = new CookieJar();
    await bootstrapOwner(application, cookies);
    const clientId = `detached-${crypto.randomUUID()}`;
    const device = await remoteJson<{ device_code: string; user_code: string; verification_uri_complete: string }>(
      "/api/auth/device", { clientId },
    );
    expect(new URL(device.verification_uri_complete).origin).toBe(application.baseUrl);
    expect((await requestWithCookies(application, cookies, "/api/auth/device/approve", {
      method: "POST", body: JSON.stringify({ user_code: device.user_code }),
    })).status).toBe(200);
    const tokens = await remoteJson<Tokens>("/api/auth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: device.device_code, client_id: clientId,
    });
    const jwtHeader = JSON.parse(Buffer.from(tokens.access_token.split(".")[0]!, "base64url").toString("utf8"));
    expect(jwtHeader.alg).toBe("ES384");
    const migration = await requestWithCookies(application, cookies, "/api/mesh/crypto-migration");
    expect(migration.status).toBe(200);
    expect(await migration.json()).toMatchObject({
      complete: true, deviceAuthJwt: { activeAlgorithm: "ES384", migrated: true },
    });
    const config = await remote("/api/config", {}, tokens.access_token);
    expect(config.headers.get("access-control-allow-origin")).toBe("*");
    expect(await config.json()).toMatchObject({ currentUser: { username: "e2e-owner" } });

    const preflight = await remote("/api/workspaces", {
      method: "OPTIONS",
      headers: {
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-methods")?.split(/\s*,\s*/)).toContain("POST");
    const allowedHeaders = preflight.headers.get("access-control-allow-headers")?.toLowerCase().split(/\s*,\s*/);
    expect(allowedHeaders).toContain("authorization");
    expect(allowedHeaders).toContain("content-type");
    const directory = join(application.runDirectory, "project");
    await mkdir(directory);
    const document = "Private work from a detached client.\n";
    await Bun.write(join(directory, "client.txt"), document);
    const hosts = await (await remote("/api/execution-hosts", {}, tokens.access_token)).json() as Array<{ ref: Record<string, string> }>;
    const host = hosts.find(host => host.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host is unavailable.");
    const workspace = await remoteJson<{ id: string }>("/api/workspaces", {
      name: "Detached client workspace",
      directory, workspaceType: "directory",
      executionHost: host.ref,
      serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
    }, tokens.access_token);
    const resource = await remoteJson<{ url: string }>("/api/auth/client-ticket", {
      kind: "resource",
      url: `/api/workspaces/${workspace.id}/files/download?path=${encodeURIComponent("client.txt")}`,
    }, tokens.access_token);
    const downloadUrl = new URL(resource.url, application.baseUrl);
    const download = await fetch(downloadUrl, { signal: operationSignal() });
    expect(download.status).toBe(200);
    expect(await download.text()).toBe(document);
    const renewed = await remoteJson<Tokens>("/api/auth/token", {
      grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId,
    });
    expect((await remote(`/api/workspaces/${workspace.id}`, {}, renewed.access_token)).status).toBe(200);
    await remoteJson("/api/auth/revoke", { refreshToken: renewed.refresh_token });
    expect((await remote("/api/config", {}, renewed.access_token)).status).toBe(401);
    const revokedDownload = await fetch(downloadUrl, { signal: operationSignal() });
    expect(revokedDownload.status).toBe(401);
    await revokedDownload.body?.cancel();
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    try {
      await application.cleanup();
    } finally {
      await staticHost?.stop(true);
    }
  }
});
