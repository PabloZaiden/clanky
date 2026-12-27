import { join } from "node:path";

export async function instructionReport(instructions: string | null, roots: string[] = []) {
  const skills: string[] = [];
  for (const root of roots) {
    for await (const path of new Bun.Glob("*/SKILL.md").scan(root)) {
      const text = await Bun.file(join(root, path)).text();
      const name = /^name: (.+)$/m.exec(text)?.[1];
      if (name && /^description: .+/m.test(text)) skills.push(name);
    }
  }
  return `Agent instructions: ${JSON.stringify({ instructions, skills: skills.sort() })}`;
}
