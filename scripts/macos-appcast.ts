import { createPrivateKey, sign } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { macOSBuildSettings } from "./sparkle";
import { readAppcast, sha256, updateMetadata, verifyUpdateArchive } from "./macos-update-metadata";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function signSparkleArchive(archive: Uint8Array, privateKeyBase64: string): string {
  const trimmed = privateKeyBase64.trim();
  const raw = Buffer.from(trimmed, "base64");
  if (raw.length !== 32 || raw.toString("base64") !== trimmed.replace(/\s+/g, "")) {
    throw new Error("SPARKLE_PRIVATE_KEY must be a Base64-encoded 32-byte Ed25519 seed.");
  }
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]),
    format: "der",
    type: "pkcs8",
  });
  return sign(null, archive, privateKey).toString("base64");
}

export function buildAppcastXml(options: {
  channel: "stable" | "latest";
  shortVersion: string;
  buildNumber: string;
  minimumSystemVersion: string;
  hardwareRequirements?: string;
  downloadUrl: string;
  archiveBytes: Uint8Array;
  privateKeyBase64: string;
  pubDate?: Date;
}): string {
  const signature = signSparkleArchive(options.archiveBytes, options.privateKeyBase64);
  const pubDate = (options.pubDate ?? new Date()).toUTCString();
  const hardware = options.hardwareRequirements ?? "arm64";
  return [
    '<?xml version="1.0" standalone="yes"?>',
    '<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0">',
    "    <channel>",
    "        <title>Clanky</title>",
    "        <item>",
    `            <title>${escapeXml(options.shortVersion)}</title>`,
    `            <pubDate>${escapeXml(pubDate)}</pubDate>`,
    `            <sparkle:channel>${escapeXml(options.channel)}</sparkle:channel>`,
    `            <sparkle:version>${escapeXml(options.buildNumber)}</sparkle:version>`,
    `            <sparkle:shortVersionString>${escapeXml(options.shortVersion)}</sparkle:shortVersionString>`,
    `            <sparkle:minimumSystemVersion>${escapeXml(options.minimumSystemVersion)}</sparkle:minimumSystemVersion>`,
    `            <sparkle:hardwareRequirements>${escapeXml(hardware)}</sparkle:hardwareRequirements>`,
    `            <enclosure url="${escapeXml(options.downloadUrl)}" length="${options.archiveBytes.byteLength}" type="application/octet-stream" sparkle:edSignature="${escapeXml(signature)}"/>`,
    "        </item>",
    "    </channel>",
    "</rss>",
    "",
  ].join("\n");
}

async function readArchiveInfoPlist(archivePath: string): Promise<{
  shortVersion: string;
  buildNumber: string;
  minimumSystemVersion: string;
}> {
  const child = Bun.spawn([
    "python3", "-c",
    [
      "import json, plistlib, sys, zipfile",
      "with zipfile.ZipFile(sys.argv[1]) as zf:",
      "    matches = [n for n in zf.namelist() if n.endswith('.app/Contents/Info.plist') and n.count('/') == 2]",
      "    if len(matches) != 1:",
      "        raise SystemExit(f'Expected 1 top-level .app Info.plist, found {matches}')",
      "    info = plistlib.loads(zf.read(matches[0]))",
      "print(json.dumps({",
      "    'shortVersion': str(info.get('CFBundleShortVersionString', '')),",
      "    'buildNumber': str(info.get('CFBundleVersion', '')),",
      "    'minimumSystemVersion': str(info.get('LSMinimumSystemVersion', '')),",
      "}))",
    ].join("\n"),
    archivePath,
  ], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`Failed to inspect Clanky.app Info.plist inside archive (${code}): ${stderr.trim()}`);
  }
  const parsed = JSON.parse(stdout) as {
    shortVersion: string;
    buildNumber: string;
    minimumSystemVersion: string;
  };
  if (!parsed.shortVersion || !parsed.buildNumber || !parsed.minimumSystemVersion) {
    throw new Error("Incomplete Clanky.app Info.plist metadata inside macOS update archive.");
  }
  return parsed;
}

async function main() {
  const [archivePath, outputPath, ...extra] = process.argv.slice(2);
  if (!archivePath || !outputPath || extra.length) {
    throw new Error("Usage: bun scripts/macos-appcast.ts notarized-archive output-directory");
  }
  const settings = macOSBuildSettings();
  const channel = settings["CLANKY_DISTRIBUTION_CHANNEL"];
  const version = settings["CLANKY_DISTRIBUTION_VERSION"]!;
  if (channel !== "stable" && channel !== "latest") {
    throw new Error("Appcasts require a distribution build.");
  }
  const repository = process.env["GITHUB_REPOSITORY"];
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) {
    throw new Error("Invalid update repository.");
  }
  const key = process.env["SPARKLE_PRIVATE_KEY"];
  if (!key?.trim()) throw new Error("SPARKLE_PRIVATE_KEY is required.");

  const resolvedArchive = resolve(archivePath);
  const info = await readArchiveInfoPlist(resolvedArchive);
  if (info.buildNumber !== settings["CURRENT_PROJECT_VERSION"]) {
    throw new Error(
      `Archive CFBundleVersion (${info.buildNumber}) does not match expected build (${settings["CURRENT_PROJECT_VERSION"]}).`,
    );
  }
  const name = `Clanky-v${version}-macos-arm64-notarized.zip`;
  const tag = channel === "latest" ? "latest" : `v${version}`;
  const downloadUrl = `https://github.com/${repository}/releases/download/${tag}/${name}`;
  const bytes = new Uint8Array(await Bun.file(resolvedArchive).arrayBuffer());
  const xml = buildAppcastXml({
    channel,
    shortVersion: info.shortVersion,
    buildNumber: info.buildNumber,
    minimumSystemVersion: info.minimumSystemVersion,
    downloadUrl,
    archiveBytes: bytes,
    privateKeyBase64: key,
  });
  const item = readAppcast(xml);
  if (item.buildNumber !== settings["CURRENT_PROJECT_VERSION"]
    || item.channel !== channel || item.url !== downloadUrl) {
    throw new Error("Generated appcast does not match the distribution build.");
  }
  verifyUpdateArchive(xml, bytes);
  const metadata = updateMetadata.parse({
    schemaVersion: 1,
    channel,
    version,
    revision: settings["CLANKY_SOURCE_REVISION"],
    buildNumber: item.buildNumber,
    archive: name,
    bytes: bytes.byteLength,
    sha256: sha256(bytes),
    appcastSha256: sha256(xml),
  });
  const output = resolve(outputPath);
  await mkdir(output, { recursive: true });
  await Bun.write(join(output, "appcast.xml"), xml);
  await Bun.write(join(output, "update.json"), `${JSON.stringify(metadata, null, 2)}\n`);
}

if (import.meta.main) {
  await main();
}
