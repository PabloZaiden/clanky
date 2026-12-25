import { X509Certificate } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  createAppleDistributionCommands,
  createAppStoreConnectClient,
  findAppleLeafSigningCertificate,
  normalizeEntitlementsPlist,
} from "./apple-distribution";
import { ensureAppStoreVersion, submitAppStoreVersion } from "./ios-app-store";
import {
  assertThinArm64MachO,
  buildIosDistributionEntitlements,
  isEntitlementPermitted,
  uploadIosIpaToAppStoreConnect,
} from "./ios-build-upload";
import { verifyAppleFrontend } from "./verify-apple-frontend";

const [tag, ...options] = process.argv.slice(2);
const version = tag?.match(/^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/)?.[1];
const appStore = options.includes("--app-store");
const uploadOnly = options.includes("--upload");
const completeOnly = options.includes("--complete");
if (!tag || !version || (uploadOnly && completeOnly) || options.length !== Number(appStore) + Number(uploadOnly) + Number(completeOnly)) {
  throw new Error("Usage: bun scripts/ios-testflight.ts vX.Y.Z[-prerelease] [--app-store] [--upload | --complete]");
}
if (appStore && tag !== `v${version}`) throw new Error("App Store publication requires a stable versioned release.");
const frontendVersion = tag.slice(1);
const isLinux = process.platform === "linux";
if (!completeOnly && process.platform !== "darwin" && !isLinux) {
  throw new Error("iOS archiving and upload require macOS or Linux.");
}
const expectedSource = process.env["IOS_SOURCE_REVISION"] ?? (!appStore && !completeOnly ? process.env["GITHUB_SHA"] : undefined);
if ((appStore || completeOnly || uploadOnly) && !/^[a-f0-9]{40}$/.test(expectedSource ?? "")) {
  throw new Error("iOS publication requires an exact IOS_SOURCE_REVISION.");
}
const {
  secret, redact, safe, run, importIdentity,
  prepareLinuxIdentity, readPlistJson, parsePlistXmlJson, writePlistXml, inspectRcodesign,
} = createAppleDistributionCommands();
const keyId = secret("IOS_APP_STORE_KEY_ID");
const issuer = secret("IOS_APP_STORE_ISSUER_ID");
const privateKey = secret("IOS_APP_STORE_KEY_P8");
const groupName = process.env["IOS_TESTFLIGHT_GROUP"]?.trim();
if (!appStore && !groupName) throw new Error("Missing IOS_TESTFLIGHT_GROUP.");
const client = await createAppStoreConnectClient(keyId, issuer, privateKey, { redact, safe });
const { api, list } = client;
const resourceId = z.object({ id: z.string().min(1) });
const buildSchema = resourceId.extend({
  attributes: z.object({
    version: z.string(), processingState: z.enum(["PROCESSING", "VALID", "FAILED", "INVALID"]),
    buildAudienceType: z.enum(["INTERNAL_ONLY", "APP_STORE_ELIGIBLE"]).nullable(),
    usesNonExemptEncryption: z.boolean().nullable(), expired: z.boolean(),
  }),
});
const groupSchema = resourceId.extend({
  attributes: z.object({ name: z.string(), isInternalGroup: z.boolean(), hasAccessToAllBuilds: z.boolean() }),
});
const profileSchema = z.object({
  UUID: z.string().uuid(), Name: z.string().min(1),
  TeamIdentifier: z.array(z.string().regex(/^[A-Z0-9]{10}$/)).length(1),
  DeveloperCertificates: z.array(z.string().min(1)).length(1),
  Entitlements: z.record(z.string(), z.unknown()), ExpirationDate: z.string(),
  ProvisionedDevices: z.array(z.string()).optional(), ProvisionsAllDevices: z.boolean().optional(),
});
const uploadIdentity = z.object({
  appId: z.string().min(1), bundleId: z.string().regex(/^[A-Za-z0-9.-]+$/), releaseTag: z.literal(tag),
  sourceRevision: z.string().regex(/^[a-f0-9]{40}$/), buildNumber: z.string().regex(/^[1-9]\d{0,3}$/),
});
const receiptSchema = z.discriminatedUnion("internalOnly", [
  uploadIdentity.extend({ internalOnly: z.literal(false), draftId: z.string().min(1) }),
  uploadIdentity.extend({
    internalOnly: z.literal(true), groupId: z.string().min(1), appName: z.string(),
    signingCertificateSHA1: z.string().regex(/^[A-F0-9]{40}$/), teamId: z.string().regex(/^[A-Z0-9]{10}$/),
    profileUUID: z.string().uuid(),
  }),
]);
type UploadReceipt = z.infer<typeof receiptSchema>;

let originalSearchList: string[] | undefined;
let installedProfile: string | undefined;
let ownsProfile = false;
let profileBytes: Buffer | undefined;

async function readLinuxIosProjectSettings(): Promise<{ bundleId: string; product: string }> {
  const project = await Bun.file("native/Clanky.xcodeproj/project.pbxproj").text();
  const configurations = [...project.matchAll(
    /isa = XCBuildConfiguration;\s*(?:baseConfigurationReference = [A-F0-9]+;\s*)?buildSettings = \{([^{}]*)\};\s*name = Release;/g,
  )].map((match) => match[1]!);
  const common = configurations[0];
  const target = configurations.find((settings) => /\bSDKROOT = iphoneos;/.test(settings));
  if (!common || !target) throw new Error("Unable to read the Xcode Release iOS configuration.");
  const combined = `${target}\n${common}`;
  const getSetting = (name: string) => {
    const value = combined.match(new RegExp(`^\\s*${name} = ([^;]+);`, "m"))?.[1]?.trim();
    if (!value) throw new Error(`Missing Xcode iOS build setting: ${name}`);
    return value.replace(/^"(.*)"$/, "$1");
  };
  return {
    bundleId: getSetting("PRODUCT_BUNDLE_IDENTIFIER"),
    product: getSetting("PRODUCT_NAME"),
  };
}

async function archiveAndUpload(work: string, keychain: string): Promise<UploadReceipt> {
  const sourceRevision = (await run(["git", "rev-parse", "HEAD"], true)).trim();
  if (expectedSource && sourceRevision !== expectedSource) {
    throw new Error("The checked-out iOS source does not match the selected publication source.");
  }
  const native: string[] = ["-project", "native/Clanky.xcodeproj", "-scheme", "Clanky-iOS",
    "-configuration", "Release", "-destination", "generic/platform=iOS"];
  let bundleId: string;
  let product: string;
  if (isLinux) {
    ({ bundleId, product } = await readLinuxIosProjectSettings());
  } else {
    const settings = z.array(z.object({
      target: z.string(),
      buildSettings: z.object({ PRODUCT_BUNDLE_IDENTIFIER: z.string(), PRODUCT_NAME: z.string() }),
    })).parse(JSON.parse(await run(["xcodebuild", "-showBuildSettings", "-json", ...native, "CODE_SIGNING_ALLOWED=NO"], true)));
    const target = settings.filter((setting) => setting.target === "Clanky-iOS");
    if (target.length !== 1 || !target[0]) throw new Error("Expected exactly one Clanky-iOS build target.");
    bundleId = target[0].buildSettings.PRODUCT_BUNDLE_IDENTIFIER;
    product = target[0].buildSettings.PRODUCT_NAME;
  }
  if (!/^[A-Za-z0-9.-]+$/.test(bundleId) || !/^[A-Za-z0-9._-]+$/.test(product)) {
    throw new Error("Invalid iOS bundle identifier or product name.");
  }
  const encoded = secret("IOS_PROVISIONING_PROFILE_BASE64").replace(/\s/g, "");
  profileBytes = Buffer.from(encoded, "base64");
  if (!profileBytes.length || profileBytes.toString("base64") !== encoded) {
    throw new Error("Invalid provisioning profile Base64.");
  }
  const profilePath = join(work, "profile.mobileprovision");
  await writeFile(profilePath, profileBytes, { mode: 0o600 });
  const decoded = join(work, "decoded-profile.plist");
  if (isLinux) {
    await run(["openssl", "cms", "-verify", "-noverify", "-inform", "DER", "-in", profilePath, "-out", decoded]);
    await chmod(decoded, 0o600);
  } else {
    await writeFile(decoded, await run(["security", "cms", "-D", "-i", profilePath], true), { mode: 0o600 });
  }
  const profile = profileSchema.parse(JSON.parse(await run(["python3", "-c", `
import base64, datetime, json, plistlib, sys
with open(sys.argv[1], "rb") as stream:
    p = plistlib.load(stream)
p["DeveloperCertificates"] = [base64.b64encode(c).decode() for c in p["DeveloperCertificates"]]
p["ExpirationDate"] = p["ExpirationDate"].replace(tzinfo=datetime.timezone.utc).isoformat()
keys = ["UUID", "Name", "TeamIdentifier", "DeveloperCertificates", "Entitlements",
        "ExpirationDate", "ProvisionedDevices", "ProvisionsAllDevices"]
print(json.dumps({k: p[k] for k in keys if k in p}))
`, decoded], true)));
  const team = profile.TeamIdentifier[0]!;
  const appIdentifier = `${team}.${bundleId}`;
  const expiration = Date.parse(profile.ExpirationDate);
  if (!Number.isFinite(expiration) || expiration <= Date.now() || profile.ProvisionedDevices !== undefined
    || profile.ProvisionsAllDevices === true || profile.Entitlements["get-task-allow"] !== false
    || profile.Entitlements["beta-reports-active"] !== true
    || profile.Entitlements["application-identifier"] !== appIdentifier) {
    throw new Error("The profile must be unexpired App Store Connect distribution for the actual iOS app/team.");
  }
  const certificate = new X509Certificate(Buffer.from(profile.DeveloperCertificates[0]!, "base64"));
  if (Date.parse(certificate.validFrom) > Date.now() || Date.parse(certificate.validTo) <= Date.now()) {
    throw new Error("The iOS Distribution certificate is not currently valid.");
  }
  const identity = certificate.fingerprint.replaceAll(":", "");
  const apps = await list("/v1/apps", resourceId.extend({
    attributes: z.object({ name: z.string(), bundleId: z.string() }),
  }), { "filter[bundleId]": bundleId });
  if (apps.length !== 1 || !apps[0]) throw new Error(`Expected one existing App Store Connect app for ${bundleId}.`);
  const app = apps[0];
  let draftId: string | undefined;
  if (appStore) {
    const notes = process.env["IOS_RELEASE_NOTES_JSON"];
    if (notes === undefined) throw new Error("Missing IOS_RELEASE_NOTES_JSON from the selected GitHub release.");
    draftId = await ensureAppStoreVersion(client, app.id, version!, z.string().parse(JSON.parse(notes)));
  }
  let group: z.infer<typeof groupSchema> | undefined;
  if (!appStore) {
    const groups = (await list(`/v1/apps/${app.id}/betaGroups`, groupSchema))
      .filter((group) => group.attributes.name === groupName);
    if (groups.length !== 1 || !groups[0] || !groups[0].attributes.isInternalGroup
      || !groups[0].attributes.hasAccessToAllBuilds) {
      throw new Error(`Expected the existing internal-only ${groupName} group with automatic distribution enabled.`);
    }
    group = groups[0];
    const testers = await list(`/v1/betaGroups/${group.id}/betaTesters`, resourceId);
    if (!testers.length) throw new Error("The internal group has no testers.");
  }
  const filters = { "filter[app]": app.id, "filter[preReleaseVersion.version]": version!,
    "filter[preReleaseVersion.platform]": "IOS" };
  const previous = await list("/v1/builds", buildSchema, filters);
  let greatest = 0;
  for (const build of previous) {
    if (!/^[1-9]\d{0,3}(?:\.\d{1,2}){0,2}$/.test(build.attributes.version)) {
      throw new Error(`Cannot safely increment the existing Apple build number ${build.attributes.version}.`);
    }
    greatest = Math.max(greatest, Number(build.attributes.version.split(".")[0]));
  }
  const buildNumber = String(greatest + 1);
  if (greatest >= 9999) throw new Error("This marketing version has exhausted Apple's four-digit major build component.");
  console.error(`Preparing iOS ${version} (${buildNumber}) from ${sourceRevision} for ${appStore ? "App Store review and automatic release" : "internal TestFlight"}.`);

  const receipt = receiptSchema.parse({
    appId: app.id, bundleId, releaseTag: tag, sourceRevision, buildNumber,
    ...(appStore ? { internalOnly: false, draftId } : {
      internalOnly: true, groupId: group?.id, appName: app.attributes.name,
      signingCertificateSHA1: identity, teamId: team, profileUUID: profile.UUID,
    }),
  });

  if (isLinux) {
    const linuxIdentity = await prepareLinuxIdentity(work, "IOS", "Apple Distribution:");
    if (linuxIdentity.sha1 !== identity || linuxIdentity.teamId !== team) {
      throw new Error("Exactly the profile's valid Apple Distribution identity must match the CI signing certificate.");
    }
    await run([
      process.execPath, "scripts/build-apple.ts", "ios-linux",
      "--configuration", "Release", "--frontend-version", frontendVersion,
    ], false, {
      ...process.env,
      IOS_MARKETING_VERSION: version!,
      IOS_BUILD_NUMBER: buildNumber,
      IOS_NON_EXEMPT_ENCRYPTION: "false",
      IOS_INTERNAL_TESTING_ONLY: appStore ? "" : "true",
    });
    const builtApp = resolve("dist/apple/ios-linux/xtool", `${product}.app`);
    const payloadRoot = join(work, "ipa-stage");
    const stagedApp = join(payloadRoot, "Payload", `${product}.app`);
    await mkdir(join(payloadRoot, "Payload"), { recursive: true });
    await cp(builtApp, stagedApp, { recursive: true, dereference: false, verbatimSymlinks: true });
    await writeFile(join(stagedApp, "embedded.mobileprovision"), profileBytes, { mode: 0o644 });
    const expectedEntitlements = buildIosDistributionEntitlements(team, bundleId, profile.Entitlements);
    const entitlementsPath = join(work, "ios-distribution.entitlements");
    await writePlistXml(expectedEntitlements, entitlementsPath);
    await chmod(entitlementsPath, 0o600);
    await run([
      "rcodesign", "sign",
      "--pem-file", linuxIdentity.pemPath,
      "--entitlements-xml-file", entitlementsPath,
      "--timestamp-url", "http://timestamp.apple.com/ts01",
      stagedApp,
    ]);

    async function verifyLinuxIosApp(appPath: string) {
      const infoRaw = await readPlistJson(join(appPath, "Info.plist"));
      const info = z.object({
        CFBundleIdentifier: z.literal(bundleId),
        CFBundleShortVersionString: z.literal(version!),
        CFBundleVersion: z.literal(buildNumber),
        CFBundleExecutable: z.string().regex(/^[A-Za-z0-9._-]+$/),
        CFBundleSupportedPlatforms: z.tuple([z.literal("iPhoneOS")]),
        ITSAppUsesNonExemptEncryption: z.literal(false),
        TFInternalTestingOnly: appStore ? z.undefined() : z.literal(true),
      }).parse(infoRaw);
      await run([process.execPath, "scripts/verify-ios-settings.ts", appPath]);
      await verifyAppleFrontend(join(appPath, "Web"), sourceRevision, frontendVersion);
      const binaryPath = join(appPath, info.CFBundleExecutable);
      const header = new Uint8Array(await Bun.file(binaryPath).slice(0, 8).arrayBuffer());
      assertThinArm64MachO(header, binaryPath);
      if (!(await readFile(join(appPath, "embedded.mobileprovision"))).equals(profileBytes!)) {
        throw new Error("The signed app embeds a different provisioning profile.");
      }
      if (!(await Bun.file(join(appPath, "_CodeSignature/CodeResources")).exists())) {
        throw new Error("The signed iOS app is missing _CodeSignature/CodeResources.");
      }
      const entries = await inspectRcodesign(binaryPath);
      const machos = entries.map((entry) => entry.entity?.mach_o?.signature).filter((sig) => sig !== undefined);
      if (machos.length !== 1 || !machos[0]) {
        throw new Error(`Expected exactly one arm64 Mach-O signature on ${binaryPath}.`);
      }
      const sig = machos[0];
      const signer = sig.cms?.signers?.[0];
      if (!signer?.signature_verifies || !signer.time_stamp_token) {
        throw new Error(`Invalid CMS signature or missing timestamp token on ${binaryPath}.`);
      }
      const leaf = findAppleLeafSigningCertificate(sig.cms?.certificates, "Apple Distribution:", team);
      if (!leaf) {
        throw new Error(`Unexpected Apple Distribution certificate or Team ID on ${binaryPath}.`);
      }
      const slots = new Set((sig.blobs ?? []).map((blob) => blob.slot ?? ""));
      if (![...slots].some((slot) => slot.startsWith("Entitlements"))
        || ![...slots].some((slot) => slot.startsWith("DER Entitlements"))) {
        throw new Error(`Signed iOS executable is missing XML or DER entitlements blobs: ${binaryPath}.`);
      }
      const xml = normalizeEntitlementsPlist(sig.entitlements_plist).trim();
      if (!xml) throw new Error(`Missing signed entitlements on ${binaryPath}.`);
      const entitlements = await parsePlistXmlJson(xml);
      if (entitlements["application-identifier"] !== appIdentifier || entitlements["get-task-allow"] !== false
        || entitlements["beta-reports-active"] !== true
        || entitlements["com.apple.developer.team-identifier"] !== team) {
        throw new Error("Invalid App Store Connect distribution entitlements.");
      }
      if (Object.entries(entitlements).some(([name, value]) => !isEntitlementPermitted(value, profile.Entitlements[name]))) {
        throw new Error("The signed app requests entitlements not authorized by the profile.");
      }
    }

    await verifyLinuxIosApp(stagedApp);
    const ipa = join(work, `${product}.ipa`);
    const zipChild = Bun.spawn(["zip", "-ryq", ipa, "Payload"], { cwd: payloadRoot, stdout: "pipe", stderr: "pipe" });
    const [zipStderr, zipCode] = await Promise.all([new Response(zipChild.stderr).text(), zipChild.exited]);
    if (zipCode !== 0) throw new Error(`zip failed (${zipCode}): ${safe(zipStderr)}`);
    const extracted = join(work, "verified-ipa");
    await mkdir(extracted, { recursive: true });
    await run(["unzip", "-q", ipa, "-d", extracted]);
    await verifyLinuxIosApp(join(extracted, "Payload", `${product}.app`));

    console.error(`Uploading verified iOS ${version} (${buildNumber}) via App Store Connect API; ${appStore ? "App Review submission and automatic release will follow processing" : "no external distribution or App Store submission"}.`);
    const ipaBytes = new Uint8Array(await Bun.file(ipa).arrayBuffer());
    const uploadResult = await uploadIosIpaToAppStoreConnect({
      client,
      appId: app.id,
      version: version!,
      buildNumber,
      ipaPath: ipa,
      ipaBytes,
    });
    console.error(`App Store Connect build upload ${uploadResult.buildUploadId} reached state ${uploadResult.state}.`);
    return receipt;
  }

  originalSearchList = (await run(["security", "list-keychains", "-d", "user"], true))
    .split("\n").map((line) => line.trim()).filter(Boolean).map((line) => z.string().parse(JSON.parse(line)));
  await importIdentity(keychain, "IOS");
  await run(["security", "list-keychains", "-d", "user", "-s", keychain, ...originalSearchList]);
  const identities = await run(["security", "find-identity", "-v", "-p", "codesigning", keychain]);
  const matches = [...identities.matchAll(/^\s*\d+\)\s+([A-F0-9]{40})\s+"Apple Distribution:/gm)];
  if (matches.length !== 1 || matches[0]?.[1] !== identity) {
    throw new Error("Exactly the profile's valid Apple Distribution identity must be available in the CI keychain.");
  }
  installedProfile = join(homedir(), "Library/Developer/Xcode/UserData/Provisioning Profiles", `${profile.UUID}.mobileprovision`);
  await mkdir(dirname(installedProfile), { recursive: true });
  if (await Bun.file(installedProfile).exists()) {
    if (!(await readFile(installedProfile)).equals(profileBytes)) throw new Error("Refusing to replace an existing provisioning profile.");
  } else {
    const handle = await open(installedProfile, "wx", 0o600);
    ownsProfile = true;
    try { await handle.writeFile(profileBytes); } finally { await handle.close(); }
  }
  await run([process.execPath, "scripts/build-apple.ts", "assets", "--frontend-version", frontendVersion]);
  const archive = join(work, `${product}.xcarchive`);
  await run(["xcodebuild", "-quiet", ...native, "-derivedDataPath", join(work, "build"),
    "-archivePath", archive, "ARCHS=arm64", "CODE_SIGN_STYLE=Manual",
    `DEVELOPMENT_TEAM=${team}`, `CODE_SIGN_IDENTITY=${identity}`,
    `PROVISIONING_PROFILE_SPECIFIER=${profile.UUID}`, `OTHER_CODE_SIGN_FLAGS=--keychain ${keychain}`,
    `MARKETING_VERSION=${version}`, `CURRENT_PROJECT_VERSION=${buildNumber}`,
    "GENERATE_INFOPLIST_FILE=YES", "INFOPLIST_KEY_ITSAppUsesNonExemptEncryption=NO", "archive"]);

  async function verify(appPath: string) {
    await run(["codesign", "--verify", "--deep", "--strict", appPath]);
    const info = z.object({
      CFBundleIdentifier: z.literal(bundleId), CFBundleShortVersionString: z.literal(version!),
      CFBundleVersion: z.literal(buildNumber), CFBundleExecutable: z.string().regex(/^[A-Za-z0-9._-]+$/),
      CFBundleSupportedPlatforms: z.tuple([z.literal("iPhoneOS")]), ITSAppUsesNonExemptEncryption: z.literal(false),
    }).parse(JSON.parse(await run(["plutil", "-convert", "json", "-o", "-", join(appPath, "Info.plist")], true)));
    await run([process.execPath, "scripts/verify-ios-settings.ts", appPath]);
    await verifyAppleFrontend(join(appPath, "Web"), sourceRevision, frontendVersion);
    if ((await run(["lipo", "-archs", join(appPath, info.CFBundleExecutable)], true)).trim() !== "arm64") {
      throw new Error("The distribution app must contain exactly the arm64 device architecture.");
    }
    if (!(await readFile(join(appPath, "embedded.mobileprovision"))).equals(profileBytes!)) {
      throw new Error("The signed app embeds a different provisioning profile.");
    }
    const prefix = join(work, "verified-certificate-");
    await run(["codesign", "-d", `--extract-certificates=${prefix}`, appPath]);
    if (new X509Certificate(await readFile(`${prefix}0`)).fingerprint.replaceAll(":", "") !== identity) {
      throw new Error("The signed app uses a different Distribution certificate.");
    }
    const entitlementPath = join(work, "verified-entitlements.plist");
    await writeFile(entitlementPath, await run(["codesign", "-d", "--entitlements", "-", "--xml", appPath], true), { mode: 0o600 });
    const entitlements = z.record(z.string(), z.unknown()).parse(
      JSON.parse(await run(["plutil", "-convert", "json", "-o", "-", entitlementPath], true)));
    if (entitlements["application-identifier"] !== appIdentifier || entitlements["get-task-allow"] !== false
      || entitlements["beta-reports-active"] !== true
      || entitlements["com.apple.developer.team-identifier"] !== team) {
      throw new Error("Invalid App Store Connect distribution entitlements.");
    }
    if (Object.entries(entitlements).some(([name, value]) => !isEntitlementPermitted(value, profile.Entitlements[name]))) {
      throw new Error("The signed app requests entitlements not authorized by the profile.");
    }
  }
  await verify(join(archive, "Products/Applications", `${product}.app`));
  const options = join(work, "ExportOptions.plist");
  await writeFile(options, JSON.stringify({
    method: "app-store-connect", destination: "export", teamID: team, signingStyle: "manual",
    signingCertificate: identity, provisioningProfiles: { [bundleId]: profile.UUID },
    manageAppVersionAndBuildNumber: false, ...(!appStore && { testFlightInternalTestingOnly: true }),
  }), { mode: 0o600 });
  await run(["plutil", "-convert", "xml1", options]);
  await chmod(options, 0o600);
  const exported = join(work, "export");
  await run(["xcodebuild", "-quiet", "-exportArchive", "-archivePath", archive,
    "-exportPath", exported, "-exportOptionsPlist", options]);
  const files = (await readdir(exported)).filter((file) => file.endsWith(".ipa"));
  if (files.length !== 1 || !files[0]) throw new Error("Expected exactly one exported App Store Connect IPA.");
  const ipa = join(exported, files[0]);
  const extracted = join(work, "verified-ipa");
  await run(["ditto", "-x", "-k", ipa, extracted]);
  await verify(join(extracted, "Payload", `${product}.app`));
  const keys = join(work, "private_keys");
  await mkdir(keys, { mode: 0o700 });
  await writeFile(join(keys, `AuthKey_${keyId}.p8`), `${privateKey}\n`, { mode: 0o600 });
  console.error(`Uploading verified iOS ${version} (${buildNumber}); ${appStore ? "App Review submission and automatic release will follow processing" : "no external distribution or App Store submission"}.`);
  await run(["xcrun", "altool", "--upload-package", ipa, "--api-key", keyId, "--api-issuer", issuer],
    false, { ...process.env, API_PRIVATE_KEYS_DIR: keys });
  return receipt;
}

async function finishPublication(receipt: UploadReceipt) {
  const { appId, bundleId, sourceRevision, buildNumber } = receipt;
  if ((expectedSource && sourceRevision !== expectedSource) || receipt.internalOnly === appStore) {
    throw new Error("The iOS upload receipt does not match the selected source and distribution.");
  }
  const filters = { "filter[app]": appId, "filter[preReleaseVersion.version]": version!,
    "filter[preReleaseVersion.platform]": "IOS", "filter[version]": buildNumber };
  const deadline = Date.now() + 30 * 60_000;
  while (Date.now() < deadline) {
    const builds = await list("/v1/builds", buildSchema, filters);
    if (builds.length > 1) throw new Error("Apple returned multiple builds for the same marketing/build version.");
    const build = builds[0];
    if (build && build.attributes.version !== buildNumber) {
      throw new Error("Apple returned a different build number than the uploaded artifact.");
    }
    if (build?.attributes.processingState === "FAILED" || build?.attributes.processingState === "INVALID") {
      throw new Error(`Apple rejected build ${build.id}: ${build.attributes.processingState}.`);
    }
    if (build?.attributes.processingState === "VALID") {
      const audience = appStore ? "APP_STORE_ELIGIBLE" : "INTERNAL_ONLY";
      if (build.attributes.buildAudienceType !== audience
        || build.attributes.usesNonExemptEncryption !== false || build.attributes.expired) {
        throw new Error(`Apple did not confirm an unexpired ${audience} build with the declared OS-only encryption.`);
      }
      const prerelease = z.object({ data: resourceId.extend({
        attributes: z.object({ version: z.literal(version!), platform: z.literal("IOS") }),
      }) }).parse(await api(`/v1/builds/${build.id}/preReleaseVersion`));
      if (!prerelease.data.id) throw new Error("Missing processed iOS prerelease version.");
      if (!receipt.internalOnly) {
        const review = await submitAppStoreVersion(client, appId, version!, receipt.draftId, build.id);
        return { appId, bundleId, releaseTag: tag, version, frontendVersion, buildNumber,
          buildId: build.id, sourceRevision, configuration: "Release", architecture: "arm64",
          internalOnly: receipt.internalOnly, buildAudienceType: build.attributes.buildAudienceType,
          processingState: "VALID", ...review };
      }
      const detail = z.object({ data: resourceId.extend({
        attributes: z.object({ internalBuildState: z.string() }),
      }) }).parse(await api(`/v1/builds/${build.id}/buildBetaDetail`));
      if (["READY_FOR_BETA_TESTING", "IN_BETA_TESTING"].includes(detail.data.attributes.internalBuildState)) {
        const currentGroup = z.object({ data: groupSchema }).parse(await api(`/v1/betaGroups/${receipt.groupId}`)).data;
        if (currentGroup.attributes.name !== groupName
          || !currentGroup.attributes.isInternalGroup || !currentGroup.attributes.hasAccessToAllBuilds) {
          throw new Error("The selected automatic internal TestFlight group changed or is no longer available.");
        }
        const currentTesters = await list(`/v1/betaGroups/${receipt.groupId}/betaTesters`, resourceId);
        if (!currentTesters.length) throw new Error("The internal group has no testers.");
        return { appId, appName: receipt.appName, bundleId, releaseTag: tag, version, frontendVersion,
          buildNumber, buildId: build.id, sourceRevision, configuration: "Release", architecture: "arm64",
          signingCertificateSHA1: receipt.signingCertificateSHA1, teamId: receipt.teamId, profileUUID: receipt.profileUUID,
          internalOnly: receipt.internalOnly, buildAudienceType: build.attributes.buildAudienceType,
          internalGroupId: receipt.groupId, internalGroupName: groupName,
          internalTesterCount: currentTesters.length, processingState: "VALID",
          internalBuildState: detail.data.attributes.internalBuildState };
      }
      if (["EXPIRED", "INVALID", "MISSING_EXPORT_COMPLIANCE"].includes(detail.data.attributes.internalBuildState)) {
        throw new Error(`Internal TestFlight is unavailable: ${detail.data.attributes.internalBuildState}.`);
      }
    }
    await Bun.sleep(15_000);
  }
  throw new Error(appStore
    ? `Apple did not finish processing iOS ${version} (${buildNumber}) for App Store review within the deadline. Inspect the build before rerunning.`
    : `Apple did not make iOS ${version} (${buildNumber}) available to ${groupName} within the processing deadline.`);
}

async function upload(): Promise<UploadReceipt> {
  const work = await mkdtemp(join(process.env["RUNNER_TEMP"] ?? "/tmp", "clanky-ios-testflight-"));
  const keychain = join(work, "signing.keychain-db");
  let result: UploadReceipt | undefined;
  let failure: unknown;
  try {
    await chmod(work, 0o700);
    result = await archiveAndUpload(work, keychain);
  } catch (error) {
    failure = error;
  } finally {
    const cleanup: (() => Promise<unknown>)[] = [
      async () => {
        if (originalSearchList) await run(["security", "list-keychains", "-d", "user", "-s", ...originalSearchList]);
      },
      async () => { if (await Bun.file(keychain).exists()) await run(["security", "delete-keychain", keychain]); },
      async () => {
        if (ownsProfile && installedProfile) {
          if (!(await readFile(installedProfile)).equals(profileBytes!)) throw new Error("The owned profile changed; refusing to delete it.");
          await rm(installedProfile);
        }
      },
      async () => { await rm(work, { recursive: true, force: true }); },
    ];
    for (const action of cleanup) {
      try { await action(); } catch (error) {
        failure = failure ? new AggregateError([failure, error], "iOS upload and cleanup failed.") : error;
      }
    }
  }
  if (failure) throw failure;
  if (!result) throw new Error("The iOS upload did not produce a receipt.");
  return result;
}

function readUploadReceipt(): UploadReceipt {
  const receipt = process.env["IOS_UPLOAD_RECEIPT"];
  if (!receipt) throw new Error("Missing successful iOS upload receipt. Inspect App Store Connect before rerunning the upload.");
  return receiptSchema.parse(JSON.parse(receipt));
}

const receipt = completeOnly ? readUploadReceipt() : await upload();
console.log(JSON.stringify(uploadOnly ? receipt : await finishPublication(receipt)));
