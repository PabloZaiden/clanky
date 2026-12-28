import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { resolveAppDataDir } from "@pablozaiden/webapp/server";
import { z } from "zod";
import type { AgentSkillInventory } from "@/shared/agent-profile";
import { automationManifestSchema } from "./automation-definition";
import { automationSdk } from "./automation-sdk";
import clanky from "./skills/clanky.md" with { type: "text" };
import automations from "./skills/clanky-automations.md" with { type: "text" };
import examples from "./skills/examples.json";

export interface PreparedChatSkills {
  /** Local Claude plugin directories (each contains `.claude-plugin/plugin.json` and `skills/`). */
  plugins: string[];
  /** Skill root directories (each contains `<skill-name>/SKILL.md`). */
  directories: string[];
  /** Remove any per-chat staged directory. Safe to call multiple times. */
  cleanup: () => Promise<void>;
}

function safeSkillRelativePath(relPath: string): string {
  const normalized = posix.normalize(relPath.replaceAll("\\", "/")).replace(/^\/+/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`Invalid skill file path: ${relPath}`);
  }
  return normalized;
}

/**
 * Stage the effective skill roots and Claude plugin paths for a single conversation.
 * When `inventory` is omitted, returns Clanky's shared base skill bundle.
 */
export async function prepareChatSkills(
  inventory?: AgentSkillInventory,
): Promise<PreparedChatSkills> {
  const inheritBase = inventory?.inheritBase !== false;
  const bundles = inventory?.bundles ?? [];
  const base = inheritBase ? await harnessSkills() : undefined;

  if (bundles.length === 0) {
    return {
      plugins: base ? [base.plugin] : [],
      directories: base ? [base.directory] : [],
      cleanup: async () => {},
    };
  }

  const root = join(resolveAppDataDir({ envPrefix: "CLANKY", appDirectoryName: ".clanky" }), "native");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const plugin = await mkdtemp(join(root, "clanky-agent-skills-"));
  const directory = join(plugin, "skills");
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await rm(plugin, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    const write = async (filePath: string, content: string) => {
      await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      await writeFile(filePath, content, { mode: 0o400, flag: "wx" });
    };
    const tasks: Promise<void>[] = [
      write(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "clanky-agent" })),
    ];
    for (const skill of bundles) {
      const skillName = safeSkillRelativePath(skill.name);
      for (const [relPath, content] of Object.entries(skill.files)) {
        const safeRel = safeSkillRelativePath(relPath);
        tasks.push(write(join(directory, skillName, safeRel), content));
      }
    }
    const results = await Promise.allSettled(tasks);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
    return {
      plugins: [...(base ? [base.plugin] : []), plugin],
      directories: [...(base ? [base.directory] : []), directory],
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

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
