import { setTimeout as delay } from "node:timers/promises";
import { DefaultArtifactClient } from "@actions/artifact";

const name = process.env.PAGES_ARTIFACT_NAME;
const id = Number(process.env.PAGES_ARTIFACT_ID);
if (!name || !Number.isSafeInteger(id) || id <= 0) {
  throw new Error("The Pages upload did not provide an artifact name and ID.");
}

const initialDelayRaw = process.env.PAGES_ARTIFACT_INITIAL_DELAY_MS;
const initialDelayMs = initialDelayRaw ? Number(initialDelayRaw) : 0;
if (!Number.isFinite(initialDelayMs) || initialDelayMs < 0) {
  throw new Error(`Invalid PAGES_ARTIFACT_INITIAL_DELAY_MS: ${initialDelayRaw}`);
}

if (initialDelayMs > 0) {
  console.log(`Waiting ${initialDelayMs / 1_000}s before checking Pages artifact ${name} (ID ${id}).`);
  await delay(initialDelayMs);
}

// deploy-pages looks up artifacts by name using this same runtime listing.
// Require consecutive matching listings so eventually-consistent replicas settle.
const artifact = new DefaultArtifactClient();
const waitMs = 45_000;
const pollIntervalMs = 2_000;
const requiredConsecutiveHits = 3;
const deadline = performance.now() + waitMs;
let consecutiveHits = 0;

while (performance.now() < deadline) {
  const { artifacts } = await artifact.listArtifacts();
  const matches = artifacts.filter(candidate => candidate.name === name);
  if (matches.length > 0) {
    if (matches.length !== 1 || matches[0].id !== id) {
      throw new Error(`Listed artifact ${name} does not match the unique uploaded artifact ID ${id}.`);
    }
    consecutiveHits += 1;
    if (consecutiveHits >= requiredConsecutiveHits) {
      break;
    }
  } else if (consecutiveHits > 0) {
    console.log(
      `Pages artifact ${name} (ID ${id}) disappeared from listing after ${consecutiveHits} check(s); resetting stability check.`,
    );
    consecutiveHits = 0;
  }
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) {
    break;
  }
  await delay(Math.min(pollIntervalMs, remainingMs));
}

if (consecutiveHits < requiredConsecutiveHits) {
  throw new Error(
    `Uploaded Pages artifact ${name} (ID ${id}) did not stay visible across ${requiredConsecutiveHits} consecutive Actions listings within ${waitMs / 1_000}s.`,
  );
}
console.log(
  `Pages artifact ${name} (ID ${id}) is visible (${consecutiveHits}/${requiredConsecutiveHits} consecutive checks).`,
);
