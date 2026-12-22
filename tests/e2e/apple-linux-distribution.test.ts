import { describe, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAppleDistributionCommands,
  findAppleLeafSigningCertificate,
  normalizeEntitlementsPlist,
} from "../../scripts/apple-distribution";
import {
  assertThinArm64MachO,
  buildIosDistributionEntitlements,
  uploadIosIpaToAppStoreConnect,
} from "../../scripts/ios-build-upload";
import { buildAppcastXml, signSparkleArchive } from "../../scripts/macos-appcast";
import { readAppcast } from "../../scripts/macos-update-metadata";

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
    const spki = publicKey.export({ format: "der", type: "spki" });
    const rawPublicKey = spki.subarray(spki.length - 32).toString("base64");

    const archiveBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8]);
    const directSig = signSparkleArchive(archiveBytes, rawSeed.toString("base64"));
    expect(verify(null, archiveBytes, publicKey, Buffer.from(directSig, "base64"))).toBe(true);

    const xml = buildAppcastXml({
      channel: "stable",
      shortVersion: "1.2.3",
      buildNumber: "1.2.3",
      minimumSystemVersion: "15.0",
      downloadUrl: "https://example.com/Clanky-v1.2.3.zip",
      archiveBytes,
      privateKeyBase64: rawSeed.toString("base64"),
      pubDate: new Date("2026-01-01T00:00:00Z"),
    });
    expect(xml).toContain(`sparkle:edSignature="${directSig}"`);
    expect(xml).toContain("<sparkle:version>1.2.3</sparkle:version>");

    const parsed = readAppcast(xml);
    expect(parsed.channel).toBe("stable");
    expect(parsed.buildNumber).toBe("1.2.3");
    expect(parsed.url).toBe("https://example.com/Clanky-v1.2.3.zip");
    expect(parsed.bytes).toBe(archiveBytes.byteLength);
    expect(parsed.signature).toBe(directSig);

    const reloadedKey = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(rawPublicKey, "base64")]),
      format: "der",
      type: "spki",
    });
    expect(verify(null, archiveBytes, reloadedKey, Buffer.from(parsed.signature!, "base64"))).toBe(true);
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
      const reassembled = new Uint8Array(256);
      reassembled.set(receivedChunks[0]!.body, 0);
      reassembled.set(receivedChunks[1]!.body, 100);
      expect(Buffer.from(reassembled).equals(Buffer.from(ipaBytes))).toBe(true);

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

  test("locates Apple leaf signing certificates regardless of CMS chain ordering", () => {
    const chain = [
      { subject: "CN=Apple Root CA", is_apple_root_ca: true, is_apple_intermediate_ca: false, chains_to_apple_root_ca: true },
      { subject: "CN=Developer ID Certification Authority", is_apple_root_ca: false, is_apple_intermediate_ca: true, chains_to_apple_root_ca: true },
      {
        subject: "CN=Developer ID Application: Clanky (TEAM123456), OU=TEAM123456",
        apple_team_id: "TEAM123456",
        is_apple_root_ca: false,
        is_apple_intermediate_ca: false,
        chains_to_apple_root_ca: true,
      },
    ];
    expect(findAppleLeafSigningCertificate(chain, "Developer ID Application:", "TEAM123456")?.apple_team_id).toBe("TEAM123456");
    expect(findAppleLeafSigningCertificate(chain, "Developer ID Application:", "OTHER99999")).toBeUndefined();
    expect(findAppleLeafSigningCertificate(chain, "Apple Distribution:", "TEAM123456")).toBeUndefined();
    expect(findAppleLeafSigningCertificate([
      { ...chain[2]!, chains_to_apple_root_ca: false },
    ], "Developer ID Application:", "TEAM123456")).toBeUndefined();
  });
});
