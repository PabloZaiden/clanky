import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  createAppleDistributionCommands,
  findAppleLeafSigningCertificate,
  type LinuxSigningIdentity,
  normalizeEntitlementsPlist,
  validAppleApiIdentifiers,
} from "./apple-distribution";

const CLI_SIGNING_IDENTIFIER = "com.clanky.cli";

const args = process.argv.slice(2);
const notarize = args.includes("--notarize");
if (args.some((arg) => arg.startsWith("--") && arg !== "--notarize")) {
  throw new Error("Only --notarize and artifact paths are supported.");
}
if (process.platform !== "darwin" && process.platform !== "linux") {
  throw new Error("Mac distribution requires macOS or Linux.");
}
const isLinux = process.platform === "linux";
const paths = args.filter((arg) => arg !== "--notarize");
const targets = z.array(z.string().min(1)).min(1).parse(
  paths.length ? paths : JSON.parse(process.env["MACOS_ARTIFACT_PATHS_JSON"] ?? "null"),
).map((path) => resolve(path));
if (new Set(targets.map((path) => basename(path))).size !== targets.length) {
  throw new Error("Mac distribution artifacts must have distinct filenames.");
}
const apps = targets.filter((path) => path.endsWith(".app"));
if (apps.length && (apps.length !== 1 || targets.length !== 1)) {
  throw new Error("Submit one app or a batch of standalone binaries, not a mixture.");
}

const {
  secret, safe, execute, run, importIdentity,
  prepareLinuxIdentity, readPlistJson, parsePlistXmlJson, writePlistXml, inspectRcodesign,
} = createAppleDistributionCommands();
const keyId = notarize ? secret("MACOS_NOTARIZATION_KEY_ID") : "";
const issuerId = notarize ? secret("MACOS_NOTARIZATION_ISSUER_ID") : "";
const apiKey = notarize ? secret("MACOS_NOTARIZATION_KEY_P8") : "";
if (notarize && !validAppleApiIdentifiers(keyId, issuerId)) {
  throw new Error("Invalid notarization key ID or issuer ID.");
}

const work = await mkdtemp(join(process.env["RUNNER_TEMP"] ?? "/tmp", "clanky-macos-distribution-"));
let keychain = isLinux ? undefined : process.env["MACOS_SIGNING_KEYCHAIN"];
const ownsKeychain = !isLinux && !keychain;
const submissionSchema = z.object({ id: z.string().uuid(), status: z.string() });
const logSchema = z.object({
  status: z.string(),
  issues: z.array(z.object({
    severity: z.string(), message: z.string(), path: z.string().nullable().optional(),
  })).nullable().optional(),
  ticketContents: z.array(z.object({ cdhash: z.string() })).nullable().optional(),
});

function inside(directory: string, path: string): boolean {
  const name = relative(directory, path);
  return name !== ".." && !name.startsWith(`..${sep}`) && !isAbsolute(name);
}

async function bundleCode(directory: string): Promise<{
  files: string[];
  targets: string[];
  bundleExecutables: Map<string, string>;
}> {
  const files: string[] = [];
  const bundles: string[] = [];
  const magic = new Set(["feedface", "cefaedfe", "feedfacf", "cffaedfe",
    "cafebabe", "bebafeca", "cafebabf", "bfbafeca"]);
  const root = await realpath(directory);
  async function visit(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const link = await readlink(path);
        if (isAbsolute(link) || !inside(root, resolve(dirname(path), link))
          || !inside(root, await realpath(path))) {
          throw new Error(`Unsafe app bundle symlink: ${path}.`);
        }
        const target = await lstat(await realpath(path));
        if (!target.isFile() && !target.isDirectory()) throw new Error(`Unsupported app bundle link: ${path}.`);
      } else if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile()) {
        const header = Buffer.from(await Bun.file(path).slice(0, 4).arrayBuffer()).toString("hex");
        if (magic.has(header)) files.push(path);
      } else {
        throw new Error(`Unsupported app bundle entry: ${path}.`);
      }
    }
    if (/\.(app|framework|xpc)$/.test(directory)) bundles.push(directory);
  }
  await visit(root);
  const executables = new Set<string>();
  const bundleExecutables = new Map<string, string>();
  for (const bundle of bundles) {
    const framework = bundle.endsWith(".framework");
    const info = join(bundle, framework ? "Resources/Info.plist" : "Contents/Info.plist");
    const plistData = await readPlistJson(info);
    const name = typeof plistData["CFBundleExecutable"] === "string" ? plistData["CFBundleExecutable"].trim() : "";
    if (!name || name === "." || name === ".." || basename(name) !== name) {
      throw new Error(`Invalid bundle executable: ${bundle}.`);
    }
    const executable = await realpath(join(bundle, framework ? name : `Contents/MacOS/${name}`));
    if (!inside(bundle, executable) || !files.includes(executable)) {
      throw new Error(`Missing bundle Mach-O executable: ${bundle}.`);
    }
    executables.add(executable);
    bundleExecutables.set(bundle, executable);
  }
  // Sign bundle executables through their owning bundle, never a second time as loose files.
  return {
    files,
    targets: [...files.filter((path) => !executables.has(path)), ...bundles],
    bundleExecutables,
  };
}

async function zipWithSymlinks(sourcePath: string, destinationZip: string): Promise<void> {
  const child = Bun.spawn(
    ["zip", "-ryq", destinationZip, basename(sourcePath)],
    { cwd: dirname(sourcePath), stdout: "pipe", stderr: "pipe" },
  );
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) {
    throw new Error(`zip failed (${code}): ${safe(stderr)}`);
  }
}

async function distribute() {
  for (const target of targets) {
    const stat = await lstat(target);
    if (stat.isSymbolicLink() || !(target.endsWith(".app") ? stat.isDirectory() : stat.isFile())) {
      throw new Error(`Invalid Mac distribution artifact: ${target}.`);
    }
  }
  let identity: string;
  let signingKeychain = "";
  let linuxIdentity: LinuxSigningIdentity | undefined;
  let teamId: string | undefined;
  if (isLinux) {
    linuxIdentity = await prepareLinuxIdentity(work, "MACOS", "Developer ID Application:");
    identity = linuxIdentity.sha1;
    teamId = linuxIdentity.teamId;
  } else {
    if (!keychain) {
      keychain = join(work, "signing.keychain-db");
      await importIdentity(keychain, "MACOS");
    }
    signingKeychain = keychain;
    if (!signingKeychain) throw new Error("Missing prepared signing keychain.");
    const identities = await run(["security", "find-identity", "-v", "-p", "codesigning", signingKeychain]);
    const matches = [...identities.matchAll(/^\s*\d+\)\s+([A-F0-9]{40})\s+"Developer ID Application:/gm)];
    const selectedIdentity = matches.length === 1 ? matches[0]?.[1] : undefined;
    if (!selectedIdentity) throw new Error("Exactly one valid Developer ID Application identity is required.");
    identity = selectedIdentity;
  }

  const emptyEntitlements = join(work, "library.entitlements");
  const appEntitlements = join(work, "app.entitlements");
  const bunEntitlements = join(work, "controller.entitlements");
  const plist = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${body}</dict></plist>\n`;
  await writeFile(emptyEntitlements, plist(""), { mode: 0o600 });
  const appPermissions = {
    "com.apple.security.device.audio-input": true,
    "com.apple.security.device.camera": true,
  };
  await writeFile(appEntitlements, plist(Object.keys(appPermissions)
    .map((key) => `<key>${key}</key><true/>`).join("")), { mode: 0o600 });
  await writeFile(bunEntitlements, plist("<key>com.apple.security.cs.allow-jit</key><true/>"), { mode: 0o600 });
  let verificationIndex = 0;
  const hashes = new Map<string, string>();
  const allCdHashes = new Set<string>();
  const bundleExecutableMap = new Map<string, string>();
  type Entitlements = Record<string, unknown>;
  const signed: { path: string; expected: Entitlements; identifier?: string }[] = [];

  async function verifyLinux(target: string, expected: Entitlements, identifier?: string) {
    const inspectTarget = bundleExecutableMap.get(target) ?? target;
    if (bundleExecutableMap.has(target)) {
      const codeResources = target.endsWith(".framework")
        ? join(target, "Versions/Current/_CodeSignature/CodeResources")
        : join(target, "Contents/_CodeSignature/CodeResources");
      if (!(await Bun.file(codeResources).exists())) {
        throw new Error(`Missing sealed bundle CodeResources: ${target}.`);
      }
    }
    const entries = await inspectRcodesign(inspectTarget);
    const machos = entries.map((entry) => entry.entity?.mach_o?.signature).filter((sig) => sig !== undefined);
    if (!machos.length) {
      throw new Error(`Missing Mach-O signature info for ${target}.`);
    }
    const sliceHashes: string[] = [];
    for (const sig of machos) {
      const flags = sig.code_directory?.flags ?? "";
      if (!flags.includes("RUNTIME")) {
        throw new Error(`Missing Hardened Runtime flag on ${target}.`);
      }
      if (identifier && sig.code_directory?.identifier !== identifier) {
        throw new Error(`Unexpected CLI code-signing identifier on ${target}: ${sig.code_directory?.identifier}.`);
      }
      const signer = sig.cms?.signers?.[0];
      if (!signer?.signature_verifies || !signer.time_stamp_token) {
        throw new Error(`Invalid CMS signature or missing timestamp token on ${target}.`);
      }
      const leaf = teamId
        ? findAppleLeafSigningCertificate(sig.cms?.certificates, "Developer ID Application:", teamId)
        : undefined;
      if (!leaf) {
        throw new Error(`Unexpected Developer ID certificate or Team ID on ${target}.`);
      }
      const cdBlob = sig.blobs?.find((blob) => blob.slot?.startsWith("CodeDirectory"));
      const cdhash = cdBlob?.sha256?.slice(0, 40).toLowerCase();
      if (!cdhash || !/^[a-f0-9]{40}$/.test(cdhash)) {
        throw new Error(`Missing CodeDirectory hash on ${target}.`);
      }
      sliceHashes.push(cdhash);
      allCdHashes.add(cdhash);
      const xml = normalizeEntitlementsPlist(sig.entitlements_plist).trim();
      if (!xml) {
        if (Object.keys(expected).length) {
          throw new Error(`Missing required distribution entitlements on ${target}.`);
        }
      } else {
        const entitlements = await parsePlistXmlJson(xml);
        if (!isDeepStrictEqual(entitlements, expected)) {
          throw new Error(`Unexpected distribution entitlements on ${target}.`);
        }
      }
    }
    const primaryHash = sliceHashes[0]!;
    if (hashes.has(target) && hashes.get(target) !== primaryHash) {
      throw new Error(`Changed signed code hash on ${target}.`);
    }
    hashes.set(target, primaryHash);
  }

  async function verifyDarwin(target: string, expected: Entitlements, identifier?: string) {
    await run(["codesign", "--verify", "--strict", "--verbose=2", target]);
    const details = await run(["codesign", "-d", "--verbose=4", target]);
    const team = details.match(/^TeamIdentifier=([A-Z0-9]{10})$/m)?.[1];
    if (!team || (teamId && team !== teamId) || !details.includes("Authority=Developer ID Application:")
      || !/^Timestamp=/m.test(details) || !/^CodeDirectory .*flags=.*runtime/m.test(details)) {
      throw new Error(`Invalid Developer ID, timestamp or Hardened Runtime signature: ${target}.`);
    }
    if (identifier && details.match(/^Identifier=(.+)$/m)?.[1] !== identifier) {
      throw new Error(`Unexpected CLI code-signing identifier: ${target}.`);
    }
    teamId = team;
    const cdhash = details.match(/^CDHash=([a-f0-9]{40})$/im)?.[1]?.toLowerCase();
    if (!cdhash || (hashes.has(target) && hashes.get(target) !== cdhash)) {
      throw new Error(`Missing or changed signed code hash: ${target}.`);
    }
    hashes.set(target, cdhash);
    allCdHashes.add(cdhash);
    const prefix = join(work, `certificate-${verificationIndex++}-`);
    await run(["codesign", "-d", `--extract-certificates=${prefix}`, target]);
    const fingerprint = await run(["openssl", "x509", "-inform", "DER", "-in", `${prefix}0`, "-noout", "-fingerprint", "-sha1"]);
    const actual = fingerprint.split("=")[1]?.trim().replaceAll(":", "").toUpperCase();
    if (actual !== identity) throw new Error(`Unexpected signing certificate: ${target}.`);
    const xml = await run(["codesign", "-d", "--entitlements", "-", "--xml", target], true);
    if (!xml.trim()) {
      if (Object.keys(expected).length) throw new Error(`Missing required distribution entitlements: ${target}.`);
      return;
    }
    const entitlements = await parsePlistXmlJson(xml);
    if (!isDeepStrictEqual(entitlements, expected)) {
      throw new Error(`Unexpected distribution entitlements: ${target}.`);
    }
  }

  async function verify(target: string, expected: Entitlements, identifier?: string) {
    if (isLinux) {
      await verifyLinux(target, expected, identifier);
    } else {
      await verifyDarwin(target, expected, identifier);
    }
  }

  async function readExistingEntitlementsXml(target: string): Promise<string> {
    if (!isLinux) {
      return await run(["codesign", "-d", "--entitlements", "-", "--xml", target], true);
    }
    const inspectTarget = bundleExecutableMap.get(target) ?? target;
    const entries = await inspectRcodesign(inspectTarget);
    const sig = entries.find((entry) => entry.entity?.mach_o?.signature)?.entity?.mach_o?.signature;
    return normalizeEntitlementsPlist(sig?.entitlements_plist);
  }

  async function signLinuxBundle(
    bundle: string,
    policy: "app" | "bun" | "sparkle" | "library",
    ownedLooseFiles: Array<{ path: string; policy: "app" | "bun" | "sparkle" | "library" }>,
  ) {
    const signRoot = bundle.endsWith(".framework")
      ? await realpath(join(bundle, "Versions/Current"))
      : bundle;
    const bundleConfig = await resolveTargetSigningConfig(bundle, policy);
    const scopedArgs: string[] = [];
    const postVerify: Array<{ path: string; expected: Entitlements; identifier?: string }> = [
      { path: bundle, expected: bundleConfig.expected, identifier: bundleConfig.identifier },
    ];
    for (const child of ownedLooseFiles) {
      if (child.policy === "bun") {
        await run(["python3", join(import.meta.dir, "macos-build-uuid.py"), child.path]);
      }
      const childConfig = await resolveTargetSigningConfig(child.path, child.policy);
      const rel = relative(signRoot, child.path).split(sep).join("/");
      if (!rel || rel.startsWith("..")) {
        throw new Error(`Loose Mach-O file is outside its owning bundle: ${child.path}.`);
      }
      // Sign owned loose Mach-O executables explicitly before --shallow (for newer rcodesign
      // releases where --shallow skips loose files) and also pass scoped settings to --shallow
      // (for rcodesign 0.29.0, which re-signs loose Mach-O files inside the bundle).
      await run([
        "rcodesign", "sign",
        "--pem-file", linuxIdentity!.pemPath,
        "--for-notarization",
        ...(childConfig.identifier ? ["--binary-identifier", childConfig.identifier] : []),
        "--entitlements-xml-file", childConfig.entitlementsPath,
        child.path,
      ]);
      scopedArgs.push(
        "--entitlements-xml-file", `${rel}:${childConfig.entitlementsPath}`,
        "--code-signature-flags", `${rel}:runtime`,
      );
      if (childConfig.identifier) {
        scopedArgs.push("--binary-identifier", `${rel}:${childConfig.identifier}`);
      }
      postVerify.push({ path: child.path, expected: childConfig.expected, identifier: childConfig.identifier });
    }
    await run([
      "rcodesign", "sign",
      "--pem-file", linuxIdentity!.pemPath,
      "--for-notarization",
      "--shallow",
      "--entitlements-xml-file", bundleConfig.entitlementsPath,
      ...(bundleConfig.identifier ? ["--binary-identifier", bundleConfig.identifier] : []),
      ...scopedArgs,
      signRoot,
    ]);
    for (const item of postVerify) {
      await verify(item.path, item.expected, item.identifier);
      signed.push(item);
    }
  }

  let entitlementCounter = 0;
  async function resolveTargetSigningConfig(
    target: string,
    policy: "app" | "bun" | "sparkle" | "library",
  ): Promise<{ entitlementsPath: string; expected: Entitlements; identifier?: string }> {
    let entitlementsPath = policy === "bun" ? bunEntitlements : policy === "app" ? appEntitlements : emptyEntitlements;
    let expected: Entitlements = policy === "bun" ? { "com.apple.security.cs.allow-jit": true }
      : policy === "app" ? appPermissions : {};
    if (policy === "sparkle") {
      // Sparkle's helpers have their own entitlements (including optional Downloader sandboxing).
      const xml = await readExistingEntitlementsXml(target);
      if (xml.trim()) {
        expected = await parsePlistXmlJson(xml);
        if ("com.apple.security.get-task-allow" in expected) {
          delete expected["com.apple.security.get-task-allow"];
        }
        entitlementsPath = join(work, `sparkle-${entitlementCounter++}.entitlements`);
        await writePlistXml(expected, entitlementsPath);
      }
    }
    const identifier = policy === "bun" ? CLI_SIGNING_IDENTIFIER : undefined;
    return { entitlementsPath, expected, identifier };
  }

  async function sign(target: string, policy: "app" | "bun" | "sparkle" | "library") {
    if (policy === "bun") {
      await run(["python3", join(import.meta.dir, "macos-build-uuid.py"), target]);
    }
    const { entitlementsPath, expected, identifier } = await resolveTargetSigningConfig(target, policy);
    if (isLinux) {
      await run([
        "rcodesign", "sign",
        "--pem-file", linuxIdentity!.pemPath,
        "--for-notarization",
        ...(identifier ? ["--binary-identifier", identifier] : []),
        "--entitlements-xml-file", entitlementsPath,
        target,
      ]);
    } else {
      await run(["codesign", "--force", "--sign", identity, "--keychain", signingKeychain,
        ...(identifier ? ["--identifier", identifier] : []),
        "--timestamp", "--options", "runtime", "--entitlements",
        entitlementsPath, target]);
    }
    await verify(target, expected, identifier);
    if (!isLinux && policy === "bun") {
      const hostArch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x86_64" : undefined;
      if (hostArch && (await execute(["/usr/bin/lipo", "-verify_arch", hostArch, target])).code === 0) {
        const versionOutput = (await run([target, "version"])).trim();
        if (!versionOutput) throw new Error(`Signed CLI executable returned an empty version: ${target}.`);
      }
    }
    signed.push({ path: target, expected, identifier });
  }

  for (const target of targets) {
    if (target.endsWith(".app")) {
      const app = await realpath(target);
      const controller = join(app, "Contents/Helpers/clanky");
      if (!(await lstat(controller)).isFile()) throw new Error("Missing bundled Mac controller.");
      const main = join(app, "Contents/MacOS/Clanky");
      const code = await bundleCode(app);
      for (const [bundlePath, executablePath] of code.bundleExecutables) {
        bundleExecutableMap.set(bundlePath, executablePath);
      }
      if (!code.files.includes(controller) || !code.files.includes(main)) {
        throw new Error("Missing native Mac executable or bundled controller Mach-O code.");
      }
      const sparkle = join(app, "Contents/Frameworks/Sparkle.framework");
      const policyFor = (path: string): "app" | "bun" | "sparkle" | "library" => {
        const helper = path !== sparkle && inside(sparkle, path)
          && (/\.(app|xpc)$/.test(path) || basename(path) === "Autoupdate");
        return path === app ? "app" : path === controller ? "bun" : helper ? "sparkle" : "library";
      };
      if (isLinux) {
        const bundles = code.targets.filter((path) => bundleExecutableMap.has(path));
        const looseFiles = code.targets.filter((path) => !bundleExecutableMap.has(path));
        const ownedByBundle = new Map<string, Array<{ path: string; policy: "app" | "bun" | "sparkle" | "library" }>>();
        for (const bundle of bundles) ownedByBundle.set(bundle, []);
        for (const file of looseFiles) {
          // Bundles are ordered deepest-first; the first bundle containing `file` owns it directly.
          const owner = bundles.find((bundle) => inside(bundle, file));
          if (!owner) {
            await sign(file, policyFor(file));
          } else {
            ownedByBundle.get(owner)!.push({ path: file, policy: policyFor(file) });
          }
        }
        for (const bundle of bundles) {
          await signLinuxBundle(bundle, policyFor(bundle), ownedByBundle.get(bundle)!);
        }
      } else {
        for (const path of code.targets) {
          await sign(path, policyFor(path));
        }
        await run(["codesign", "--verify", "--deep", "--strict", target]);
      }
    } else {
      await sign(target, "bun");
    }
  }
  let submissionId: string | undefined;
  let notaryLog: unknown;
  if (notarize) {
    const apiPath = join(work, "notary.p8");
    await writeFile(apiPath, `${apiKey}\n`, { mode: 0o600 });
    const zip = join(work, "submission.zip");
    if (isLinux) {
      if (apps[0]) {
        await zipWithSymlinks(apps[0], zip);
      } else {
        const payload = join(work, "payload");
        await mkdir(payload);
        for (const target of targets) await copyFile(target, join(payload, basename(target)));
        await zipWithSymlinks(payload, zip);
      }
      const apiKeyJson = join(work, "notary-api-key.json");
      await run(["rcodesign", "encode-app-store-connect-api-key", issuerId, keyId, apiPath, "-o", apiKeyJson]);
      const response = await execute([
        "rcodesign", "notary-submit", "--api-key-file", apiKeyJson,
        "--wait", "--max-wait-seconds", "1200", zip,
      ]);
      const combined = response.stdout + response.stderr;
      const match = combined.match(
        /created submission ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
      );
      if (!match?.[1]) {
        throw new Error(`Notary submission failed (${response.code}): ${safe(combined)}`);
      }
      submissionId = match[1];
      const logJson = await run(["rcodesign", "notary-log", "--api-key-file", apiKeyJson, submissionId], true);
      notaryLog = JSON.parse(logJson);
      const log = logSchema.parse(notaryLog);
      if (response.code !== 0 || log.status !== "Accepted") {
        throw new Error(`Apple did not accept submission ${submissionId}: ${JSON.stringify(log)}.`);
      }
      const tickets = new Set((log.ticketContents ?? []).map((ticket) => ticket.cdhash.toLowerCase()));
      if ([...allCdHashes].some((hash) => !tickets.has(hash))) {
        throw new Error(`Apple's ticket does not cover every distributed executable: ${submissionId}.`);
      }
      for (const issue of log.issues ?? []) {
        if (issue.severity === "error") throw new Error(`Apple notarization error: ${issue.message}.`);
        console.warn(`Apple notarization ${issue.severity}: ${issue.path ?? "artifact"}: ${issue.message}`);
      }
      if (apps[0]) {
        await run(["rcodesign", "staple", apps[0]]);
        if (!(await Bun.file(join(apps[0], "Contents/CodeResources")).exists())) {
          throw new Error(`Missing stapled notarization ticket in ${apps[0]}.`);
        }
      }
      for (const target of signed) await verify(target.path, target.expected, target.identifier);
    } else {
      const auth = ["--key", apiPath, "--key-id", keyId, "--issuer", issuerId];
      if (apps[0]) {
        await run(["ditto", "-c", "-k", "--keepParent", apps[0], zip]);
      } else {
        const payload = join(work, "payload");
        await mkdir(payload);
        for (const target of targets) await copyFile(target, join(payload, basename(target)));
        await run(["ditto", "-c", "-k", "--keepParent", payload, zip]);
      }
      const response = await execute(["xcrun", "notarytool", "submit", zip, ...auth,
        "--wait", "--timeout", "20m", "--output-format", "json"]);
      let data: unknown;
      try {
        data = JSON.parse(response.stdout);
      } catch {
        throw new Error(`Notary submission failed (${response.code}): ${safe(response.stderr)}`);
      }
      const submission = submissionSchema.parse(data);
      submissionId = submission.id;
      const logPath = join(work, "notary-log.json");
      await run(["xcrun", "notarytool", "log", submission.id, logPath, ...auth]);
      notaryLog = JSON.parse(await readFile(logPath, "utf8"));
      const log = logSchema.parse(notaryLog);
      if (response.code !== 0 || submission.status !== "Accepted" || log.status !== "Accepted") {
        throw new Error(`Apple did not accept submission ${submission.id}: ${JSON.stringify(log)}.`);
      }
      const tickets = new Set((log.ticketContents ?? []).map((ticket) => ticket.cdhash.toLowerCase()));
      if ([...allCdHashes].some((hash) => !tickets.has(hash))) {
        throw new Error(`Apple's ticket does not cover every distributed executable: ${submission.id}.`);
      }
      for (const issue of log.issues ?? []) {
        if (issue.severity === "error") throw new Error(`Apple notarization error: ${issue.message}.`);
        console.warn(`Apple notarization ${issue.severity}: ${issue.path ?? "artifact"}: ${issue.message}`);
      }
      if (apps[0]) {
        await run(["xcrun", "stapler", "staple", apps[0]]);
        await run(["xcrun", "stapler", "validate", apps[0]]);
        await run(["spctl", "--assess", "--type", "execute", "--verbose=2", apps[0]]);
      }
      for (const target of signed) await verify(target.path, target.expected, target.identifier);
      for (const app of apps) await run(["codesign", "--verify", "--deep", "--strict", app]);
    }
  }
  return {
    distributionSigned: true, notarized: notarize, signingCertificateSHA1: identity,
    teamId, notarizationSubmissionId: submissionId, notaryLog, artifacts: targets,
    stapled: notarize && apps.length === 1, codeDirectoryHashes: Object.fromEntries(hashes),
  };
}

let result: Awaited<ReturnType<typeof distribute>> | undefined;
let failure: unknown;
try {
  result = await distribute();
} catch (error) {
  failure = error;
} finally {
  try {
    if (ownsKeychain && keychain && await Bun.file(keychain).exists()) {
      await run(["security", "delete-keychain", keychain]);
    }
  } catch (error) {
    failure = failure ? new AggregateError([failure, error], "Distribution and keychain cleanup failed.") : error;
  } finally {
    try {
      await rm(work, { recursive: true, force: true });
    } catch (error) {
      failure = failure ? new AggregateError([failure, error], "Distribution and private-file cleanup failed.") : error;
    }
  }
}
if (failure) throw failure;
console.log(JSON.stringify(result));
