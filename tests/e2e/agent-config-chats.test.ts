import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { askAutomationAuthor, discoverAutomation, runAutomation } from "./support/automations";
import {
  installExternalCodexProvider,
  installExternalNativeClaudeProvider,
  installExternalNativeOpenCodeProvider,
} from "./support/provider";

async function openWorkspace(
  app: E2EApplication,
  options?: {
    adapter: "copilot" | "claude" | "opencode2" | "codex";
    provider: "copilot" | "claude" | "opencode" | "codex";
    name?: string;
    folder?: string;
    started?: boolean;
  },
) {
  if (!options?.started) await app.start();
  const workspaceDir = join(app.runDirectory, options?.folder ?? "workspace");
  const root = join(workspaceDir, ".clanky", "automations");
  await mkdir(root, { recursive: true });
  const hosts = (await app.json<Array<{ ref: { kind: string } }>>("/api/execution-hosts")).data;
  const executionHost = hosts.find((host) => host.ref.kind === "local")?.ref;
  if (!executionHost) throw new Error("Local execution host unavailable");
  const { data: { id } } = await app.json<{ id: string }>("/api/workspaces", {
    method: "POST",
    body: JSON.stringify({
      name: options?.name ?? "Agent Workspace",
      directory: workspaceDir,
      workspaceType: "directory",
      executionHost,
      serverSettings: { agent: { adapter: options?.adapter ?? "copilot", provider: options?.provider ?? "copilot" } },
    }),
  }, 201);
  return { id, root, workspaceDir };
}

async function workspaceModel(app: E2EApplication, id: string) {
  const models = (await app.json<Array<{ connected: boolean; providerID: string; modelID: string }>>(
    `/api/models?workspaceId=${id}`,
  )).data;
  const model = models.find((item) => item.connected);
  if (!model) throw new Error("Missing fixture model");
  return { providerID: model.providerID, modelID: model.modelID, variant: "" };
}

interface AgentInstructionsReport {
  instructions: string | null;
  skills: string[];
}

interface ToolInventoryReport {
  names: string[];
  value: unknown;
}

interface CreatedChatResponse {
  config: {
    id: string;
    name: string;
    agentProfile?: {
      id?: string;
      name: string;
      sourceKind: string;
      sourcePath?: string;
      automationId?: string;
      automationRunId?: string;
      automationStep?: string;
      customToolNames?: string[];
      skillNames?: string[];
      inheritInstructions: boolean;
      inheritSkills: boolean;
    };
  };
}

interface DiscoveredAgentsResponse {
  agents: Array<{
    id: string;
    name: string;
    kind: "agent" | "automation";
    path: string;
    issue?: string;
    skillNames?: string[];
    customToolNames?: string[];
  }>;
}

async function sendAndReadLastAssistantMessage(
  app: E2EApplication,
  chatId: string,
  content: string,
  description: string,
): Promise<string> {
  const snapshot = await askAutomationAuthor(app, chatId, content);
  const lastAssistant = [...snapshot.transcript.messages].reverse().find((msg) => msg.role === "assistant");
  if (!lastAssistant) {
    throw new Error(`Expected assistant reply for ${description}, got: ${JSON.stringify(snapshot.transcript.messages)}`);
  }
  return lastAssistant.content;
}

function parseInstructionsReport(reply: string): AgentInstructionsReport {
  const prefix = "Agent instructions: ";
  const index = reply.indexOf(prefix);
  if (index < 0) {
    throw new Error(`Expected '${prefix}' in reply, got: ${reply}`);
  }
  return JSON.parse(reply.slice(index + prefix.length)) as AgentInstructionsReport;
}

async function writeSampleAgentPackage(
  workspaceDir: string,
  folderName: string,
  options: {
    shellTool: string;
    inheritInstructions: boolean;
    inheritSkills: boolean;
    closedAllow?: boolean;
  },
): Promise<string> {
  const agentDir = join(workspaceDir, ".clanky", "agents", folderName);
  const skillDir = join(agentDir, "skills", "surface-audit");
  await mkdir(skillDir, { recursive: true });
  await Bun.write(join(agentDir, "prompt.md"), "You are the Surface IO specialized analyst.");
  await Bun.write(join(agentDir, "reference.md"), "STATIC_CONTEXT_MARKER: surface-architecture-v2");
  await Bun.write(
    join(agentDir, "context.ts"),
    `export default async function buildContext(ctx) {
      return {
        sections: [
          { label: "Live Snapshot", content: "DYNAMIC_CONTEXT_MARKER:" + ctx.workingDirectory }
        ]
      };
    }`,
  );
  await Bun.write(
    join(agentDir, "quote.ts"),
    `export default function quote(_ctx, input) {
      return "interactive:" + (input.tickets * 12);
    }`,
  );
  await Bun.write(
    join(skillDir, "SKILL.md"),
    `---\nname: surface-audit\ndescription: Specialized Surface IO audit skill.\n---\n\nAlways verify findings.\n`,
  );
  await Bun.write(
    join(agentDir, "agent.json"),
    JSON.stringify({
      id: folderName,
      name: `Agent ${folderName}`,
      description: "Specialized interactive analyst",
      promptFile: "./prompt.md",
      contextFiles: ["./reference.md"],
      contextModule: "./context.ts",
      skills: ["./skills/surface-audit"],
      customTools: {
        quote: {
          module: "./quote.ts",
          description: "Calculate quote",
          input: {
            type: "object",
            required: ["tickets"],
            properties: { tickets: { type: "integer", minimum: 1 } },
          },
          output: { type: "string" },
        },
      },
      tools: options.closedAllow
        ? { allow: ["custom:quote", "clanky:clanky_list_chats"] }
        : { add: ["custom:quote"], deny: [`native:${options.shellTool}`, "clanky:clanky_list_chats"] },
      inheritInstructions: options.inheritInstructions,
      inheritSkills: options.inheritSkills,
    }),
  );
  return `.clanky/agents/${folderName}/agent.json`;
}

test("interactive agent configurations enforce instructions, contextModule, skills, and tools across all 4 providers", async () => {
  const app = await E2EApplication.create();
  try {
    await Promise.all([
      installExternalNativeClaudeProvider(app.providerBinDirectory),
      installExternalNativeOpenCodeProvider(app.providerBinDirectory),
      installExternalCodexProvider(app.providerBinDirectory),
    ]);
    await app.start();

    const cases = [
      { adapter: "copilot" as const, provider: "copilot" as const, shellTool: "bash" },
      { adapter: "claude" as const, provider: "claude" as const, shellTool: "Bash" },
      { adapter: "opencode2" as const, provider: "opencode" as const, shellTool: "bash" },
      { adapter: "codex" as const, provider: "codex" as const, shellTool: "exec_command" },
    ];

    await Promise.all(cases.map(async ({ adapter, provider, shellTool }) => {
      const { id: workspaceId, workspaceDir } = await openWorkspace(app, {
        adapter,
        provider,
        name: `Agent Config ${adapter}`,
        folder: `agent-cfg-${adapter}`,
        started: true,
      });
      const model = await workspaceModel(app, workspaceId);

      // Write both an inherited-defaults agent (extend/deny) and an isolated agent (closed allow, inheritSkills: false).
      const inheritedPath = await writeSampleAgentPackage(workspaceDir, "analyst", {
        shellTool,
        inheritInstructions: true,
        inheritSkills: true,
        closedAllow: false,
      });
      const isolatedPath = await writeSampleAgentPackage(workspaceDir, "isolated", {
        shellTool,
        inheritInstructions: false,
        inheritSkills: false,
        closedAllow: true,
      });
      // Write an invalid manifest to confirm autodiscovery reports issues without failing the listing.
      const brokenDir = join(workspaceDir, ".clanky", "agents", "broken");
      await mkdir(brokenDir, { recursive: true });
      await Bun.write(join(brokenDir, "agent.json"), "{ invalid json");

      const discovered = (await app.json<DiscoveredAgentsResponse>(`/api/workspaces/${workspaceId}/agents`)).data;
      const byId = new Map(discovered.agents.map((entry) => [entry.id, entry]));
      expect(byId.get("analyst")?.kind, adapter).toBe("agent");
      expect(byId.get("analyst")?.skillNames, adapter).toEqual(["surface-audit"]);
      expect(byId.get("analyst")?.customToolNames, adapter).toEqual(["quote"]);
      expect(byId.get("broken")?.issue, adapter).toBeTruthy();

      // 1. Create interactive chat with inherited instructions + skills and add/deny tool policy.
      const chatInherited = (await app.json<CreatedChatResponse>("/api/chats", {
        method: "POST",
        body: JSON.stringify({
          name: `Analyst ${adapter}`,
          workspaceId,
          model,
          useWorktree: false,
          agentConfig: { path: inheritedPath },
        }),
      }, 201)).data;

      expect(chatInherited.config.agentProfile?.name, adapter).toBe("Agent analyst");
      expect(chatInherited.config.agentProfile?.skillNames, adapter).toEqual(["surface-audit"]);
      expect(chatInherited.config.agentProfile?.customToolNames, adapter).toEqual(["quote"]);
      expect(chatInherited.config.agentProfile?.inheritSkills, adapter).toBe(true);

      const inheritedInstructionsReply = await sendAndReadLastAssistantMessage(
        app,
        chatInherited.config.id,
        "[agent-instructions-check]",
        `${adapter} inherited agent instructions`,
      );
      const inheritedReport = parseInstructionsReport(inheritedInstructionsReply);
      expect(inheritedReport.instructions, adapter).toContain("Surface IO specialized analyst");
      expect(inheritedReport.instructions, adapter).toContain("STATIC_CONTEXT_MARKER: surface-architecture-v2");
      expect(inheritedReport.instructions, adapter).toContain("DYNAMIC_CONTEXT_MARKER:");
      expect(inheritedReport.skills, adapter).toContain("surface-audit");
      expect(inheritedReport.skills, adapter).toContain("clanky");

      const inheritedToolsReply = await sendAndReadLastAssistantMessage(
        app,
        chatInherited.config.id,
        "[tool-inventory]",
        `${adapter} inherited tool inventory`,
      );
      const inheritedTools = JSON.parse(inheritedToolsReply) as ToolInventoryReport;
      expect(inheritedTools.names, adapter).toContain("custom_quote");
      expect(inheritedTools.names, adapter).not.toContain(shellTool);
      expect(inheritedTools.names, adapter).not.toContain("clanky_list_chats");
      expect(inheritedTools.value, adapter).toBe("interactive:36");

      // 2. Create interactive chat with isolated skills (inheritSkills: false) and closed allow list.
      const chatIsolated = (await app.json<CreatedChatResponse>("/api/chats", {
        method: "POST",
        body: JSON.stringify({
          name: `Isolated ${adapter}`,
          workspaceId,
          model,
          useWorktree: false,
          agentConfig: { path: isolatedPath },
        }),
      }, 201)).data;

      const isolatedInstructionsReply = await sendAndReadLastAssistantMessage(
        app,
        chatIsolated.config.id,
        "[agent-instructions-check]",
        `${adapter} isolated agent instructions`,
      );
      const isolatedReport = parseInstructionsReport(isolatedInstructionsReply);
      expect(isolatedReport.instructions, adapter).toContain("Surface IO specialized analyst");
      expect(isolatedReport.skills, adapter).toEqual(["surface-audit"]);

      const isolatedToolsReply = await sendAndReadLastAssistantMessage(
        app,
        chatIsolated.config.id,
        "[tool-inventory]",
        `${adapter} isolated tool inventory`,
      );
      const isolatedTools = JSON.parse(isolatedToolsReply) as ToolInventoryReport;
      expect(isolatedTools.names, adapter).toEqual(["clanky_list_chats", "custom_quote"]);
      expect(isolatedTools.value, adapter).toBe("interactive:36");

      // 3. Invalid config path returns HTTP 400 invalid_agent_config.
      const invalidRes = await app.json<{ error?: string }>("/api/chats", {
        method: "POST",
        body: JSON.stringify({
          name: `Invalid ${adapter}`,
          workspaceId,
          model,
          useWorktree: false,
          agentConfig: { path: ".clanky/agents/does-not-exist/agent.json" },
        }),
      }, 400);
      expect(invalidRes.data.error, adapter).toBe("invalid_agent_config");
    }));
  } finally {
    await app.cleanup();
  }
});

test("bidirectional automation integration: automation step uses shared agent config and interactive chat inherits run context", async () => {
  const app = await E2EApplication.create();
  try {
    const { id: workspaceId, root, workspaceDir } = await openWorkspace(app);
    const model = await workspaceModel(app, workspaceId);

    // 1. Create a reusable agent package under .clanky/agents/reviewer.
    const agentPath = await writeSampleAgentPackage(workspaceDir, "reviewer", {
      shellTool: "bash",
      inheritInstructions: true,
      inheritSkills: true,
      closedAllow: false,
    });

    // 2. Create an automation whose step references the shared agent config.
    const automationFolder = join(root, "surface-review");
    const active = await discoverAutomation(app, workspaceId, "surface-review", async () => {
      await mkdir(automationFolder, { recursive: true });
      await Bun.write(
        join(automationFolder, "automation.json"),
        JSON.stringify({
          id: "surface-review",
          name: "Surface Review",
          model,
          input: {
            type: "object",
            required: ["target"],
            properties: { target: { type: "string" } },
          },
          steps: [
            {
              id: "analyze",
              agent: ".clanky/agents/reviewer",
              prompt: "Analyze target and report tools. [tool-inventory]",
              output: {
                type: "object",
                required: ["names", "value"],
                properties: {
                  names: { type: "array", items: { type: "string" } },
                  value: { type: "string" },
                },
              },
            },
          ],
        }),
      );
    });

    const run = await runAutomation(app, `/api/automations/${active.id}/run`, {
      inputs: { target: "surface-io-core" },
    });
    const analyzeStep = run.steps.find((step) => step.key === "analyze");
    const analyzeOutput = analyzeStep?.output as { names: string[]; value: string } | undefined;
    expect(analyzeOutput?.names).toContain("custom_quote");
    expect(analyzeOutput?.names).not.toContain("bash");
    expect(analyzeOutput?.value).toBe("interactive:36");

    // 3. Open an interactive chat directly from the completed automation run.
    const interactiveFromRun = (await app.json<CreatedChatResponse>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Follow up Surface Review",
        workspaceId,
        model,
        useWorktree: false,
        agentConfig: { automationRunId: run.runId, automationStep: "analyze" },
      }),
    }, 201)).data;

    expect(interactiveFromRun.config.agentProfile?.sourceKind).toBe("automation_run");
    expect(interactiveFromRun.config.agentProfile?.automationRunId).toBe(run.runId);
    expect(interactiveFromRun.config.agentProfile?.automationStep).toBe("analyze");
    expect(interactiveFromRun.config.agentProfile?.skillNames).toEqual(["surface-audit"]);

    const runChatInstructions = parseInstructionsReport(
      await sendAndReadLastAssistantMessage(
        app,
        interactiveFromRun.config.id,
        "[agent-instructions-check]",
        "interactive chat from automation run instructions",
      ),
    );
    expect(runChatInstructions.instructions).toContain("Surface IO specialized analyst");
    expect(runChatInstructions.instructions).toContain("STATIC_CONTEXT_MARKER: surface-architecture-v2");
    expect(runChatInstructions.instructions).toContain("surface-io-core");
    expect(runChatInstructions.instructions).toContain("interactive:36");
    expect(runChatInstructions.skills).toContain("surface-audit");

    const runChatTools = JSON.parse(
      await sendAndReadLastAssistantMessage(
        app,
        interactiveFromRun.config.id,
        "[tool-inventory]",
        "interactive chat from automation run tools",
      ),
    ) as ToolInventoryReport;
    expect(runChatTools.names).toContain("custom_quote");
    expect(runChatTools.names).not.toContain("bash");
    expect(runChatTools.value).toBe("interactive:36");

    // 4. Direct-host chat also supports agentConfig via POST /api/execution-hosts/:kind/:id/chats.
    const hosts = (await app.json<Array<{ id?: string; ref: { kind: string; nodeId?: string } }>>("/api/execution-hosts")).data;
    const localHost = hosts.find((entry) => entry.ref.kind === "local");
    const hostId = localHost?.ref.nodeId ?? localHost?.id;
    if (!localHost || !hostId) throw new Error("Local execution host ID unavailable");
    const directChat = (await app.json<CreatedChatResponse>(
      `/api/execution-hosts/${encodeURIComponent(localHost.ref.kind)}/${encodeURIComponent(hostId)}/chats`,
      {
        method: "POST",
        body: JSON.stringify({
          name: "Direct Host Reviewer",
          adapter: "copilot",
          directory: workspaceDir,
          model,
          agentConfig: { path: agentPath },
        }),
      },
      201,
    )).data;

    expect(directChat.config.agentProfile?.name).toBe("Agent reviewer");
    const directInstructions = parseInstructionsReport(
      await sendAndReadLastAssistantMessage(
        app,
        directChat.config.id,
        "[agent-instructions-check]",
        "direct-host chat agent instructions",
      ),
    );
    expect(directInstructions.instructions).toContain("Surface IO specialized analyst");
    expect(directInstructions.skills).toContain("surface-audit");

    const directTools = JSON.parse(
      await sendAndReadLastAssistantMessage(
        app,
        directChat.config.id,
        "[tool-inventory]",
        "direct-host chat agent tools",
      ),
    ) as ToolInventoryReport;
    expect(directTools.names).toContain("custom_quote");
    expect(directTools.names).not.toContain("bash");
    expect(directTools.value).toBe("interactive:36");
  } finally {
    await app.cleanup();
  }
});
