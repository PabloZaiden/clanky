import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveAppDataDir } from "@pablozaiden/webapp/server";
import { z } from "zod";
import { automationManifestSchema } from "./automation-definition";
import { automationSdk } from "./automation-sdk";
import clanky from "./skills/clanky.md" with { type: "text" };
import automations from "./skills/clanky-automations.md" with { type: "text" };
import examples from "./skills/examples.json";

async function prepareSkills() {
  const root = join(resolveAppDataDir({ envPrefix: "CLANKY", appDirectoryName: ".clanky" }), "native");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const plugin = await mkdtemp(join(root, "clanky-skills-"));
  const directory = join(plugin, "skills");
  try {
    const schema = z.toJSONSchema(automationManifestSchema, { io: "input", reused: "ref" });
    const { declarations } = automationSdk();
    const references = join(directory, "clanky-automations", "references");
    const write = async (path: string, content: string) => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, content, { mode: 0o400, flag: "wx" });
    };
    const writes = await Promise.allSettled([
      write(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "clanky" })),
      write(join(directory, "clanky", "SKILL.md"), clanky),
      write(join(directory, "clanky-automations", "SKILL.md"), automations),
      write(join(references, "manifest.schema.json"), JSON.stringify(schema, null, 2)),
      write(join(references, "context.d.ts"), declarations),
      write(join(references, "examples.json"), JSON.stringify(examples, null, 2)),
    ]);
    const failure = writes.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
    return { plugin, directory };
  } catch (error) {
    await rm(plugin, { recursive: true });
    throw error;
  }
}

// One private, immutable bundle per execution process. Never include session data.
let bundle: ReturnType<typeof prepareSkills> | undefined;

export function harnessSkills() {
  return bundle ??= prepareSkills().catch(error => {
    bundle = undefined;
    throw error;
  });
}

export async function closeHarnessSkills() {
  if (!bundle) return;
  const { plugin } = await bundle;
  bundle = undefined;
  await rm(plugin, { recursive: true });
}
