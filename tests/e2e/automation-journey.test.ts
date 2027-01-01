import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { discoverAutomation, runAutomation } from "./support/automations";

test("discover and run a multi-step workspace automation producing structured output", async () => {
  const app = await E2EApplication.create();
  try {
    await app.start();
    const directory = join(app.runDirectory, "museum");
    const root = join(directory, ".clanky", "automations");
    await mkdir(root, { recursive: true });
    const hosts = (await app.json<Array<{ ref: { kind: string } }>>("/api/execution-hosts")).data;
    const executionHost = hosts.find(host => host.ref.kind === "local")?.ref;
    if (!executionHost) throw new Error("Local execution host unavailable");
    const { data: { id } } = await app.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Museum",
        directory,
        workspaceType: "directory",
        executionHost,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201);
    const models = (await app.json<Array<{ connected: boolean; providerID: string; modelID: string }>>(
      `/api/models?workspaceId=${id}`,
    )).data;
    const connected = models.find(item => item.connected);
    if (!connected) throw new Error("Missing fixture model");
    const model = { providerID: connected.providerID, modelID: connected.modelID, variant: "" };

    const folder = join(root, "exhibition");
    const proof = Bun.file(join(directory, "proof.txt"));
    const active = await discoverAutomation(app, id, "exhibition", async () => {
      await mkdir(folder);
      await Bun.write(join(folder, "translate.md"), "Translate the opening date. [exhibition-caption]");
      await Bun.write(join(folder, "rights.ts"), `export default () => ({ credit: "Demo Studio" });`);
      await Bun.write(join(folder, "proof.ts"), `import { writeFile } from "node:fs/promises";
        export default async function run(_ctx, { captions, credit }) {
          const text = [...captions.map(c => c.caption), credit].join("\\n");
          await writeFile("proof.txt", text);
          return { file: "proof.txt", lines: captions.length + 1 };
        }`);
      await Bun.write(join(folder, "automation.json"), JSON.stringify({
        id: "exhibition",
        name: "Exhibition",
        model,
        input: {
          type: "object",
          required: ["locales"],
          properties: {
            locales: {
              type: "array",
              items: { type: "object", required: ["locale"], properties: { locale: { type: "string" } } },
            },
          },
        },
        steps: [
          {
            id: "rights",
            module: "./rights.ts",
            output: { type: "object", required: ["credit"], properties: { credit: { type: "string" } } },
          },
          {
            id: "translate",
            each: { from: "$input.locales", key: "locale" },
            promptFile: "./translate.md",
            output: { type: "object", required: ["caption"], properties: { caption: { type: "string" } } },
          },
          {
            id: "proof",
            module: "./proof.ts",
            in: { captions: "$translate", credit: "$rights.credit" },
          },
        ],
      }));
    });

    const run = await runAutomation(app, `/api/automations/${active.id}/run`, {
      inputs: { locales: [{ locale: "fr" }, { locale: "it" }] },
    });
    expect(run.steps.find(step => step.key === "proof")?.output).toEqual({ file: "proof.txt", lines: 3 });
    expect(await proof.text()).toBe("Ouverture vendredi.\nApertura venerdi.\nDemo Studio");
  } catch (error) {
    console.error(await app.diagnostics());
    throw error;
  } finally {
    await app.cleanup();
  }
});
