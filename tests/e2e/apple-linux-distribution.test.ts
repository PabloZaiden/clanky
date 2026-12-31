import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppleDistributionCommands, normalizeEntitlementsPlist } from "../../scripts/apple-distribution";
import { formatAppStoreReleaseNotes } from "../../scripts/app-store-release-notes";
import {
  promoteTestFlightBuild,
  selectPromotableTestFlightBuild,
  stageAppStoreVersion,
  syncTestFlightReleaseNotes,
} from "../../scripts/ios-app-store";
import {
  assertThinArm64MachO,
  buildIosDistributionEntitlements,
  uploadIosIpaToAppStoreConnect,
} from "../../scripts/ios-build-upload";
import { parseBuildGithubScopeArg } from "../../scripts/build-github";
import {
  decideBuildScopeFromCompare,
  GITHUB_COMPARE_FILE_LIMIT,
  isDesktopImpactingPath,
  resolveDesktopBaseRevision,
} from "../../scripts/github-build-scope";
import { buildAppcastXml, signSparkleArchive } from "../../scripts/macos-appcast";
import { readAppcast } from "../../scripts/macos-update-metadata";
import { classifyMainPublicationRun } from "../../scripts/release";

function makeMachOHeader(magic: number, cpuType: number): Uint8Array {
  const buf = new Uint8Array(32);
  const view = new DataView(buf.buffer);
  view.setUint32(0, magic, true);
  view.setUint32(4, cpuType, true);
  return buf;
}

describe("Linux Apple distribution helpers", () => {
  test("signs Sparkle archives with Ed25519 and produces valid appcast.xml", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
    const rawSeed = pkcs8.subarray(pkcs8.length - 32);

    const archiveBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8]);
    const directSig = signSparkleArchive(archiveBytes, rawSeed.toString("base64"));
    expect(verify(null, archiveBytes, publicKey, Buffer.from(directSig, "base64"))).toBe(true);

    const xml = buildAppcastXml({
      channel: "stable",
      shortVersion: "1.2.3",
      buildNumber: "1.42.7",
      minimumSystemVersion: "15.0",
      downloadUrl: "https://example.com/Clanky-v1.2.3.zip",
      archiveBytes,
      privateKeyBase64: rawSeed.toString("base64"),
      pubDate: new Date("2026-01-01T00:00:00Z"),
    });
    expect(xml).toContain(`sparkle:edSignature="${directSig}"`);
    expect(xml).toContain("<sparkle:version>1.42.7</sparkle:version>");

    const parsed = readAppcast(xml);
    expect(parsed.channel).toBe("stable");
    expect(parsed.buildNumber).toBe("1.42.7");
    expect(parsed.url).toBe("https://example.com/Clanky-v1.2.3.zip");
    expect(parsed.bytes).toBe(archiveBytes.byteLength);
    expect(parsed.signature).toBe(directSig);
  });

  test("validates arm64 Mach-O headers and iOS distribution entitlements", () => {
    expect(() => assertThinArm64MachO(makeMachOHeader(0xfeedfacf, 0x0100000c), "Clanky")).not.toThrow();
    expect(() => assertThinArm64MachO(makeMachOHeader(0xfeedfacf, 0x01000007), "Clanky")).toThrow(/arm64/);
    expect(() => assertThinArm64MachO(makeMachOHeader(0xbebafeca, 0x00000002), "Clanky")).toThrow(/thin 64-bit Mach-O/);
    expect(() => assertThinArm64MachO(new Uint8Array(4), "Clanky")).toThrow(/too small/);

    const entitlements = buildIosDistributionEntitlements("TEAM123456", "com.clanky.app", {
      "application-identifier": "TEAM123456.com.clanky.app",
      "com.apple.developer.team-identifier": "TEAM123456",
      "get-task-allow": false,
      "beta-reports-active": true,
      "keychain-access-groups": ["TEAM123456.*"],
    });
    expect(entitlements).toEqual({
      "application-identifier": "TEAM123456.com.clanky.app",
      "beta-reports-active": true,
      "com.apple.developer.team-identifier": "TEAM123456",
      "get-task-allow": false,
      "keychain-access-groups": ["TEAM123456.com.clanky.app"],
    });

    expect(() => buildIosDistributionEntitlements("TEAM123456", "com.clanky.app", {
      "application-identifier": "TEAM123456.com.other.app",
      "com.apple.developer.team-identifier": "TEAM123456",
      "get-task-allow": false,
      "beta-reports-active": true,
    })).toThrow(/application-identifier/);
  });

  test("uploads IPA chunks via App Store Connect /v1/buildUploads with MD5 commit and retries", async () => {
    const ipaBytes = new Uint8Array(256);
    for (let i = 0; i < ipaBytes.length; i++) ipaBytes[i] = i;
    const expectedMd5 = new Bun.CryptoHasher("md5").update(ipaBytes).digest("hex");

    const receivedChunks: { part: string; body: Uint8Array; auth: string | null; custom: string | null }[] = [];
    let part1Attempts = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const part = url.searchParams.get("part") ?? "";
        if (part === "1") {
          part1Attempts += 1;
          if (part1Attempts === 1) return new Response("transient", { status: 500 });
        }
        const body = new Uint8Array(await req.arrayBuffer());
        receivedChunks.push({
          part,
          body,
          auth: req.headers.get("authorization"),
          custom: req.headers.get("x-amz-part"),
        });
        return new Response(null, { status: 200 });
      },
    });

    try {
      const apiCalls: { path: string; method: string; body: unknown }[] = [];
      let statusPolls = 0;
      const client = {
        async api(path: string, method = "GET", body?: unknown) {
          apiCalls.push({ path, method, body });
          if (path === "/v1/buildUploads" && method === "POST") {
            return { data: { id: "upload-1", type: "buildUploads" } };
          }
          if (path === "/v1/buildUploadFiles" && method === "POST") {
            return {
              data: {
                id: "file-1",
                type: "buildUploadFiles",
                attributes: {
                  uploadOperations: [
                    {
                      method: "PUT",
                      url: `${server.url.origin}/upload?part=2`,
                      offset: 100,
                      length: 156,
                      partNumber: 2,
                      requestHeaders: [{ name: "x-amz-part", value: "two" }],
                    },
                    {
                      method: "PUT",
                      url: `${server.url.origin}/upload?part=1`,
                      offset: 0,
                      length: 100,
                      partNumber: 1,
                      requestHeaders: [{ name: "x-amz-part", value: "one" }],
                    },
                  ],
                },
              },
            };
          }
          if (path === "/v1/buildUploadFiles/file-1" && method === "PATCH") {
            return { data: { id: "file-1", type: "buildUploadFiles" } };
          }
          if (path === "/v1/buildUploads/upload-1" && method === "GET") {
            statusPolls += 1;
            return {
              data: {
                id: "upload-1",
                attributes: {
                  state: { state: statusPolls === 1 ? "AWAITING_UPLOAD" : "PROCESSING" },
                },
              },
            };
          }
          throw new Error(`Unexpected API call: ${method} ${path}`);
        },
        async list() {
          return [];
        },
      };

      const result = await uploadIosIpaToAppStoreConnect({
        client,
        appId: "app-123",
        version: "1.2.3",
        buildNumber: "42",
        ipaPath: "/tmp/Clanky.ipa",
        ipaBytes,
        sleepImpl: async () => {},
      });

      expect(result).toEqual({
        buildUploadId: "upload-1",
        buildUploadFileId: "file-1",
        state: "PROCESSING",
      });
      expect(part1Attempts).toBe(2);
      expect(receivedChunks.map((chunk) => chunk.part)).toEqual(["1", "2"]);
      expect(receivedChunks.every((chunk) => chunk.auth === null)).toBe(true);
      expect(receivedChunks[0]?.custom).toBe("one");
      expect(receivedChunks[1]?.custom).toBe("two");
      expect(receivedChunks[0]?.body).toEqual(ipaBytes.subarray(0, 100));
      expect(receivedChunks[1]?.body).toEqual(ipaBytes.subarray(100));

      const commitCall = apiCalls.find((call) => call.path === "/v1/buildUploadFiles/file-1");
      expect(commitCall?.body).toEqual({
        data: {
          type: "buildUploadFiles",
          id: "file-1",
          attributes: {
            uploaded: true,
            sourceFileChecksums: {
              file: {
                hash: expectedMd5,
                algorithm: "MD5",
              },
            },
          },
        },
      });
    } finally {
      server.stop(true);
    }
  });

  test("extracts OpenSSL 3 PKCS#12 identities to 0600 PEM on Linux and normalizes rcodesign entitlements", async () => {
    expect(normalizeEntitlementsPlist(["<plist>", "</plist>"])).toBe("<plist>\n</plist>");
    expect(normalizeEntitlementsPlist("<plist/>")).toBe("<plist/>");
    expect(normalizeEntitlementsPlist(undefined)).toBe("");

    const work = await mkdtemp(join(tmpdir(), "clanky-p12-test-"));
    const prevCert = process.env["MACOS_SIGNING_CERTIFICATE_BASE64"];
    const prevPass = process.env["MACOS_SIGNING_CERTIFICATE_PASSWORD"];
    try {
      const keyPath = join(work, "key.pem");
      const certPath = join(work, "cert.pem");
      const p12Path = join(work, "id.p12");
      const gen = Bun.spawnSync([
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", keyPath, "-out", certPath, "-days", "1",
        "-subj", "/CN=Developer ID Application: Clanky Test (TEAM123456)/OU=TEAM123456",
      ], { stdout: "pipe", stderr: "pipe" });
      expect(gen.exitCode).toBe(0);
      const exportP12 = Bun.spawnSync([
        "openssl", "pkcs12", "-export",
        "-inkey", keyPath, "-in", certPath, "-out", p12Path,
        "-passout", "pass:test-p12-secret",
      ], { stdout: "pipe", stderr: "pipe" });
      expect(exportP12.exitCode).toBe(0);

      process.env["MACOS_SIGNING_CERTIFICATE_BASE64"] = (await readFile(p12Path)).toString("base64");
      process.env["MACOS_SIGNING_CERTIFICATE_PASSWORD"] = "test-p12-secret";

      const cmds = createAppleDistributionCommands();
      const identity = await cmds.prepareLinuxIdentity(work, "MACOS", "Developer ID Application:");
      expect(identity.teamId).toBe("TEAM123456");
      expect(identity.sha1).toMatch(/^[A-F0-9]{40}$/);
      expect((await stat(identity.pemPath)).mode & 0o777).toBe(0o600);
      await expect(cmds.prepareLinuxIdentity(work, "MACOS", "Apple Distribution:")).rejects.toThrow(/Apple Distribution:/);
    } finally {
      if (prevCert === undefined) delete process.env["MACOS_SIGNING_CERTIFICATE_BASE64"];
      else process.env["MACOS_SIGNING_CERTIFICATE_BASE64"] = prevCert;
      if (prevPass === undefined) delete process.env["MACOS_SIGNING_CERTIFICATE_PASSWORD"];
      else process.env["MACOS_SIGNING_CERTIFICATE_PASSWORD"] = prevPass;
      await rm(work, { recursive: true, force: true });
    }
  });

  test("selectPromotableTestFlightBuild picks highest numeric build and rejects ineligible states", async () => {
    const makeClient = (builds: Array<{
      id: string;
      version: string;
      processingState: "PROCESSING" | "VALID" | "FAILED" | "INVALID";
      buildAudienceType: "INTERNAL_ONLY" | "APP_STORE_ELIGIBLE" | null;
      usesNonExemptEncryption: boolean | null;
      expired: boolean;
    }>) => ({
      async api(path: string) {
        if (path.endsWith("/preReleaseVersion")) {
          return { data: { id: "prv-1", attributes: { version: "26.12.2", platform: "IOS" } } };
        }
        throw new Error(`Unexpected API call: ${path}`);
      },
      async list<T>(path: string): Promise<T[]> {
        if (path === "/v1/builds") {
          return builds.map((b) => ({
            id: b.id,
            attributes: {
              version: b.version,
              processingState: b.processingState,
              buildAudienceType: b.buildAudienceType,
              usesNonExemptEncryption: b.usesNonExemptEncryption,
              expired: b.expired,
            },
          })) as unknown as T[];
        }
        return [];
      },
    });

    const selected = await selectPromotableTestFlightBuild(makeClient([
      { id: "b-2", version: "2", processingState: "VALID", buildAudienceType: "APP_STORE_ELIGIBLE", usesNonExemptEncryption: false, expired: false },
      { id: "b-10", version: "10", processingState: "VALID", buildAudienceType: "APP_STORE_ELIGIBLE", usesNonExemptEncryption: false, expired: false },
    ]), "app-1", "26.12.2");
    expect(selected).toEqual({
      buildId: "b-10",
      buildNumber: "10",
      buildAudienceType: "APP_STORE_ELIGIBLE",
      processingState: "VALID",
    });

    await expect(selectPromotableTestFlightBuild(makeClient([
      { id: "b-1", version: "1", processingState: "VALID", buildAudienceType: "INTERNAL_ONLY", usesNonExemptEncryption: false, expired: false },
    ]), "app-1", "26.12.2")).rejects.toThrow(/INTERNAL_ONLY/);

    await expect(selectPromotableTestFlightBuild(makeClient([
      { id: "b-1", version: "1", processingState: "VALID", buildAudienceType: "APP_STORE_ELIGIBLE", usesNonExemptEncryption: false, expired: false },
      { id: "b-2", version: "2", processingState: "PROCESSING", buildAudienceType: "APP_STORE_ELIGIBLE", usesNonExemptEncryption: false, expired: false },
    ]), "app-1", "26.12.2")).rejects.toThrow(/still processing/);

    await expect(selectPromotableTestFlightBuild(makeClient([
      { id: "b-1", version: "1", processingState: "VALID", buildAudienceType: "APP_STORE_ELIGIBLE", usesNonExemptEncryption: false, expired: true },
    ]), "app-1", "26.12.2")).rejects.toThrow(/expired/);

    await expect(selectPromotableTestFlightBuild(makeClient([]), "app-1", "26.12.2")).rejects.toThrow(/No TestFlight build/);
  });

  test("stageAppStoreVersion creates, renumbers editable drafts, skips during active review, and syncs TestFlight notes", async () => {
    type VersionRow = {
      id: string;
      attributes: {
        platform: "IOS";
        versionString: string;
        appVersionState: string;
        copyright: string | null;
        releaseType: string;
      };
      linkedBuildId: string | null;
      whatsNew: string | null;
    };

    const makeMockStore = (initial: {
      versions: VersionRow[];
      activeReviews?: Array<{ id: string; state: string }>;
      includeIpadScreenshots?: boolean;
    }) => {
      const versions = initial.versions.map((v) => ({ ...v, attributes: { ...v.attributes } }));
      const activeReviews = initial.activeReviews ?? [];
      const includeIpad = initial.includeIpadScreenshots ?? true;
      const betaLocalizations: Array<{ id: string; locale: string; whatsNew: string | null }> = [];
      const mutations: Array<{ method: string; path: string; body: unknown }> = [];
      let nextVersionId = 100;
      let nextSubId = 200;
      const submissions = new Map<string, { id: string; state: string; submittedDate: string | null; itemVersionId: string | null }>();

      const client = {
        async api(path: string, method = "GET", body?: unknown) {
          if (method !== "GET") mutations.push({ method, path, body });
          if (path === "/v1/apps/app-1" && method === "GET") {
            return { data: { id: "app-1", attributes: { primaryLocale: "en-US" } } };
          }
          if (path.endsWith("/preReleaseVersion") && method === "GET") {
            return { data: { id: "prv-1", attributes: { version: "26.12.2", platform: "IOS" } } };
          }
          if (path === "/v1/appStoreVersions" && method === "POST") {
            const payload = body as { data: { attributes: { versionString: string; copyright: string; releaseType: string } } };
            const created: VersionRow = {
              id: `ver-${++nextVersionId}`,
              attributes: {
                platform: "IOS",
                versionString: payload.data.attributes.versionString,
                appVersionState: "PREPARE_FOR_SUBMISSION",
                copyright: payload.data.attributes.copyright,
                releaseType: payload.data.attributes.releaseType,
              },
              linkedBuildId: null,
              whatsNew: null,
            };
            versions.push(created);
            return { data: { id: created.id, attributes: created.attributes } };
          }
          const verMatch = path.match(/^\/v1\/appStoreVersions\/([^/]+)$/);
          if (verMatch) {
            const row = versions.find((v) => v.id === verMatch[1]);
            if (!row) throw new Error(`Unknown version ${verMatch[1]}`);
            if (method === "PATCH") {
              const payload = body as {
                data: {
                  attributes?: { versionString?: string; releaseType?: string };
                  relationships?: { build?: { data: { id: string } } };
                };
              };
              if (payload.data.attributes?.versionString) row.attributes.versionString = payload.data.attributes.versionString;
              if (payload.data.attributes?.releaseType) row.attributes.releaseType = payload.data.attributes.releaseType;
              if (payload.data.relationships?.build?.data.id) row.linkedBuildId = payload.data.relationships.build.data.id;
            }
            return { data: { id: row.id, attributes: row.attributes } };
          }
          const relBuildMatch = path.match(/^\/v1\/appStoreVersions\/([^/]+)\/relationships\/build$/);
          if (relBuildMatch && method === "GET") {
            const row = versions.find((v) => v.id === relBuildMatch[1]);
            return { data: { id: row?.linkedBuildId ?? "" } };
          }
          const reviewDetailMatch = path.match(/^\/v1\/appStoreVersions\/([^/]+)\/appStoreReviewDetail$/);
          if (reviewDetailMatch && method === "GET") {
            return {
              data: {
                id: "rd-1",
                attributes: {
                  contactFirstName: "Test",
                  contactLastName: "User",
                  contactEmail: "test@example.com",
                  contactPhone: "+15551234567",
                  notes: "Demo mode instructions",
                  demoAccountRequired: false,
                },
              },
            };
          }
          const locMatch = path.match(/^\/v1\/appStoreVersionLocalizations\/loc-([^/]+)$/);
          if (locMatch && method === "PATCH") {
            const row = versions.find((v) => v.id === locMatch[1]);
            if (!row) throw new Error(`Unknown localization ${locMatch[1]}`);
            const payload = body as { data: { attributes: { whatsNew: string } } };
            row.whatsNew = payload.data.attributes.whatsNew;
            return {
              data: {
                id: `loc-${row.id}`,
                attributes: {
                  locale: "en-US",
                  description: "App description",
                  keywords: "coding,agents",
                  supportUrl: "https://example.com/support",
                  whatsNew: row.whatsNew,
                },
              },
            };
          }
          if (path === "/v1/betaBuildLocalizations" && method === "POST") {
            const payload = body as { data: { attributes: { locale: string; whatsNew: string } } };
            const item = { id: "bbl-1", locale: payload.data.attributes.locale, whatsNew: payload.data.attributes.whatsNew };
            betaLocalizations.push(item);
            return { data: { id: item.id, attributes: { locale: item.locale, whatsNew: item.whatsNew } } };
          }
          if (path === "/v1/reviewSubmissions" && method === "POST") {
            const id = `sub-${++nextSubId}`;
            const sub = { id, state: "READY_FOR_REVIEW", submittedDate: null, itemVersionId: null };
            submissions.set(id, sub);
            return { data: { id, attributes: { state: sub.state, submittedDate: null } } };
          }
          if (path === "/v1/reviewSubmissionItems" && method === "POST") {
            const payload = body as {
              data: { relationships: { reviewSubmission: { data: { id: string } }; appStoreVersion: { data: { id: string } } } };
            };
            const sub = submissions.get(payload.data.relationships.reviewSubmission.data.id)!;
            sub.itemVersionId = payload.data.relationships.appStoreVersion.data.id;
            return { data: { id: "rsi-1" } };
          }
          const subMatch = path.match(/^\/v1\/reviewSubmissions\/([^/]+)$/);
          if (subMatch) {
            const sub = submissions.get(subMatch[1]!)!;
            if (method === "PATCH") {
              sub.state = "WAITING_FOR_REVIEW";
              sub.submittedDate = "2026-12-30T17:00:00Z";
            }
            return { data: { id: sub.id, attributes: { state: sub.state, submittedDate: sub.submittedDate } } };
          }
          throw new Error(`Unexpected API call: ${method} ${path}`);
        },
        async list<T>(path: string, _schema: unknown, filters: Record<string, string> = {}): Promise<T[]> {
          if (path === "/v1/reviewSubmissions") {
            return activeReviews.map((r) => ({ id: r.id, attributes: { state: r.state } })) as unknown as T[];
          }
          if (path === "/v1/apps/app-1/appStoreVersions") {
            let rows = versions;
            if (filters["filter[versionString]"]) {
              rows = rows.filter((v) => v.attributes.versionString === filters["filter[versionString]"]);
            }
            if (filters["filter[appVersionState]"]) {
              const wanted = new Set(filters["filter[appVersionState]"].split(","));
              rows = rows.filter((v) => wanted.has(v.attributes.appVersionState));
            }
            return rows.map((v) => ({ id: v.id, attributes: v.attributes })) as unknown as T[];
          }
          const locsMatch = path.match(/^\/v1\/appStoreVersions\/([^/]+)\/appStoreVersionLocalizations$/);
          if (locsMatch) {
            const row = versions.find((v) => v.id === locsMatch[1])!;
            return [{
              id: `loc-${row.id}`,
              attributes: {
                locale: "en-US",
                description: "App description",
                keywords: "coding,agents",
                supportUrl: "https://example.com/support",
                whatsNew: row.whatsNew,
              },
            }] as unknown as T[];
          }
          if (path.endsWith("/appScreenshotSets")) {
            return [
              { id: "set-iphone", attributes: { screenshotDisplayType: "APP_IPHONE_67" } },
              ...(includeIpad ? [{ id: "set-ipad", attributes: { screenshotDisplayType: "APP_IPAD_PRO_3GEN_129" } }] : []),
            ] as unknown as T[];
          }
          if (path.endsWith("/appScreenshots")) {
            return [{ id: "img-1", attributes: { assetDeliveryState: { state: "COMPLETE" } } }] as unknown as T[];
          }
          if (path.endsWith("/betaBuildLocalizations")) {
            return betaLocalizations.map((b) => ({ id: b.id, attributes: { locale: b.locale, whatsNew: b.whatsNew } })) as unknown as T[];
          }
          if (path === "/v1/builds") {
            return [{
              id: "build-2",
              attributes: {
                version: "2",
                processingState: "VALID",
                buildAudienceType: "APP_STORE_ELIGIBLE",
                usesNonExemptEncryption: false,
                expired: false,
              },
            }] as unknown as T[];
          }
          const itemsMatch = path.match(/^\/v1\/reviewSubmissions\/([^/]+)\/items$/);
          if (itemsMatch) {
            const sub = submissions.get(itemsMatch[1]!)!;
            return [{
              id: "rsi-1",
              relationships: { appStoreVersion: { data: sub.itemVersionId ? { id: sub.itemVersionId } : null } },
            }] as unknown as T[];
          }
          throw new Error(`Unexpected list call: ${path}`);
        },
      };

      return { client, versions, betaLocalizations, mutations };
    };

    const notes1 = formatAppStoreReleaseNotes("Improved chat performance on iPhone and iPad.");
    const notes2 = formatAppStoreReleaseNotes("Improved chat performance and fixed reconnects.");

    // 1. Create a new pre-staged draft from a distributed version and sync TestFlight notes.
    const createdStore = makeMockStore({
      versions: [{
        id: "ver-0",
        attributes: { platform: "IOS", versionString: "26.12.0", appVersionState: "READY_FOR_DISTRIBUTION", copyright: "2026 Clanky", releaseType: "AFTER_APPROVAL" },
        linkedBuildId: "build-0",
        whatsNew: "Initial release",
      }],
    });
    const notesSync = await syncTestFlightReleaseNotes(createdStore.client, "app-1", "build-1", notes1);
    expect(notesSync).toEqual({ synced: true, locale: "en-US", localizationId: "bbl-1" });
    const stage1 = await stageAppStoreVersion(createdStore.client, "app-1", "26.12.1", notes1, "build-1");
    expect(stage1).toEqual({ status: "ready", appStoreVersionId: "ver-101", releaseType: "AFTER_APPROVAL" });
    expect(createdStore.versions.find((v) => v.id === "ver-101")?.linkedBuildId).toBe("build-1");

    // 2. Sequential TestFlight release renumbers an unsubmitted PREPARE_FOR_SUBMISSION draft atomically.
    const stage2 = await stageAppStoreVersion(createdStore.client, "app-1", "26.12.2", notes2, "build-2");
    expect(stage2).toEqual({ status: "ready", appStoreVersionId: "ver-101", releaseType: "AFTER_APPROVAL" });
    const renumbered = createdStore.versions.find((v) => v.id === "ver-101")!;
    expect(renumbered.attributes.versionString).toBe("26.12.2");
    expect(renumbered.whatsNew).toBe("Improved chat performance and fixed reconnects.");
    expect(renumbered.linkedBuildId).toBe("build-2");

    // 3. Promoting the pre-staged build preserves manual What's New edits and submits to App Review.
    renumbered.whatsNew = "Manually refined What's New in App Store Connect.";
    const promoted = await promoteTestFlightBuild(createdStore.client, {
      appId: "app-1",
      bundleId: "com.clanky.app",
      releaseTag: "v26.12.2",
      version: "26.12.2",
      sourceRevision: "a".repeat(40),
      releaseNotes: notes2,
      sleepImpl: async () => {},
    });
    expect(promoted).toEqual({
      appId: "app-1",
      bundleId: "com.clanky.app",
      releaseTag: "v26.12.2",
      version: "26.12.2",
      frontendVersion: "26.12.2",
      buildNumber: "2",
      buildId: "build-2",
      sourceRevision: "a".repeat(40),
      internalOnly: false,
      buildAudienceType: "APP_STORE_ELIGIBLE",
      processingState: "VALID",
      appStoreVersionId: "ver-101",
      reviewSubmissionId: "sub-201",
      reviewState: "WAITING_FOR_REVIEW",
      releaseType: "AFTER_APPROVAL",
    });
    expect(renumbered.whatsNew).toBe("Manually refined What's New in App Store Connect.");

    // 4. Active review skips pre-staging cleanly without mutating versions.
    const activeReviewStore = makeMockStore({
      versions: [{
        id: "ver-0",
        attributes: { platform: "IOS", versionString: "26.12.0", appVersionState: "READY_FOR_DISTRIBUTION", copyright: "2026 Clanky", releaseType: "AFTER_APPROVAL" },
        linkedBuildId: "build-0",
        whatsNew: "Initial release",
      }],
      activeReviews: [{ id: "sub-active", state: "WAITING_FOR_REVIEW" }],
    });
    const skipped = await stageAppStoreVersion(activeReviewStore.client, "app-1", "26.12.2", notes2, "build-2");
    expect(skipped.status).toBe("skipped");
    if (skipped.status === "skipped") expect(skipped.reason).toContain("sub-active");
    expect(activeReviewStore.mutations).toHaveLength(0);

    // 5. Incomplete screenshots still attach the build and report needs_attention.
    const missingMediaStore = makeMockStore({
      versions: [{
        id: "ver-0",
        attributes: { platform: "IOS", versionString: "26.12.0", appVersionState: "READY_FOR_DISTRIBUTION", copyright: "2026 Clanky", releaseType: "AFTER_APPROVAL" },
        linkedBuildId: "build-0",
        whatsNew: "Initial release",
      }],
      includeIpadScreenshots: false,
    });
    const needsAttention = await stageAppStoreVersion(missingMediaStore.client, "app-1", "26.12.1", notes1, "build-1");
    expect(needsAttention.status).toBe("needs_attention");
    if (needsAttention.status === "needs_attention") {
      expect(needsAttention.appStoreVersionId).toBe("ver-101");
      expect(needsAttention.reason).toContain("iPhone and iPad");
    }
    expect(missingMediaStore.versions.find((v) => v.id === "ver-101")?.linkedBuildId).toBe("build-1");
  });

  test("auto-detects GitHub build scope from desktop-impacting paths, aligned metadata, and safe fallbacks", () => {
    // Desktop-impacting paths trigger full.
    for (const path of [
      "native/macOS/AppUpdater.swift",
      "native/Shared/FrontendAligner.swift",
      "native/linux/src/main.rs",
      "native/Configuration/macOS.plist",
      "native/Configuration/sparkle.json",
      "native/Configuration/apple-linux-toolchain.json",
      "native/Clanky.xcodeproj/project.pbxproj",
      ".devcontainer/install-apple-toolchain.sh",
      ".github/workflows/binary-release.yml",
      "scripts/build-apple.ts",
      "scripts/build-linux-desktop.ts",
      "scripts/macos-build-uuid.py",
      "scripts/publish-linux-desktop.ts",
      "src/pages-site.ts",
      "src/favicon.svg",
      "src/frontend-package.ts",
      "src/build-pages.ts",
      "assets/privacy/index.html",
    ]) {
      expect(isDesktopImpactingPath(path)).toBe(true);
    }

    // Server, CLI, web UI, docs, and strictly iOS-only paths stay core.
    for (const path of [
      "src/api/chats/crud.ts",
      "src/core/chat-manager.ts",
      "src/components/ChatDetails.tsx",
      "src/platform/web/frontend-alignment.ts",
      "docs/binary-updates.md",
      "Dockerfile",
      "native/Configuration/iOS.plist",
      "native/Configuration/ios-assets/Assets.car",
      "native/Clanky.xcodeproj/xcshareddata/xcschemes/Clanky-iOS.xcscheme",
      "native/Shared/Assets.xcassets/AppIcon.appiconset/ios-1024.png",
      "scripts/ios-testflight.ts",
      ".github/workflows/ios-distribution.yml",
    ]) {
      expect(isDesktopImpactingPath(path)).toBe(false);
    }

    // Base revision resolution requires aligned macOS and Linux desktop assets.
    const baseRev = "0".repeat(40);
    const targetRev = "1".repeat(40);
    const macMeta = {
      schemaVersion: 1,
      channel: "latest",
      version: "26.12.24-31-16-39-0000000",
      revision: baseRev,
      archive: "Clanky-v26.12.24-31-16-39-0000000-macos-arm64-notarized.zip",
    };
    const linuxFeed = {
      version: "26.12.24-main-31-16-39-0000000+build.647",
      platforms: {
        "linux-x86_64": {
          url: "https://github.com/pablozaiden/clanky/releases/download/latest/Clanky-v26.12.24-31-16-39-0000000-linux-x64.AppImage",
        },
        "linux-aarch64": {
          url: "https://github.com/pablozaiden/clanky/releases/download/latest/Clanky-v26.12.24-31-16-39-0000000-linux-arm64.AppImage",
        },
      },
    };
    const fullAssets = [
      macMeta.archive,
      "Clanky-v26.12.24-31-16-39-0000000-linux-x64.AppImage",
      "Clanky-v26.12.24-31-16-39-0000000-linux-arm64.AppImage",
    ];
    expect(resolveDesktopBaseRevision({
      macMetadataRaw: macMeta,
      linuxFeedRaw: linuxFeed,
      assetNames: fullAssets,
    })).toEqual({ revision: baseRev });

    const outOfSync = resolveDesktopBaseRevision({
      macMetadataRaw: macMeta,
      linuxFeedRaw: { ...linuxFeed, version: "26.12.23-main-30-10-00-fffffff+build.640" },
      assetNames: fullAssets,
    });
    expect("fallbackReason" in outOfSync && outOfSync.fallbackReason).toContain("out of sync");

    const missingAppImage = resolveDesktopBaseRevision({
      macMetadataRaw: macMeta,
      linuxFeedRaw: linuxFeed,
      assetNames: [macMeta.archive, "Clanky-v26.12.24-31-16-39-0000000-linux-x64.AppImage"],
    });
    expect("fallbackReason" in missingAppImage && missingAppImage.fallbackReason).toContain("incomplete");

    // Diff decisions handle core diffs, renames, non-ancestor history, and 300-file truncation.
    expect(decideBuildScopeFromCompare({
      baseRevision: baseRev,
      targetRevision: baseRev,
      status: "identical",
      files: [],
    }).scope).toBe("core");

    expect(decideBuildScopeFromCompare({
      baseRevision: baseRev,
      targetRevision: targetRev,
      status: "ahead",
      files: [
        { filename: "src/api/chats/crud.ts" },
        { filename: "native/Configuration/iOS.plist" },
      ],
    }).scope).toBe("core");

    const renamedOut = decideBuildScopeFromCompare({
      baseRevision: baseRev,
      targetRevision: targetRev,
      status: "ahead",
      files: [{ filename: "docs/moved.txt", previous_filename: "native/macOS/AppUpdater.swift" }],
    });
    expect(renamedOut.scope).toBe("full");
    expect(renamedOut.matchedFiles).toEqual(["native/macOS/AppUpdater.swift"]);

    expect(decideBuildScopeFromCompare({
      baseRevision: baseRev,
      targetRevision: targetRev,
      status: "diverged",
      files: [{ filename: "docs/README.md" }],
    }).scope).toBe("full");

    expect(decideBuildScopeFromCompare({
      baseRevision: baseRev,
      targetRevision: targetRev,
      status: "ahead",
      files: Array.from({ length: GITHUB_COMPARE_FILE_LIMIT }, (_, index) => ({
        filename: `src/core/file-${index}.ts`,
      })),
    }).scope).toBe("full");

    // CLI scope argument defaults to auto and supports manual overrides.
    expect(parseBuildGithubScopeArg([])).toBe("auto");
    expect(parseBuildGithubScopeArg(["auto"])).toBe("auto");
    expect(parseBuildGithubScopeArg(["CORE"])).toBe("core");
    expect(parseBuildGithubScopeArg(["full"])).toBe("full");
    expect(() => parseBuildGithubScopeArg(["invalid"])).toThrow(/Invalid build scope/);
    expect(() => parseBuildGithubScopeArg(["core", "full"])).toThrow(/Usage:/);

    // Release main-publication reuse classifies explicit full/core runs and auto runs via jobs.
    expect(classifyMainPublicationRun({
      display_title: "Manual build of main (full)",
      status: "completed",
      conclusion: "success",
    })).toBe("full");
    expect(classifyMainPublicationRun({
      display_title: "Manual build of main (core)",
      status: "completed",
      conclusion: "success",
    })).toBe("core");
    expect(classifyMainPublicationRun({
      display_title: "Manual build of main (auto)",
      status: "completed",
      conclusion: "success",
    }, [
      { name: "Build macOS app", status: "completed", conclusion: "success" },
      { name: "Publish macOS app assets", status: "completed", conclusion: "success" },
      { name: "Publish Linux desktop assets", status: "completed", conclusion: "success" },
    ])).toBe("full");
    expect(classifyMainPublicationRun({
      display_title: "Manual build of main (auto)",
      status: "completed",
      conclusion: "success",
    }, [
      { name: "Build macOS app", status: "completed", conclusion: "skipped" },
      { name: "Publish macOS app assets", status: "completed", conclusion: "skipped" },
      { name: "Publish Linux desktop assets", status: "completed", conclusion: "skipped" },
    ])).toBe("core");
    expect(classifyMainPublicationRun({
      display_title: "Manual build of main (auto)",
      status: "completed",
      conclusion: "failure",
    }, [
      { name: "Build macOS app", status: "completed", conclusion: "failure" },
      { name: "Publish macOS app assets", status: "completed", conclusion: "skipped" },
      { name: "Publish Linux desktop assets", status: "completed", conclusion: "skipped" },
    ])).toBe("full");
    expect(classifyMainPublicationRun({
      display_title: "Manual build of main (auto)",
      status: "completed",
      conclusion: "failure",
    }, [
      { name: "metadata", status: "completed", conclusion: "success" },
      { name: "Build macOS app", status: "completed", conclusion: "skipped" },
      { name: "Publish macOS app assets", status: "completed", conclusion: "skipped" },
      { name: "Publish Linux desktop assets", status: "completed", conclusion: "skipped" },
    ])).toBe("core");
    expect(classifyMainPublicationRun({
      display_title: "Manual build of main (auto)",
      status: "completed",
      conclusion: "failure",
    }, [
      { name: "metadata", status: "completed", conclusion: "failure" },
      { name: "Build macOS app", status: "completed", conclusion: "skipped" },
      { name: "Publish macOS app assets", status: "completed", conclusion: "skipped" },
      { name: "Publish Linux desktop assets", status: "completed", conclusion: "skipped" },
    ])).toBe("full");
    expect(classifyMainPublicationRun({
      display_title: "Manual build of main (auto)",
      status: "in_progress",
      conclusion: null,
    }, [
      { name: "metadata", status: "completed", conclusion: "success" },
      { name: "Build macOS app", status: "completed", conclusion: "skipped" },
    ])).toBe("core");
    expect(classifyMainPublicationRun({
      display_title: "Manual build of main (auto)",
      status: "in_progress",
      conclusion: null,
    }, [
      { name: "Build macOS app", status: "in_progress", conclusion: null },
    ])).toBe("pending-auto");
  });
});
