import { z } from "zod";
import type { AppStoreConnectClient } from "./apple-distribution";
import {
  appStoreWhatsNewSchema,
  extractAppStoreReleaseNotes,
  readAppStoreReleaseNotes,
} from "./app-store-release-notes";
import { compareVersions, parseVersion } from "./release-version";

const resource = z.object({ id: z.string().min(1) });
const storeVersion = resource.extend({
  attributes: z.object({
    platform: z.literal("IOS"), versionString: z.string(), appVersionState: z.string(),
    copyright: z.string().nullish(), releaseType: z.string(),
  }),
});
const submission = resource.extend({
  attributes: z.object({ state: z.string(), submittedDate: z.string().nullable().optional() }),
});
const rejectedStates = new Set(["DEVELOPER_REJECTED", "REJECTED", "METADATA_REJECTED"]);
const editableStates = new Set(["PREPARE_FOR_SUBMISSION", ...rejectedStates]);
const publishedStates = new Set(["READY_FOR_DISTRIBUTION", "REPLACED_WITH_NEW_VERSION"]);
const localization = resource.extend({ attributes: z.object({
  locale: z.string(), description: z.string().nullish(), keywords: z.string().nullish(),
  supportUrl: z.string().nullish(), whatsNew: z.string().nullish(),
}) });
const betaBuildLocalization = resource.extend({
  attributes: z.object({
    locale: z.string().min(1),
    whatsNew: z.string().nullish(),
  }),
});
export const iosBuildSchema = resource.extend({
  attributes: z.object({
    version: z.string(),
    processingState: z.enum(["PROCESSING", "VALID", "FAILED", "INVALID"]),
    buildAudienceType: z.enum(["INTERNAL_ONLY", "APP_STORE_ELIGIBLE"]).nullable(),
    usesNonExemptEncryption: z.boolean().nullable(),
    expired: z.boolean(),
  }),
});

export type AppStoreDraftStageResult =
  | { status: "ready"; appStoreVersionId: string; releaseType: "AFTER_APPROVAL" }
  | { status: "needs_attention"; appStoreVersionId: string; releaseType: "AFTER_APPROVAL"; reason: string }
  | { status: "skipped"; reason: string };

export type TestFlightNotesSyncResult =
  | { synced: true; locale: string; localizationId: string }
  | { synced: false; reason: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseMarketingVersion(version: string) {
  const parts = version.split(".");
  while (parts.length < 3) parts.push("0");
  const parsed = parseVersion(`v${parts.join(".")}`);
  if (!parsed) throw new Error(`Cannot compare App Store iOS version ${version}.`);
  return parsed;
}

function parseBuildNumber(version: string): [number, number, number] {
  if (!/^\d+(?:\.\d+){0,2}$/.test(version)) {
    throw new Error(`Cannot compare Apple iOS build number ${version}.`);
  }
  const parts = version.split(".").map(Number);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function compareBuildNumbers(left: [number, number, number], right: [number, number, number]): number {
  for (let index = 0; index < 3; index++) {
    const diff = left[index]! - right[index]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

function getPublishedCopyright(versions: z.infer<typeof storeVersion>[], target: string): string {
  const [current, next] = versions.filter(row => row.attributes.appVersionState === "READY_FOR_DISTRIBUTION")
    .map(({ attributes }) => ({ ...attributes, version: parseMarketingVersion(attributes.versionString) }))
    .sort((left, right) => compareVersions(right.version, left.version));
  if (!current) {
    throw new Error("Cannot inherit the App Store listing: no distributed iOS version. Prepare the first App Store version manually.");
  }
  if (next && compareVersions(current.version, next.version) === 0) {
    throw new Error(`Apple returned multiple distributed iOS ${current.versionString} versions; cannot select a listing.`);
  }
  if (compareVersions(parseMarketingVersion(target), current.version) <= 0) {
    throw new Error(`iOS ${target} must be newer than the distributed version ${current.versionString}.`);
  }
  if (!current.copyright?.trim()) {
    throw new Error(`Distributed iOS ${current.versionString} is missing copyright; cannot inherit the App Store listing.`);
  }
  return current.copyright;
}

function requireEditableVersion(draft: z.infer<typeof storeVersion>, version: string) {
  if (draft.attributes.versionString !== version || !editableStates.has(draft.attributes.appVersionState)) {
    throw new Error(`iOS ${version} is not editable: ${draft.attributes.appVersionState}.`);
  }
}

async function appPrimaryLocale(client: AppStoreConnectClient, appId: string): Promise<string> {
  const app = z.object({ data: resource.extend({
    attributes: z.object({ primaryLocale: z.string().min(1) }),
  }) }).parse(await client.api(`/v1/apps/${appId}`)).data;
  return app.attributes.primaryLocale;
}

async function primaryLocalization(client: AppStoreConnectClient, appId: string, draftId: string) {
  const locale = await appPrimaryLocale(client, appId);
  const localizations = await client.list(`/v1/appStoreVersions/${draftId}/appStoreVersionLocalizations`, localization);
  const primary = localizations.filter(row => row.attributes.locale === locale);
  if (primary.length !== 1 || !primary[0]) throw new Error("Missing primary App Store localization.");
  return primary[0];
}

async function requireNoReview(client: AppStoreConnectClient, appId: string) {
  const reviews = await client.list("/v1/reviewSubmissions", submission, {
    "filter[app]": appId, "filter[platform]": "IOS",
    "filter[state]": "READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES,CANCELING,COMPLETING",
  });
  if (reviews.length) {
    throw new Error(`Resolve existing iOS review submission ${reviews[0]!.id} in App Store Connect before running publication again.`);
  }
}

export async function attachAppStoreBuild(
  client: AppStoreConnectClient,
  draftId: string,
  version: string,
  buildId: string,
  options?: { versionString?: string },
) {
  await client.api(`/v1/appStoreVersions/${draftId}`, "PATCH", {
    data: {
      type: "appStoreVersions",
      id: draftId,
      attributes: {
        ...(options?.versionString ? { versionString: options.versionString } : {}),
        releaseType: "AFTER_APPROVAL",
        earliestReleaseDate: null,
      },
      relationships: {
        build: { data: { type: "builds", id: buildId } },
      },
    },
  });
  const updated = z.object({ data: storeVersion }).parse(await client.api(`/v1/appStoreVersions/${draftId}`)).data;
  const linked = z.object({ data: resource }).parse(await client.api(`/v1/appStoreVersions/${draftId}/relationships/build`)).data;
  if (updated.id !== draftId || updated.attributes.releaseType !== "AFTER_APPROVAL" || linked.id !== buildId
    || updated.attributes.versionString !== version || !editableStates.has(updated.attributes.appVersionState)) {
    throw new Error("Apple did not confirm the intended build and automatic-after-approval release setting.");
  }
}

export async function syncTestFlightReleaseNotes(
  client: AppStoreConnectClient,
  appId: string,
  buildId: string,
  releaseNotes: string,
): Promise<TestFlightNotesSyncResult> {
  const extracted = extractAppStoreReleaseNotes(releaseNotes);
  const parsed = extracted === null ? null : appStoreWhatsNewSchema.safeParse(extracted);
  if (!parsed?.success) {
    return { synced: false, reason: "Release does not contain a valid App Store What's New section." };
  }
  const whatsNew = parsed.data;
  const locale = await appPrimaryLocale(client, appId);
  const existing = await client.list(`/v1/builds/${buildId}/betaBuildLocalizations`, betaBuildLocalization);
  const primary = existing.find(row => row.attributes.locale === locale);
  if (primary) {
    if (primary.attributes.whatsNew === whatsNew) {
      return { synced: true, locale, localizationId: primary.id };
    }
    const updated = z.object({ data: betaBuildLocalization }).parse(await client.api(
      `/v1/betaBuildLocalizations/${primary.id}`,
      "PATCH",
      {
        data: {
          type: "betaBuildLocalizations",
          id: primary.id,
          attributes: { whatsNew },
        },
      },
    )).data;
    if (updated.id !== primary.id || updated.attributes.whatsNew !== whatsNew) {
      throw new Error("Apple did not confirm the intended TestFlight release notes.");
    }
    return { synced: true, locale, localizationId: updated.id };
  }
  const created = z.object({ data: betaBuildLocalization }).parse(await client.api(
    "/v1/betaBuildLocalizations",
    "POST",
    {
      data: {
        type: "betaBuildLocalizations",
        attributes: { locale, whatsNew },
        relationships: { build: { data: { type: "builds", id: buildId } } },
      },
    },
  )).data;
  if (created.attributes.whatsNew !== whatsNew) {
    throw new Error("Apple did not confirm the intended TestFlight release notes.");
  }
  return { synced: true, locale, localizationId: created.id };
}

export async function selectPromotableTestFlightBuild(
  client: AppStoreConnectClient,
  appId: string,
  version: string,
) {
  const builds = await client.list("/v1/builds", iosBuildSchema, {
    "filter[app]": appId,
    "filter[preReleaseVersion.version]": version,
    "filter[preReleaseVersion.platform]": "IOS",
  });
  if (!builds.length) {
    throw new Error(`No TestFlight build found in App Store Connect for iOS ${version}. Wait for the release's TestFlight upload to finish first.`);
  }
  const sorted = builds
    .map(build => ({ build, parsed: parseBuildNumber(build.attributes.version) }))
    .sort((left, right) => compareBuildNumbers(right.parsed, left.parsed));
  if (sorted.length > 1 && compareBuildNumbers(sorted[0]!.parsed, sorted[1]!.parsed) === 0) {
    throw new Error(`Apple returned multiple builds for iOS ${version} (${sorted[0]!.build.attributes.version}).`);
  }
  const latest = sorted[0]!.build;
  if (latest.attributes.processingState === "PROCESSING") {
    throw new Error(`iOS ${version} (${latest.attributes.version}) is still processing in App Store Connect; wait for TestFlight processing to finish before promoting.`);
  }
  if (latest.attributes.processingState !== "VALID") {
    throw new Error(`Latest iOS ${version} build (${latest.attributes.version}) is ${latest.attributes.processingState} and cannot be promoted.`);
  }
  if (latest.attributes.expired) {
    throw new Error(`Latest TestFlight build for iOS ${version} (${latest.attributes.version}) has expired and cannot be promoted.`);
  }
  if (latest.attributes.buildAudienceType !== "APP_STORE_ELIGIBLE") {
    throw new Error(
      `Latest TestFlight build for iOS ${version} (${latest.attributes.version}) has audience ${latest.attributes.buildAudienceType ?? "unknown"} and cannot be promoted to the App Store. Publish a new stable release with an App Store-eligible TestFlight build first.`,
    );
  }
  if (latest.attributes.usesNonExemptEncryption !== false) {
    throw new Error(`Latest TestFlight build for iOS ${version} (${latest.attributes.version}) does not declare OS-only encryption (usesNonExemptEncryption=false).`);
  }
  z.object({
    data: resource.extend({
      attributes: z.object({ version: z.literal(version), platform: z.literal("IOS") }),
    }),
  }).parse(await client.api(`/v1/builds/${latest.id}/preReleaseVersion`));
  return {
    buildId: latest.id,
    buildNumber: latest.attributes.version,
    buildAudienceType: "APP_STORE_ELIGIBLE" as const,
    processingState: "VALID" as const,
  };
}

export async function ensureAppStoreVersion(
  client: AppStoreConnectClient,
  appId: string,
  version: string,
  releaseNotes: string,
  options?: { buildId?: string; validate?: boolean },
) {
  const validate = options?.validate ?? true;
  await requireNoReview(client, appId);
  const versions = await client.list(`/v1/apps/${appId}/appStoreVersions`, storeVersion, {
    "filter[platform]": "IOS",
  });
  const matching = versions.filter(row => row.attributes.versionString === version);
  if (matching.length > 1) throw new Error(`Apple returned multiple iOS ${version} versions.`);
  const pending = versions.filter(row => row.attributes.versionString !== version
    && !publishedStates.has(row.attributes.appVersionState));
  const [previous] = pending;
  if (previous && (pending.length !== 1 || matching.length
    || !editableStates.has(previous.attributes.appVersionState)
    || compareVersions(parseMarketingVersion(previous.attributes.versionString), parseMarketingVersion(version)) >= 0)) {
    const conflicts = pending.map(row => `${row.attributes.versionString} (${row.attributes.appVersionState})`).join(", ");
    throw new Error(`Resolve pending iOS ${conflicts} before publishing ${version}. No version was changed.`);
  }
  const isUpdate = versions.some(row => publishedStates.has(row.attributes.appVersionState));
  let draft = matching[0] ?? previous;
  let whatsNew: string | undefined;
  if (!draft) {
    const copyright = getPublishedCopyright(versions, version);
    whatsNew = readAppStoreReleaseNotes(releaseNotes);
    console.error(`Creating iOS ${version} from the current listing; inspect App Store Connect before rerunning if creation is interrupted.`);
    draft = z.object({ data: storeVersion }).parse(await client.api("/v1/appStoreVersions", "POST", { data: {
      type: "appStoreVersions",
      attributes: { platform: "IOS", versionString: version,
        copyright, releaseType: "MANUAL" },
      relationships: { app: { data: { type: "apps", id: appId } } },
    } })).data;
    console.error(`Created iOS ${version} draft ${draft.id}; inherited metadata will be validated before submission.`);
  } else if (previous && isUpdate) {
    whatsNew = readAppStoreReleaseNotes(releaseNotes);
  }
  requireEditableVersion(draft, previous?.attributes.versionString ?? version);
  const primary = await primaryLocalization(client, appId, draft.id);
  if (whatsNew === undefined && isUpdate && !primary.attributes.whatsNew?.trim()) {
    whatsNew = readAppStoreReleaseNotes(releaseNotes);
  }
  if (whatsNew !== undefined && primary.attributes.whatsNew !== whatsNew) {
    const updated = z.object({ data: localization }).parse(await client.api(
      `/v1/appStoreVersionLocalizations/${primary.id}`, "PATCH", { data: {
        type: "appStoreVersionLocalizations", id: primary.id, attributes: { whatsNew },
      } },
    )).data;
    if (updated.id !== primary.id || updated.attributes.whatsNew !== whatsNew) {
      throw new Error("Apple did not confirm the intended App Store What's New.");
    }
  }
  if (previous) {
    // Write release notes before renumbering so a rerun cannot reuse the new draft with stale notes.
    console.error(`Renumbering editable iOS ${previous.attributes.versionString} (${draft.id}) to ${version}; inspect App Store Connect if interrupted.`);
    if (options?.buildId) {
      await attachAppStoreBuild(client, draft.id, version, options.buildId, { versionString: version });
    } else {
      const updated = z.object({ data: storeVersion }).parse(await client.api(
        `/v1/appStoreVersions/${draft.id}`, "PATCH", { data: {
          type: "appStoreVersions", id: draft.id, attributes: { versionString: version },
        } },
      )).data;
      if (updated.id !== draft.id || updated.attributes.versionString !== version) {
        throw new Error("Apple did not confirm the intended App Store version number.");
      }
      requireEditableVersion(updated, version);
    }
  } else if (options?.buildId) {
    await attachAppStoreBuild(client, draft.id, version, options.buildId);
  }
  if (validate) {
    const preparedId = await prepareAppStoreVersion(client, appId, version);
    if (preparedId !== draft.id) throw new Error("The prepared App Store version changed during preparation.");
  }
  return draft.id;
}

export async function stageAppStoreVersion(
  client: AppStoreConnectClient,
  appId: string,
  version: string,
  releaseNotes: string,
  buildId: string,
): Promise<AppStoreDraftStageResult> {
  let draftId: string;
  try {
    draftId = await ensureAppStoreVersion(client, appId, version, releaseNotes, {
      buildId,
      validate: false,
    });
  } catch (error) {
    return { status: "skipped", reason: errorMessage(error) };
  }
  try {
    const preparedId = await prepareAppStoreVersion(client, appId, version);
    if (preparedId !== draftId) {
      throw new Error("The prepared App Store version changed during preparation.");
    }
    return { status: "ready", appStoreVersionId: draftId, releaseType: "AFTER_APPROVAL" };
  } catch (error) {
    return {
      status: "needs_attention",
      appStoreVersionId: draftId,
      releaseType: "AFTER_APPROVAL",
      reason: errorMessage(error),
    };
  }
}

export async function prepareAppStoreVersion(client: AppStoreConnectClient, appId: string, version: string) {
  const versions = await client.list(`/v1/apps/${appId}/appStoreVersions`, storeVersion, {
    "filter[platform]": "IOS", "filter[versionString]": version,
  });
  if (versions.length !== 1 || !versions[0]) {
    throw new Error(`Prepare exactly one iOS ${version} draft with its metadata and screenshots in App Store Connect first.`);
  }
  const draft = versions[0];
  requireEditableVersion(draft, version);
  if (!draft.attributes.copyright?.trim()) throw new Error(`iOS ${version} is missing copyright.`);
  await requireNoReview(client, appId);
  const primary = await primaryLocalization(client, appId, draft.id);
  const copy = primary.attributes;
  if (!copy.description?.trim() || !copy.keywords?.trim()
    || !z.url({ protocol: /^https?$/ }).safeParse(copy.supportUrl).success) {
    throw new Error("Complete the primary App Store description, keywords and support URL first.");
  }
  const published = await client.list(`/v1/apps/${appId}/appStoreVersions`, resource, {
    "filter[platform]": "IOS", "filter[appVersionState]": "READY_FOR_DISTRIBUTION,REPLACED_WITH_NEW_VERSION",
  });
  if (published.length && !copy.whatsNew?.trim()) {
    throw new Error("Complete the primary App Store release notes for this update first.");
  }
  const review = z.object({ data: resource.extend({ attributes: z.object({
    contactFirstName: z.string().min(1), contactLastName: z.string().min(1),
    contactEmail: z.email(), contactPhone: z.string().min(1), notes: z.string().min(1),
    demoAccountRequired: z.boolean(), demoAccountName: z.string().nullish(), demoAccountPassword: z.string().nullish(),
  }) }) }).parse(await client.api(`/v1/appStoreVersions/${draft.id}/appStoreReviewDetail`)).data.attributes;
  if (review.demoAccountRequired && (!review.demoAccountName?.trim() || !review.demoAccountPassword?.trim())) {
    throw new Error("Complete the required reviewer demo credentials in App Store Connect first.");
  }
  const sets = await client.list(`/v1/appStoreVersionLocalizations/${primary.id}/appScreenshotSets`,
    resource.extend({ attributes: z.object({ screenshotDisplayType: z.string() }) }));
  let iphone = false;
  let ipad = false;
  for (const set of sets) {
    const images = await client.list(`/v1/appScreenshotSets/${set.id}/appScreenshots`,
      resource.extend({ attributes: z.object({
        assetDeliveryState: z.object({ state: z.string() }).nullish(),
      }) }));
    if (images.some(image => image.attributes.assetDeliveryState?.state !== "COMPLETE")) {
      throw new Error(`Finish screenshot processing for ${set.attributes.screenshotDisplayType} first.`);
    }
    if (images.length) {
      iphone ||= set.attributes.screenshotDisplayType.startsWith("APP_IPHONE_");
      ipad ||= set.attributes.screenshotDisplayType.startsWith("APP_IPAD_");
    }
  }
  if (!iphone || !ipad) throw new Error("Upload completed primary-language screenshots for both iPhone and iPad first.");
  return draft.id;
}

export async function submitAppStoreVersion(
  client: AppStoreConnectClient,
  appId: string,
  version: string,
  draftId: string,
  buildId: string,
  options?: { sleepImpl?: (ms: number) => Promise<void> },
) {
  const sleepImpl = options?.sleepImpl ?? ((ms: number) => Bun.sleep(ms));
  if (await prepareAppStoreVersion(client, appId, version) !== draftId) {
    throw new Error("The prepared App Store version changed during preparation.");
  }
  await attachAppStoreBuild(client, draftId, version, buildId);
  await requireNoReview(client, appId);
  const created = z.object({ data: submission }).parse(await client.api("/v1/reviewSubmissions", "POST", { data: {
    type: "reviewSubmissions", attributes: { platform: "IOS" },
    relationships: { app: { data: { type: "apps", id: appId } } },
  } })).data;
  console.error(`Created review submission ${created.id}; inspect it before rerunning if any later step fails.`);
  if (created.attributes.state !== "READY_FOR_REVIEW") throw new Error("Unexpected new review submission state.");
  await client.api("/v1/reviewSubmissionItems", "POST", { data: {
    type: "reviewSubmissionItems", relationships: {
      reviewSubmission: { data: { type: "reviewSubmissions", id: created.id } },
      appStoreVersion: { data: { type: "appStoreVersions", id: draftId } },
    },
  } });
  const items = await client.list(`/v1/reviewSubmissions/${created.id}/items`, resource.extend({
    relationships: z.object({ appStoreVersion: z.object({ data: resource.nullable() }) }),
  }), { include: "appStoreVersion" });
  if (items.length !== 1 || items[0]?.relationships.appStoreVersion.data?.id !== draftId) {
    throw new Error("Review submission contains unexpected or unrelated items; no submission was sent.");
  }
  await client.api(`/v1/reviewSubmissions/${created.id}`, "PATCH", {
    data: { type: "reviewSubmissions", id: created.id, attributes: { submitted: true } },
  });
  const deadline = Date.now() + 2 * 60_000;
  while (Date.now() < deadline) {
    const current = z.object({ data: submission }).parse(await client.api(`/v1/reviewSubmissions/${created.id}`)).data;
    if (["WAITING_FOR_REVIEW", "IN_REVIEW", "COMPLETING", "COMPLETE"].includes(current.attributes.state)
      && current.attributes.submittedDate) {
      return { appStoreVersionId: draftId, reviewSubmissionId: current.id,
        reviewState: current.attributes.state, releaseType: "AFTER_APPROVAL" as const };
    }
    if (current.attributes.state !== "READY_FOR_REVIEW") {
      throw new Error(`Review submission ${current.id} needs attention: ${current.attributes.state}.`);
    }
    await sleepImpl(5_000);
  }
  throw new Error(`Apple did not confirm review submission ${created.id}; inspect it before rerunning. Submission was not retried.`);
}

export async function promoteTestFlightBuild(
  client: AppStoreConnectClient,
  options: {
    appId: string;
    bundleId: string;
    releaseTag: string;
    version: string;
    sourceRevision: string;
    releaseNotes: string;
    sleepImpl?: (ms: number) => Promise<void>;
  },
) {
  const { appId, bundleId, releaseTag, version, sourceRevision, releaseNotes, sleepImpl } = options;
  const selected = await selectPromotableTestFlightBuild(client, appId, version);
  const draftId = await ensureAppStoreVersion(client, appId, version, releaseNotes, {
    buildId: selected.buildId,
    validate: false,
  });
  const review = await submitAppStoreVersion(client, appId, version, draftId, selected.buildId, { sleepImpl });
  return {
    appId,
    bundleId,
    releaseTag,
    version,
    frontendVersion: releaseTag.slice(1),
    buildNumber: selected.buildNumber,
    buildId: selected.buildId,
    sourceRevision,
    internalOnly: false as const,
    buildAudienceType: selected.buildAudienceType,
    processingState: selected.processingState,
    ...review,
  };
}
