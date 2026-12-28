import { expect, test } from "bun:test";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { discoverAutomation, runAutomation } from "./support/automations";
import {
  installExternalCodexProvider,
  installExternalNativeClaudeProvider,
  installExternalNativeOpenCodeProvider,
} from "./support/provider";

async function openWorkspace(
  app: E2EApplication,
  options?: { adapter: "copilot" | "claude" | "opencode2" | "codex"; provider: "copilot" | "claude" | "opencode" | "codex"; name?: string; folder?: string; started?: boolean },
) {
  if (!options?.started) await app.start();
  const directory = join(app.runDirectory, options?.folder ?? "museum");
  const root = join(directory, ".clanky", "automations");
  await mkdir(root, { recursive: true });
  const hosts = (await app.json<Array<{ ref: { kind: string } }>>("/api/execution-hosts")).data;
  const executionHost = hosts.find(host => host.ref.kind === "local")?.ref;
  if (!executionHost) throw new Error("Local execution host unavailable");
  const { data: { id } } = await app.json<{ id: string }>("/api/workspaces", {
    method: "POST", body: JSON.stringify({
      name: options?.name ?? "Museum", directory, workspaceType: "directory", executionHost,
      serverSettings: { agent: { adapter: options?.adapter ?? "copilot", provider: options?.provider ?? "copilot" } },
    }),
  }, 201);
  return { id, root, directory };
}

async function workspaceModel(app: E2EApplication, id: string) {
  const models = (await app.json<Array<{ connected: boolean; providerID: string; modelID: string }>>(
    `/api/models?workspaceId=${id}`,
  )).data;
  const model = models.find(item => item.connected);
  if (!model) throw new Error("Missing fixture model");
  return { providerID: model.providerID, modelID: model.modelID, variant: "" };
}

test("repair one missing translation without regenerating the other or publishing a partial proof", async () => {
  const app = await E2EApplication.create();
  const notices: unknown[] = [];
  const webhook = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      notices.push(await request.json());
      return new Response(null, { status: 204 });
    },
  });
  try {
    const { id, root, directory } = await openWorkspace(app);
    await app.json("/api/preferences/notifications", {
      method: "PUT", body: JSON.stringify({ webhookUrl: `http://127.0.0.1:${webhook.port}/proof` }),
    });
    const model = await workspaceModel(app, id);
    const folder = join(root, "exhibition");
    const prompt = join(folder, "translate.md");
    const proof = Bun.file(join(directory, "proof.txt"));
    const active = await discoverAutomation(app, id, "exhibition", async () => {
      await mkdir(folder);
      await Bun.write(prompt, "Translate the opening date. [exhibition-caption] [draft]");
      await Bun.write(join(folder, "rights.json"), '{"credit":"Demo Studio"}');
      await Bun.write(join(folder, "rights.ts"), `import rights from "./rights.json" with { type: "json" };
        export default () => rights;`);
      await Bun.write(join(folder, "proof.ts"), `import { writeFile } from "node:fs/promises";
        export default async function run(ctx, { captions, credit }) {
          const markdownContent = [...captions.map(c => c.caption), credit].join("\\n");
          await writeFile("proof.txt", markdownContent);
          const receipt = await ctx.clanky.sendNotification({ title: "Exhibition", shortDescription: "Proof ready", markdownContent });
          if (!receipt.ok) throw new Error(receipt.completion);
          return { file: "proof.txt", notice: receipt.status };
        }`);
      await Bun.write(join(folder, "automation.json"), JSON.stringify({
        id: "exhibition", name: "Exhibition", model,
        input: { type: "object", required: ["locales"], properties: { locales: { type: "array", items: {
          type: "object", required: ["locale"], properties: { locale: { type: "string" } },
        } } } },
        steps: [
          { id: "rights", module: "./rights.ts", output: {
            type: "object", required: ["credit"], properties: { credit: { type: "string" } },
          } },
          { id: "translate", each: { from: "$input.locales", key: "locale" }, promptFile: "./translate.md",
            output: { type: "object", required: ["caption"], properties: { caption: { type: "string", default: "Untitled" } } } },
          { id: "proof", module: "./proof.ts", in: { captions: "$translate", credit: "$rights.credit" } },
        ],
      }));
    });
    const path = `/api/automations/${active.id}`;
    await app.json(`${path}/run`, { method: "POST", body: "{}" }, 400);
    const inputs = { locales: [{ locale: "fr" }, { locale: "it" }] };
    const first = await runAutomation(app, `${path}/run`, { inputs }, "failed");
    expect(first.steps.find(s => s.key === "translate:it")?.error).toContain("result_missing");
    expect(first.steps.find(s => s.key === "translate:fr")?.output).toEqual({ caption: "Ouverture vendredi." });
    expect(first.steps.find(s => s.key === "proof")?.status).toBe("skipped");
    expect(await proof.exists()).toBe(false);
    expect(notices).toEqual([]);

    await discoverAutomation(app, id, "exhibition", async () => {
      await Bun.write(join(folder, "rights.json"), '{"credit":"New Studio"}');
      await Bun.write(prompt, "Translate and submit the opening date. [exhibition-caption]");
    }, current => current.source.revision !== active.source.revision);
    const restart = { runId: first.runId, step: "translate:it" };
    const { data: plan } = await app.json<{ changed: string[]; execute: string[]; token: string }>(`${path}/plan`, {
      method: "POST", body: JSON.stringify({ restart }),
    });
    expect(plan.changed).toEqual(["rights", "translate:fr"]);
    expect(plan.execute).toEqual(["translate:it", "proof"]);
    const repaired = await runAutomation(app, `${path}/run`, {
      restart: { ...restart, reuseChanged: plan.changed }, planToken: plan.token,
    });
    expect(repaired.steps.filter(s => s.status === "reused").map(s => s.key)).toEqual(["rights", "translate:fr"]);
    expect(await proof.text()).toBe("Ouverture vendredi.\nApertura venerdi.\nDemo Studio");
    expect(repaired.steps.find(step => step.key === "proof")?.output).toMatchObject({ notice: "accepted" });
    expect(notices).toEqual([{ title: "Exhibition", shortDescription: "Proof ready", markdownContent: await proof.text() }]);
  } finally {
    await webhook.stop(true);
    await app.cleanup();
  }
});

test("ticket agents can extend or replace their tools without sharing permissions", async () => {
  const app = await E2EApplication.create();
  try {
    const { id, root } = await openWorkspace(app);
    const folder = join(root, "tickets");
    const model = await workspaceModel(app, id);
    const extras = Array.from({ length: 127 }, (_, i) => `price${i}`);
    const agent = {
      prompt: "Quote three tickets and report available tools. [tool-inventory]",
      output: { type: "object", required: ["names", "value"], properties: {
        names: { type: "array", items: { type: "string" } }, value: { type: "string" },
      } },
    };
    const active = await discoverAutomation(app, id, "tickets", async () => {
      await mkdir(folder);
      await Bun.write(join(folder, "quote.ts"), `export default function quote(ctx, { tickets }) {
        if (ctx.stepKey === "bad") return 123;
        if (ctx.stepKey === "large") return "E".repeat(820_000);
        return ctx.stepKey + ": " + tickets * 12;
      }`);
      await Bun.write(join(folder, "automation.json"), JSON.stringify({
        id: "tickets", name: "Tickets", model,
        customTools: { ...Object.fromEntries(extras.map(id => [id, {
          module: "./quote.ts", description: id, input: { type: "object" }, output: { type: "string" },
        }])), quote: {
          module: "./quote.ts", description: "Ticket price", output: { type: "string" },
          input: { type: "object", required: ["tickets"], properties: { tickets: { type: "integer" } } },
        } },
        steps: [
          { ...agent, id: "extend", tools: {
            add: ["custom:quote", ...extras.map(id => `custom:${id}`)], deny: ["native:bash", "clanky:clanky_list_chats"],
          } },
          { ...agent, id: "only", tools: { allow: ["custom:quote", "native:view", "clanky:clanky_list_chats"], deny: ["native:view"] } },
          { ...agent, id: "closed", tools: { allow: [] } },
          { ...agent, id: "bad", tools: { allow: ["custom:quote"] } },
          { ...agent, id: "large", tools: { allow: ["custom:quote"] } },
          { ...agent, id: "default" },
        ],
      }));
    });
    const run = await runAutomation(app, `/api/automations/${active.id}/run`);
    const outputs = new Map(run.steps.map(step => [step.key, step.output as { names: string[]; value: string }]));
    expect(outputs.get("only")).toEqual({ names: ["clanky_list_chats", "custom_quote", "return_result"], value: "only: 36" });
    expect(outputs.get("closed")).toEqual({ names: ["return_result"], value: "none" });
    expect(outputs.get("bad")?.value).toBe("invalid_tool_output");
    expect(outputs.get("large")?.names).toEqual(["custom_quote", "return_result"]);
    expect(outputs.get("large")?.value).toBe("E".repeat(820_000));
    expect(outputs.get("default")?.names).not.toContain("custom_quote");
    expect(outputs.get("default")?.names).toContain("bash");
    expect(outputs.get("extend")?.value).toBe("extend: 36");
    expect(outputs.get("extend")?.names).toContain("view");
    expect(outputs.get("extend")?.names).toContain("clanky_list_workspaces");
    expect(outputs.get("extend")?.names.filter(name => name.startsWith("custom_"))).toHaveLength(128);
    expect(outputs.get("extend")?.names).not.toContain("bash");
    expect(outputs.get("extend")?.names).not.toContain("clanky_list_chats");
    const { data } = await app.json<{ transcript: { toolCalls: Array<{ name: string; completedAt?: string; hasOutput: boolean }> } }>(
      `/api/automation-runs/${run.runId}/snapshot?full=1`,
    );
    expect(data.transcript.toolCalls.some(call => call.name === "custom_quote" && call.completedAt && call.hasOutput)).toBe(true);
    await discoverAutomation(app, id, "tickets", async () => {
      await Bun.write(join(folder, "quote.ts"), `export default () => "New rate";`);
    }, item => item.source.revision !== active.source.revision);
    const plan = await app.json<{ changed: string[] }>(`/api/automations/${active.id}/plan`, {
      method: "POST", body: JSON.stringify({ restart: { runId: run.runId, step: "bad" } }),
    });
    expect(plan.data.changed.sort()).toEqual(["extend", "large", "only"]);
  } finally {
    await app.cleanup();
  }
});

test("automation tool policies are enforced consistently across Claude, OpenCode 2, and Codex", async () => {
  const app = await E2EApplication.create();
  try {
    await Promise.all([
      installExternalNativeClaudeProvider(app.providerBinDirectory),
      installExternalNativeOpenCodeProvider(app.providerBinDirectory),
      installExternalCodexProvider(app.providerBinDirectory),
    ]);
    await app.start();
    const cases = [
      { adapter: "claude" as const, provider: "claude" as const, shellTool: "Bash", readTool: "Read", probeTool: "Bash" },
      { adapter: "opencode2" as const, provider: "opencode" as const, shellTool: "bash", readTool: "read", probeTool: undefined },
      { adapter: "codex" as const, provider: "codex" as const, shellTool: "exec_command", readTool: "view_image", probeTool: "apply_patch" },
    ];
    await Promise.all(cases.map(async ({ adapter, provider, shellTool, readTool, probeTool }) => {
      const { id, root } = await openWorkspace(app, {
        adapter, provider, name: `Policy ${adapter}`, folder: `policy-${adapter}`, started: true,
      });
      const model = await workspaceModel(app, id);
      const output = {
        type: "object", required: ["names", "value"],
        properties: { names: { type: "array", items: { type: "string" } }, value: { type: "string" } },
      };
      const folder = join(root, "policy");
      const active = await discoverAutomation(app, id, "policy", async () => {
        await mkdir(folder);
        await Bun.write(join(folder, "quote.ts"), `export default function quote(ctx, { tickets }) {
          return ctx.stepKey + ": " + tickets * 12;
        }`);
        await Bun.write(join(folder, "automation.json"), JSON.stringify({
          id: "policy", name: "Policy", model,
          customTools: {
            quote: {
              module: "./quote.ts", description: "Ticket price", output: { type: "string" },
              input: { type: "object", required: ["tickets"], properties: { tickets: { type: "integer" } } },
            },
          },
          steps: [
            {
              id: "extend", output, prompt: "Report tools [tool-inventory]",
              tools: { add: ["custom:quote"], deny: [`native:${shellTool}`, "clanky:clanky_list_chats"] },
            },
            {
              id: "only", output, prompt: "Report tools [tool-inventory]",
              tools: { allow: ["custom:quote", `native:${readTool}`, "clanky:clanky_list_chats"], deny: [`native:${readTool}`] },
            },
            {
              id: "closed", output,
              prompt: probeTool ? `Report tools [tool-inventory] [probe-native:${probeTool}]` : "Report tools [tool-inventory]",
              tools: { allow: [] },
            },
            { id: "default", output, prompt: "Report tools [tool-inventory]" },
          ],
        }));
      });
      const run = await runAutomation(app, `/api/automations/${active.id}/run`);
      const outputs = new Map(run.steps.map(step => [step.key, step.output as { names: string[]; value: string }]));
      expect(outputs.get("only"), adapter).toEqual({ names: ["clanky_list_chats", "custom_quote", "return_result"], value: "only: 36" });
      expect(outputs.get("closed"), adapter).toEqual({ names: ["return_result"], value: probeTool ? "denied" : "none" });
      expect(outputs.get("default")?.names, adapter).not.toContain("custom_quote");
      expect(outputs.get("default")?.names, adapter).toContain(shellTool);
      expect(outputs.get("extend")?.value, adapter).toBe("extend: 36");
      expect(outputs.get("extend")?.names, adapter).toContain(readTool);
      expect(outputs.get("extend")?.names, adapter).toContain("clanky_list_workspaces");
      expect(outputs.get("extend")?.names, adapter).not.toContain(shellTool);
      expect(outputs.get("extend")?.names, adapter).not.toContain("clanky_list_chats");

      const unverifiedMcp = await discoverAutomation(app, id, "unverified-mcp", async () => {
        const badFolder = join(root, "unverified-mcp");
        await mkdir(badFolder);
        await Bun.write(join(badFolder, "automation.json"), JSON.stringify({
          id: "unverified-mcp", name: "Unverified MCP", model, prompt: "Check MCP",
          tools: { allow: ["mcp:missing:tool"] },
        }));
      });
      const failed = await runAutomation(app, `/api/automations/${unverifiedMcp.id}/run`, {}, "failed");
      expect(failed.steps[0]?.error, adapter).toContain("Verify the workspace MCP server");
    }));
  } finally {
    await app.cleanup();
  }
});

test("workspace schedules require opt-in and preserve a local pause across file moves", async () => {
  const app = await E2EApplication.create();
  try {
    const { id, root } = await openWorkspace(app);
    const folder = join(root, "classes");
    const write = (path: string, day: string) => Bun.write(join(path, "automation.json"), JSON.stringify({
      id: "classes", name: "Tomorrow's class", prompt: "Read classes.txt and remind me about tomorrow's class.",
      schedule: { startAtLocal: `2099-03-${day}T20:00`, timezone: "America/New_York", interval: { value: 1, unit: "days" } },
    }));
    const first = await discoverAutomation(app, id, "classes", async () => {
      await mkdir(folder);
      await write(folder, "01");
    });
    expect(first.enabled).toBe(false);
    expect(first.schedule?.nextRunAt).toBe("2099-03-02T01:00:00.000Z");
    const path = `/api/automations/${first.id}`;
    await app.json(`/api/workspaces/${id}/automations/settings`, { method: "PUT", body: '{"enabled":true}' });
    expect((await app.json<{ state: { nextRunAt: string } }>(path)).data.state.nextRunAt).toBe(first.schedule!.nextRunAt);
    await app.json(`${path}/pause`, { method: "POST" });
    const moved = await discoverAutomation(app, id, "classes", async () => {
      const next = join(root, "reminders");
      await rename(folder, next);
      await write(next, "22");
    }, current => current.source.folder === "reminders" && current.source.revision !== first.source.revision);
    expect(moved).toMatchObject({ id: first.id, paused: true, enabled: false });
    const resumed = await app.json<{ state: { nextRunAt: string } }>(`${path}/resume`, { method: "POST" });
    expect(resumed.data.state.nextRunAt).toBe("2099-03-23T00:00:00.000Z");
    expect((await app.json(`${path}/runs`)).data).toEqual([]);
  } finally {
    await app.cleanup();
  }
});
