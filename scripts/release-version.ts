export type Version = [bigint, bigint, bigint];

const repositoryDirectory = `${import.meta.dir}/..`;
const stableTagPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const legacyRollingPattern = /^\d+\.\d+\.\d+-main-\d{4}(?:-\d{2}){4}-[a-f0-9]{7}$/;
const monthlyRollingPattern = /^((?:0|[1-9]\d?)\.(?:[1-9]|1[0-2])\.(?:0|[1-9]\d*))-((?:0[1-9]|[12]\d|3[01])-(?:[01]\d|2[0-3])-[0-5]\d-[a-f0-9]{7})$/;

export async function github(args: string[]): Promise<string> {
  const child = Bun.spawn(["gh", ...args], {
    cwd: repositoryDirectory,
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `gh ${args.join(" ")} failed (${exitCode}): ${stderr.trim() || stdout.trim()}`,
    );
  }
  return stdout.trim();
}

export function parseVersion(tag: string): Version | null {
  const match = stableTagPattern.exec(tag);
  return match ? [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)] : null;
}

export function compareVersions(candidate: Version, current: Version): number {
  for (const index of [0, 1, 2] as const) {
    if (candidate[index] !== current[index]) {
      return candidate[index] > current[index] ? 1 : -1;
    }
  }
  return 0;
}

export async function latestVersion(repository: string): Promise<Version> {
  const tags = await github([
    "api",
    `repos/${repository}/releases?per_page=100`,
    "--paginate",
    "--jq",
    ".[] | select(.draft == false and .prerelease == false) | .tag_name",
  ]);
  let latest: Version | null = null;
  for (const tag of tags.split("\n")) {
    const version = parseVersion(tag);
    if (version && (!latest || compareVersions(version, latest) > 0)) {
      latest = version;
    }
  }
  if (!latest) {
    throw new Error("No published stable vX.Y.Z release found.");
  }
  return latest;
}

export function formatVersion(version: Version): string {
  return `v${version.join(".")}`;
}

function releaseMonth(now: Date): [year: bigint, month: bigint] {
  return [BigInt(now.getUTCFullYear() % 100), BigInt(now.getUTCMonth() + 1)];
}

export async function nextStableTag(repository: string, now = new Date()): Promise<string> {
  const [year, month] = releaseMonth(now);
  const tags = await github([
    "api", `repos/${repository}/git/matching-refs/tags/v${year}.${month}.?per_page=100`, "--paginate",
    "--jq", '.[] | .ref | ltrimstr("refs/tags/")',
  ]);
  let next = 0n;
  for (const tag of tags.split("\n")) {
    const version = parseVersion(tag);
    if (version && version[0] === year && version[1] === month && version[2] >= next) {
      next = version[2] + 1n;
    }
  }
  return formatVersion([year, month, next]);
}

export function rollingVersionParts(version: string): { core: string; suffix: string } | null {
  const match = monthlyRollingPattern.exec(version);
  return match?.[1] && match[2] ? { core: match[1], suffix: match[2] } : null;
}

export function isRollingVersion(version: string): boolean {
  return legacyRollingPattern.test(version) || monthlyRollingPattern.test(version);
}

export async function rollingVersion(repository: string, revision: string, now = new Date()): Promise<string> {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("A rolling build requires a full commit SHA.");
  const iso = now.toISOString();
  const [year, month] = releaseMonth(now);
  const day = iso.slice(0, 10);
  const releases = await github([
    "api", `repos/${repository}/releases?per_page=100`, "--paginate",
    "--jq", `.[] | select(.draft == false and .prerelease == false and ((.published_at // "") | startswith("${day}T"))) | [.tag_name, .published_at] | @tsv`,
  ]);
  let counter = 0n;
  let latestPublication = 0;
  for (const line of releases.split("\n")) {
    const [tag, publishedAt] = line.split("\t");
    const version = parseVersion(tag ?? "");
    if (!version || version[0] !== year || version[1] !== month) continue;
    const publication = Date.parse(publishedAt ?? "");
    if (!Number.isFinite(publication)) throw new Error(`Invalid GitHub publication date for ${tag}.`);
    if (publication > now.getTime() || publication < latestPublication
      || (publication === latestPublication && version[2] <= counter)) continue;
    latestPublication = publication;
    counter = version[2];
  }
  const suffix = iso.slice(8, 16).replace("T", "-").replace(":", "-");
  return `${year}.${month}.${counter}-${suffix}-${revision.slice(0, 7)}`;
}

if (import.meta.main) {
  const [revision, repository, ...extra] = Bun.argv.slice(2);
  if (!revision || !repository || !/^[\w.-]+\/[\w.-]+$/.test(repository) || extra.length) {
    throw new Error("Usage: bun scripts/release-version.ts <revision> <repository>");
  }
  console.log(await rollingVersion(repository, revision));
}
