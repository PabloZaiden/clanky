import { randomBytes, X509Certificate } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { importPKCS8, SignJWT } from "jose";
import { z } from "zod";

export type RcodesignCmsCertificate = {
  subject?: string;
  apple_team_id?: string;
  is_apple_root_ca?: boolean;
  is_apple_intermediate_ca?: boolean;
  chains_to_apple_root_ca?: boolean;
};

export type RcodesignSignatureEntry = {
  path?: string;
  sub_path?: string;
  entity?: {
    mach_o?: {
      signature?: {
        blobs?: Array<{ slot?: string; sha256?: string }>;
        code_directory?: {
          flags?: string;
          identifier?: string;
          team_name?: string;
        };
        entitlements_plist?: string | string[] | null;
        cms?: {
          certificates?: RcodesignCmsCertificate[];
          signers?: Array<{
            signature_verifies?: boolean;
            time_stamp_token?: unknown;
          }>;
        };
      };
    };
  };
};

export function findAppleLeafSigningCertificate(
  certificates: RcodesignCmsCertificate[] | undefined,
  expectedCommonNamePrefix: "Developer ID Application:" | "Apple Distribution:",
  expectedTeamId: string,
): RcodesignCmsCertificate | undefined {
  return certificates?.find((cert) =>
    !cert.is_apple_root_ca
    && !cert.is_apple_intermediate_ca
    && cert.chains_to_apple_root_ca === true
    && cert.subject?.includes(expectedCommonNamePrefix)
    && cert.apple_team_id === expectedTeamId,
  );
}

export type LinuxSigningIdentity = {
  pemPath: string;
  sha1: string;
  teamId: string;
  commonName: string;
};

function parseDistinguishedNameField(subject: string, key: string): string | undefined {
  for (const line of subject.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx !== -1 && line.slice(0, idx).trim() === key) {
      return line.slice(idx + 1).trim();
    }
  }
  return undefined;
}

export function normalizeEntitlementsPlist(value: string | string[] | null | undefined): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join("\n");
  return "";
}

export async function createAppStoreConnectClient(
  keyId: string, issuer: string, privateKey: string,
  redactions: { redact(value: string): void; safe(value: string): string },
) {
  if (!validAppleApiIdentifiers(keyId, issuer)) throw new Error("Invalid App Store Connect API key/issuer identifiers.");
  const key = await importPKCS8(privateKey, "ES256");
  const origin = "https://api.appstoreconnect.apple.com";
  async function api(path: string, method = "GET", data?: unknown): Promise<unknown> {
    const url = new URL(path, origin);
    if (url.origin !== origin || !url.pathname.startsWith("/v1/")) {
      throw new Error("Unexpected App Store Connect pagination URL.");
    }
    const token = await new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: keyId, typ: "JWT" })
      .setIssuer(issuer).setAudience("appstoreconnect-v1").setIssuedAt().setExpirationTime("10m").sign(key);
    redactions.redact(token);
    const response = await fetch(url, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
      redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`App Store Connect ${method} ${url.pathname} failed (${response.status}): ${redactions.safe(text).slice(0, 4000)}`);
    }
    if (!text && method === "GET") throw new Error(`Empty App Store Connect response: ${url.pathname}.`);
    return text ? JSON.parse(text) : null;
  }
  async function list<T>(path: string, schema: z.ZodType<T>, filters: Record<string, string> = {}): Promise<T[]> {
    const rows: T[] = [];
    const seen = new Set<string>();
    let next: string | null = `${path}?${new URLSearchParams({ ...filters, limit: "200" })}`;
    while (next) {
      if (seen.has(next)) throw new Error("Repeated App Store Connect pagination URL.");
      seen.add(next);
      const page = z.object({
        data: z.array(schema), links: z.object({ next: z.string().nullable().optional() }),
      }).parse(await api(next));
      rows.push(...page.data);
      next = page.links.next ?? null;
    }
    return rows;
  }
  return { api, list };
}

export type AppStoreConnectClient = Awaited<ReturnType<typeof createAppStoreConnectClient>>;

export function validAppleApiIdentifiers(keyId: string, issuer: string): boolean {
  return /^[A-Z0-9]{10}$/.test(keyId) && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(issuer);
}

export function createAppleDistributionCommands() {
  const redactions: string[] = [];
  function redact(value: string) {
    redactions.push(value);
  }
  function secret(name: string, preserveWhitespace = false): string {
    const raw = process.env[name];
    const value = preserveWhitespace ? raw : raw?.trim();
    if (!value) throw new Error(`Missing ${name}.`);
    redact(value);
    return value;
  }
  function safe(text: string): string {
    return redactions.reduce((result, value) => result.replaceAll(value, "[redacted]"), text);
  }
  async function execute(cmd: [string, ...string[]], env?: NodeJS.ProcessEnv) {
    const child = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { stdout, stderr, code };
  }
  async function run(cmd: [string, ...string[]], stdoutOnly = false, env?: NodeJS.ProcessEnv): Promise<string> {
    const result = await execute(cmd, env);
    if (result.code !== 0) {
      throw new Error(`${basename(cmd[0])} failed (${result.code}): ${safe(result.stderr)}`);
    }
    return stdoutOnly ? result.stdout : result.stdout + result.stderr;
  }
  async function importIdentity(keychain: string, prefix: "MACOS" | "IOS") {
    const encoded = secret(`${prefix}_SIGNING_CERTIFICATE_BASE64`).replace(/\s/g, "");
    const certificate = Buffer.from(encoded, "base64");
    if (!certificate.length || certificate.toString("base64") !== encoded) {
      throw new Error("Invalid signing certificate Base64.");
    }
    const password = secret(`${prefix}_SIGNING_CERTIFICATE_PASSWORD`, true);
    const keychainPassword = randomBytes(32).toString("hex");
    redact(keychainPassword);
    const certificatePath = join(dirname(keychain), "signing.p12");
    await writeFile(certificatePath, certificate, { mode: 0o600 });
    await run(["security", "create-keychain", "-p", keychainPassword, keychain]);
    await run(["security", "set-keychain-settings", "-lut", "21600", keychain]);
    await run(["security", "unlock-keychain", "-p", keychainPassword, keychain]);
    await run(["security", "import", certificatePath, "-k", keychain, "-P", password, "-T", "/usr/bin/codesign"]);
    await run(["security", "set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", keychainPassword, keychain]);
  }
  async function prepareLinuxIdentity(
    workDir: string,
    prefix: "MACOS" | "IOS",
    expectedCommonNamePrefix: "Developer ID Application:" | "Apple Distribution:",
  ): Promise<LinuxSigningIdentity> {
    const encoded = secret(`${prefix}_SIGNING_CERTIFICATE_BASE64`).replace(/\s/g, "");
    const certificate = Buffer.from(encoded, "base64");
    if (!certificate.length || certificate.toString("base64") !== encoded) {
      throw new Error("Invalid signing certificate Base64.");
    }
    const password = secret(`${prefix}_SIGNING_CERTIFICATE_PASSWORD`, true);
    const p12Path = join(workDir, "signing.p12");
    const passwordPath = join(workDir, "signing-p12.pass");
    await writeFile(p12Path, certificate, { mode: 0o600 });
    await writeFile(passwordPath, password, { mode: 0o600 });
    let pemResult = await execute([
      "openssl", "pkcs12", "-in", p12Path, "-clcerts", "-nokeys", "-passin", `file:${passwordPath}`,
    ]);
    let useLegacy = false;
    if (pemResult.code !== 0) {
      useLegacy = true;
      pemResult = await execute([
        "openssl", "pkcs12", "-legacy", "-in", p12Path, "-clcerts", "-nokeys", "-passin", `file:${passwordPath}`,
      ]);
    }
    if (pemResult.code !== 0) {
      throw new Error(`Failed to inspect PKCS#12 signing certificate: ${safe(pemResult.stderr)}`);
    }
    const pemBlocks = pemResult.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
    const now = Date.now();
    const matching = pemBlocks.map((pem) => new X509Certificate(pem)).filter((cert) => {
      const cn = parseDistinguishedNameField(cert.subject, "CN") ?? "";
      return cn.startsWith(expectedCommonNamePrefix);
    });
    if (matching.length !== 1) {
      throw new Error(`Exactly one valid ${expectedCommonNamePrefix} identity is required.`);
    }
    const cert = matching[0]!;
    const validFrom = Date.parse(cert.validFrom);
    const validTo = Date.parse(cert.validTo);
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now >= validTo) {
      throw new Error(`Signing certificate is expired or not yet valid (${cert.validFrom} - ${cert.validTo}).`);
    }
    const commonName = parseDistinguishedNameField(cert.subject, "CN") ?? "";
    const teamId = parseDistinguishedNameField(cert.subject, "OU") ?? "";
    if (!/^[A-Z0-9]{10}$/.test(teamId)) {
      throw new Error(`Signing certificate is missing a valid 10-character Apple Team ID (OU): ${commonName}.`);
    }
    const sha1 = cert.fingerprint.replaceAll(":", "").toUpperCase();
    const bundleResult = await execute([
      "openssl", "pkcs12",
      ...(useLegacy ? ["-legacy"] : []),
      "-in", p12Path, "-nodes", "-passin", `file:${passwordPath}`,
    ]);
    if (bundleResult.code !== 0) {
      throw new Error(`Failed to extract PKCS#12 signing identity: ${safe(bundleResult.stderr)}`);
    }
    const exportedBlocks = bundleResult.stdout.match(
      /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
    ) ?? [];
    const keyBlocks = exportedBlocks.filter((block) => block.includes("PRIVATE KEY-----"));
    if (keyBlocks.length !== 1) {
      throw new Error("PKCS#12 signing identity must contain exactly one private key.");
    }
    const leafPem = cert.toString().trim();
    const otherCerts = exportedBlocks.filter((block) => {
      if (!block.includes("BEGIN CERTIFICATE-----")) return false;
      return new X509Certificate(block).fingerprint !== cert.fingerprint;
    });
    const pemPath = join(workDir, "signing-identity.pem");
    await writeFile(pemPath, `${[leafPem, ...otherCerts, keyBlocks[0]!].join("\n")}\n`, { mode: 0o600 });
    return { pemPath, sha1, teamId, commonName };
  }
  async function readPlistJson(plistPath: string): Promise<Record<string, unknown>> {
    const output = await run([
      "python3", "-c",
      "import json, plistlib, sys\nwith open(sys.argv[1], 'rb') as f:\n    print(json.dumps(plistlib.load(f), default=str))\n",
      plistPath,
    ], true);
    return z.record(z.string(), z.unknown()).parse(JSON.parse(output));
  }
  async function parsePlistXmlJson(xml: string): Promise<Record<string, unknown>> {
    const child = Bun.spawn([
      "python3", "-c",
      "import json, plistlib, sys\nprint(json.dumps(plistlib.loads(sys.stdin.buffer.read()), default=str))\n",
    ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.write(xml);
    child.stdin.end();
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    if (code !== 0) throw new Error(`Failed to parse plist XML (${code}): ${safe(stderr)}`);
    return z.record(z.string(), z.unknown()).parse(JSON.parse(stdout));
  }
  async function writePlistXml(data: Record<string, unknown>, outputPath: string): Promise<void> {
    const child = Bun.spawn([
      "python3", "-c",
      "import json, plistlib, sys\nobj = json.loads(sys.stdin.read())\nwith open(sys.argv[1], 'wb') as f:\n    plistlib.dump(obj, f, fmt=plistlib.FMT_XML, sort_keys=True)\n",
      outputPath,
    ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.write(JSON.stringify(data));
    child.stdin.end();
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`Failed to write plist XML (${code}): ${safe(stderr)}`);
  }
  async function inspectRcodesign(target: string): Promise<RcodesignSignatureEntry[]> {
    const yaml = await run(["rcodesign", "print-signature-info", target], true);
    const parsed = Bun.YAML.parse(yaml);
    if (!Array.isArray(parsed)) {
      throw new Error(`Unexpected rcodesign print-signature-info output for ${target}.`);
    }
    return parsed as RcodesignSignatureEntry[];
  }
  return {
    secret, redact, safe, execute, run, importIdentity,
    prepareLinuxIdentity, readPlistJson, parsePlistXmlJson, writePlistXml, inspectRcodesign,
  };
}
