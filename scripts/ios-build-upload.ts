import { basename } from "node:path";
import { z } from "zod";
import type { AppStoreConnectClient } from "./apple-distribution";

const uploadOperationSchema = z.object({
  method: z.string().min(1).default("PUT"),
  url: z.url(),
  length: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  partNumber: z.number().int().optional(),
  requestHeaders: z.array(z.object({ name: z.string().min(1), value: z.string() })).optional().default([]),
});

const buildUploadCreateResponseSchema = z.object({
  data: z.object({
    id: z.string().min(1),
    type: z.literal("buildUploads"),
  }),
});

const buildUploadFileResponseSchema = z.object({
  data: z.object({
    id: z.string().min(1),
    type: z.literal("buildUploadFiles"),
    attributes: z.object({
      uploadOperations: z.array(uploadOperationSchema).optional(),
    }).optional(),
  }),
});

const buildUploadStateResponseSchema = z.object({
  data: z.object({
    id: z.string().min(1),
    attributes: z.object({
      state: z.object({
        state: z.enum(["AWAITING_UPLOAD", "PROCESSING", "FAILED", "COMPLETE"]).optional(),
        errors: z.array(z.object({
          code: z.string().optional(),
          description: z.string().optional(),
        })).optional(),
        warnings: z.array(z.object({
          code: z.string().optional(),
          description: z.string().optional(),
        })).optional(),
      }).optional(),
    }).optional(),
  }),
});

export function isEntitlementPermitted(actual: unknown, allowed: unknown): boolean {
  if (typeof actual === "string" && typeof allowed === "string") {
    return allowed.endsWith("*") ? actual.startsWith(allowed.slice(0, -1)) : actual === allowed;
  }
  if (Array.isArray(actual) && Array.isArray(allowed)) {
    return actual.every((value) => allowed.some((candidate) => isEntitlementPermitted(value, candidate)));
  }
  return actual === allowed;
}

export function buildIosDistributionEntitlements(
  teamId: string,
  bundleId: string,
  profileEntitlements: Record<string, unknown>,
): Record<string, unknown> {
  const appIdentifier = `${teamId}.${bundleId}`;
  const entitlements: Record<string, unknown> = {
    "application-identifier": appIdentifier,
    "beta-reports-active": true,
    "com.apple.developer.team-identifier": teamId,
    "get-task-allow": false,
  };
  if (isEntitlementPermitted([appIdentifier], profileEntitlements["keychain-access-groups"])) {
    entitlements["keychain-access-groups"] = [appIdentifier];
  }
  for (const [name, value] of Object.entries(entitlements)) {
    if (!isEntitlementPermitted(value, profileEntitlements[name])) {
      throw new Error(`Provisioning profile does not authorize required entitlement ${name}.`);
    }
  }
  return entitlements;
}

export function assertThinArm64MachO(header: Uint8Array, binaryPath: string): void {
  if (header.byteLength < 8) {
    throw new Error(`Executable is too small to be a Mach-O binary: ${binaryPath}.`);
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const magic = view.getUint32(0, true);
  // MH_MAGIC_64 (little-endian 0xfeedfacf) + CPU_TYPE_ARM64 (0x0100000c)
  if (magic !== 0xfeedfacf) {
    throw new Error(`Expected thin 64-bit Mach-O executable for ${binaryPath} (magic=0x${magic.toString(16)}).`);
  }
  const cpuType = view.getUint32(4, true);
  if (cpuType !== 0x0100000c) {
    throw new Error(`The distribution app must contain exactly the arm64 device architecture (${binaryPath}, cputype=0x${cpuType.toString(16)}).`);
  }
}

export async function uploadIosIpaToAppStoreConnect(options: {
  client: AppStoreConnectClient;
  appId: string;
  version: string;
  buildNumber: string;
  ipaPath: string;
  ipaBytes: Uint8Array;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<{ buildUploadId: string; buildUploadFileId: string; state: "PROCESSING" | "COMPLETE" }> {
  const {
    client, appId, version, buildNumber, ipaPath, ipaBytes,
    fetchImpl = fetch,
    sleepImpl = (ms) => Bun.sleep(ms),
    pollTimeoutMs = 5 * 60_000,
    pollIntervalMs = 5_000,
  } = options;
  const fileName = basename(ipaPath);
  if (!fileName.endsWith(".ipa") || ipaBytes.byteLength === 0) {
    throw new Error(`Invalid IPA artifact for App Store Connect upload: ${ipaPath}.`);
  }

  const uploadResponse = buildUploadCreateResponseSchema.parse(await client.api("/v1/buildUploads", "POST", {
    data: {
      type: "buildUploads",
      attributes: {
        cfBundleShortVersionString: version,
        cfBundleVersion: buildNumber,
        platform: "IOS",
      },
      relationships: {
        app: {
          data: { type: "apps", id: appId },
        },
      },
    },
  }));
  const buildUploadId = uploadResponse.data.id;

  const fileResponse = buildUploadFileResponseSchema.parse(await client.api("/v1/buildUploadFiles", "POST", {
    data: {
      type: "buildUploadFiles",
      attributes: {
        assetType: "ASSET",
        fileName,
        fileSize: ipaBytes.byteLength,
        uti: "com.apple.ipa",
      },
      relationships: {
        buildUpload: {
          data: { type: "buildUploads", id: buildUploadId },
        },
      },
    },
  }));
  const buildUploadFileId = fileResponse.data.id;
  const operations = [...(fileResponse.data.attributes?.uploadOperations ?? [])]
    .sort((left, right) => left.offset - right.offset);
  if (!operations.length) {
    throw new Error(`App Store Connect returned no upload operations for build upload ${buildUploadId}.`);
  }

  for (const op of operations) {
    if (op.offset + op.length > ipaBytes.byteLength) {
      throw new Error(`App Store Connect upload operation range exceeds IPA size (${op.offset}+${op.length} > ${ipaBytes.byteLength}).`);
    }
    const chunk = ipaBytes.subarray(op.offset, op.offset + op.length);
    const headers: Record<string, string> = {};
    for (const header of op.requestHeaders) {
      headers[header.name] = header.value;
    }
    let lastError: unknown;
    let uploadedChunk = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetchImpl(op.url, {
          method: op.method,
          headers,
          body: new Uint8Array(chunk),
          signal: AbortSignal.timeout(120_000),
        });
        if (res.ok) {
          uploadedChunk = true;
          break;
        }
        const errText = (await res.text()).slice(0, 1000);
        lastError = new Error(`Upload part ${op.partNumber ?? op.offset} failed (${res.status}): ${errText}`);
        if (res.status !== 408 && res.status !== 429 && res.status < 500) {
          break;
        }
      } catch (error) {
        lastError = error;
      }
      if (attempt < 3) await sleepImpl(attempt * 2_000);
    }
    if (!uploadedChunk) {
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    }
  }

  // App Store Connect buildUploadFiles commit requires MD5 file checksums (SHA_256 triggers HTTP 409).
  const md5Hex = new Bun.CryptoHasher("md5").update(ipaBytes).digest("hex");
  await client.api(`/v1/buildUploadFiles/${buildUploadFileId}`, "PATCH", {
    data: {
      type: "buildUploadFiles",
      id: buildUploadFileId,
      attributes: {
        uploaded: true,
        sourceFileChecksums: {
          file: {
            hash: md5Hex,
            algorithm: "MD5",
          },
        },
      },
    },
  });

  const deadline = Date.now() + pollTimeoutMs;
  while (Date.now() < deadline) {
    const status = buildUploadStateResponseSchema.parse(await client.api(`/v1/buildUploads/${buildUploadId}`));
    const state = status.data.attributes?.state?.state;
    const warnings = status.data.attributes?.state?.warnings ?? [];
    for (const warning of warnings) {
      console.warn(`App Store Connect upload warning (${warning.code ?? "warning"}): ${warning.description ?? ""}`);
    }
    if (state === "FAILED") {
      const errors = status.data.attributes?.state?.errors ?? [];
      throw new Error(`App Store Connect rejected build upload ${buildUploadId}: ${JSON.stringify(errors)}`);
    }
    if (state === "PROCESSING" || state === "COMPLETE") {
      return { buildUploadId, buildUploadFileId, state };
    }
    await sleepImpl(pollIntervalMs);
  }
  throw new Error(`App Store Connect build upload ${buildUploadId} stayed in AWAITING_UPLOAD past the timeout.`);
}
