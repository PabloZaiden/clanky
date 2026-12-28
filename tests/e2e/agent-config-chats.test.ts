import { expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { askAutomationAuthor, discoverAutomation, runAutomation } from "./support/automations";
import { createGitFixture, git } from "./support/git";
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

test("agent configuration edge cases: overlays, defaultModel, snapshot follow-ups, validation, and worktree checkout", async () => {
  const app = await E2EApplication.create();
  try {
    const { id: workspaceId, root, workspaceDir } = await openWorkspace(app);
    const model = await workspaceModel(app, workspaceId);

    // 1. Base agent with inheritInstructions: false, inheritSkills: false, defaultModel, and ./reference.md
    const baseAgentDir = join(workspaceDir, ".clanky", "agents", "strict-base");
    await mkdir(baseAgentDir, { recursive: true });
    await Bun.write(join(baseAgentDir, "reference.md"), "BASE_AGENT_REF_MARKER");
    await Bun.write(
      join(baseAgentDir, "agent.json"),
      JSON.stringify({
        id: "strict-base",
        name: "Strict Base",
        prompt: "STRICT_BASE_PROMPT_MARKER",
        contextFiles: ["./reference.md"],
        model,
        inheritInstructions: false,
        inheritSkills: false,
      }),
    );

    // 2. Chat creation omitting `model` succeeds via agent `defaultModel`.
    const defaultModelChat = (await app.json<CreatedChatResponse>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Default Model Chat",
        workspaceId,
        useWorktree: false,
        agentConfig: { path: ".clanky/agents/strict-base" },
      }),
    }, 201)).data;
    expect(defaultModelChat.config.agentProfile?.inheritInstructions).toBe(false);
    expect(defaultModelChat.config.agentProfile?.inheritSkills).toBe(false);

    // 3. Automation overlaying strict-base with its own ./reference.md, chat.promptFile, and `each` step.
    const autoDir = join(root, "overlay-flow");
    const active = await discoverAutomation(app, workspaceId, "overlay-flow", async () => {
      await mkdir(autoDir, { recursive: true });
      await Bun.write(join(autoDir, "reference.md"), "AUTOMATION_OVERLAY_REF_MARKER");
      await Bun.write(join(autoDir, "chat-overlay.md"), "CHAT_OVERLAY_PROMPT_FILE_MARKER");
      await Bun.write(
        join(autoDir, "automation.json"),
        JSON.stringify({
          id: "overlay-flow",
          name: "Overlay Flow",
          agent: ".clanky/agents/strict-base",
          contextFiles: ["./reference.md"],
          chat: {
            promptFile: "./chat-overlay.md",
          },
          model,
          input: {
            type: "object",
            required: ["items"],
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  required: ["id"],
                  properties: { id: { type: "string" } },
                },
              },
            },
          },
          steps: [
            {
              id: "inspect",
              each: { from: "$input.items", key: "id" },
              prompt: "Check item. [agent-instructions-check]",
            },
            {
              id: "agent_only",
              agent: ".clanky/agents/strict-base",
            },
          ],
        }),
      );
    });

    // Preserves base agent's inheritInstructions: false & loads BOTH ./reference.md files without shadowing.
    const overlayChat = (await app.json<CreatedChatResponse>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Overlay Direct Chat",
        workspaceId,
        model,
        useWorktree: false,
        agentConfig: { path: ".clanky/automations/overlay-flow" },
      }),
    }, 201)).data;
    expect(overlayChat.config.agentProfile?.inheritInstructions).toBe(false);
    expect(overlayChat.config.agentProfile?.inheritSkills).toBe(false);
    const overlayInstructions = parseInstructionsReport(
      await sendAndReadLastAssistantMessage(
        app,
        overlayChat.config.id,
        "[agent-instructions-check]",
        "overlay instructions check",
      ),
    );
    expect(overlayInstructions.instructions).toContain("STRICT_BASE_PROMPT_MARKER");
    expect(overlayInstructions.instructions).toContain("CHAT_OVERLAY_PROMPT_FILE_MARKER");
    expect(overlayInstructions.instructions).toContain("BASE_AGENT_REF_MARKER");
    expect(overlayInstructions.instructions).toContain("AUTOMATION_OVERLAY_REF_MARKER");

    // 4. Run the `each` + agent-only automation, verify step chat got shared agent instructions &
    // agent-only step did NOT send "undefined", then DELETE the shared base agent on disk and open
    // a follow-up chat using the trace key (`inspect:0`) to confirm snapshot rehydration and trace-key lookup.
    const run = await runAutomation(app, `/api/automations/${active.id}/run`, {
      inputs: { items: [{ id: "alpha" }] },
    });
    const traceRow = run.steps.find((step) => step.stepId === "inspect");
    const agentOnlyRow = run.steps.find((step) => step.stepId === "agent_only");
    expect(traceRow?.key).toBeTruthy();
    expect(traceRow?.chatId).toBeTruthy();
    expect(agentOnlyRow?.chatId).toBeTruthy();

    const stepSnapshot = (await app.json<{ transcript: { messages: Array<{ role: string; content: string }> } }>(
      `/api/chats/${encodeURIComponent(traceRow!.chatId!)}/snapshot?full=1`,
    )).data;
    const stepAssistant = [...stepSnapshot.transcript.messages].reverse().find((m) => m.role === "assistant");
    expect(stepAssistant).toBeTruthy();
    const stepInstructions = parseInstructionsReport(stepAssistant!.content);
    expect(stepInstructions.instructions).toContain("STRICT_BASE_PROMPT_MARKER");
    expect(stepInstructions.instructions).toContain("BASE_AGENT_REF_MARKER");
    expect(stepInstructions.instructions).toContain("AUTOMATION_OVERLAY_REF_MARKER");

    const agentOnlySnapshot = (await app.json<{ transcript: { messages: Array<{ role: string; content: string }> } }>(
      `/api/chats/${encodeURIComponent(agentOnlyRow!.chatId!)}/snapshot?full=1`,
    )).data;
    const agentOnlyUser = agentOnlySnapshot.transcript.messages.find((m) => m.role === "user");
    expect(agentOnlyUser?.content).toBeTruthy();
    expect(agentOnlyUser?.content).not.toContain("undefined");

    await rm(baseAgentDir, { recursive: true, force: true });

    const followUpFromDeletedAgent = (await app.json<CreatedChatResponse>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Follow-up After Agent Deleted",
        workspaceId,
        model,
        useWorktree: false,
        agentConfig: { automationRunId: run.runId, automationStep: traceRow!.key },
      }),
    }, 201)).data;
    const followUpInstructions = parseInstructionsReport(
      await sendAndReadLastAssistantMessage(
        app,
        followUpFromDeletedAgent.config.id,
        "[agent-instructions-check]",
        "follow-up from saved step bundle after deleting shared agent",
      ),
    );
    expect(followUpInstructions.instructions).toContain("STRICT_BASE_PROMPT_MARKER");
    expect(followUpInstructions.instructions).toContain("BASE_AGENT_REF_MARKER");
    expect(followUpInstructions.instructions).toContain("CHAT_OVERLAY_PROMPT_FILE_MARKER");

    // 5. Unknown automationStep returns HTTP 400 invalid_agent_config.
    const unknownStepRes = await app.json<{ error?: string }>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Unknown Step",
        workspaceId,
        model,
        useWorktree: false,
        agentConfig: { automationRunId: run.runId, automationStep: "does-not-exist" },
      }),
    }, 400);
    expect(unknownStepRes.data.error).toBe("invalid_agent_config");

    // 6. Malformed JSON & missing promptFile return HTTP 400 invalid_agent_config (never HTTP 500).
    const brokenDir = join(workspaceDir, ".clanky", "agents", "malformed");
    await mkdir(brokenDir, { recursive: true });
    await Bun.write(join(brokenDir, "agent.json"), "{ bad json");
    const malformedRes = await app.json<{ error?: string }>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Malformed",
        workspaceId,
        model,
        useWorktree: false,
        agentConfig: { path: ".clanky/agents/malformed" },
      }),
    }, 400);
    expect(malformedRes.data.error).toBe("invalid_agent_config");

    const missingPromptDir = join(workspaceDir, ".clanky", "agents", "missing-prompt");
    await mkdir(missingPromptDir, { recursive: true });
    await Bun.write(join(missingPromptDir, "agent.json"), JSON.stringify({ id: "missing-prompt", promptFile: "./nope.md" }));
    const missingPromptRes = await app.json<{ error?: string }>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Missing Prompt",
        workspaceId,
        model,
        useWorktree: false,
        agentConfig: { path: ".clanky/agents/missing-prompt" },
      }),
    }, 400);
    expect(missingPromptRes.data.error).toBe("invalid_agent_config");

    // 7. Combined instructions exceeding COMBINED_CUSTOM_AGENT_INSTRUCTIONS_MAX_LENGTH return HTTP 400.
    const hugeDir = join(workspaceDir, ".clanky", "agents", "huge-context");
    await mkdir(hugeDir, { recursive: true });
    await Bun.write(join(hugeDir, "part1.md"), "A".repeat(60_000));
    await Bun.write(join(hugeDir, "part2.md"), "B".repeat(60_000));
    await Bun.write(
      join(hugeDir, "agent.json"),
      JSON.stringify({
        id: "huge-context",
        name: "Huge Context",
        prompt: "Oversized agent",
        contextFiles: ["./part1.md", "./part2.md"],
      }),
    );
    const hugeRes = await app.json<{ error?: string }>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Huge",
        workspaceId,
        model,
        useWorktree: false,
        agentConfig: { path: ".clanky/agents/huge-context" },
      }),
    }, 400);
    expect(hugeRes.data.error).toBe("invalid_agent_config");

    // 8. Worktree chat on a separate branch loads agentConfig + contextFiles + contextModule from the worktree checkout.
    const gitFixture = await createGitFixture(join(app.runDirectory, "git-worktree-test"));
    await git(gitFixture.repositoryDirectory, ["checkout", "-b", "branch-only-agent"]);
    const branchAgentDir = join(gitFixture.repositoryDirectory, ".clanky", "agents", "branch-agent");
    await mkdir(branchAgentDir, { recursive: true });
    await Bun.write(join(branchAgentDir, "notes.md"), "BRANCH_ONLY_CONTEXT_MARKER");
    await Bun.write(
      join(branchAgentDir, "ctx.ts"),
      `export default function buildContext(ctx) {
        return { sections: [{ label: "Cwd", content: "WORKTREE_DIR:" + ctx.workingDirectory }] };
      }`,
    );
    await Bun.write(
      join(branchAgentDir, "agent.json"),
      JSON.stringify({
        id: "branch-agent",
        name: "Branch Agent",
        prompt: "BRANCH_AGENT_PROMPT_MARKER",
        contextFiles: ["./notes.md"],
        contextModule: "./ctx.ts",
      }),
    );
    await git(gitFixture.repositoryDirectory, ["add", ".clanky"]);
    await git(gitFixture.repositoryDirectory, ["commit", "-m", "Add branch-only agent"]);
    await git(gitFixture.repositoryDirectory, ["push", "-u", "origin", "branch-only-agent"]);
    await git(gitFixture.repositoryDirectory, ["checkout", gitFixture.branch]);

    const hosts = (await app.json<Array<{ ref: { kind: string } }>>("/api/execution-hosts")).data;
    const localRef = hosts.find((h) => h.ref.kind === "local")!.ref;
    const gitWorkspace = (await app.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Git Agent Workspace",
        directory: gitFixture.repositoryDirectory,
        workspaceType: "git",
        executionHost: localRef,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;

    const worktreeChat = (await app.json<CreatedChatResponse>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Branch Agent Worktree Chat",
        workspaceId: gitWorkspace.id,
        model,
        useWorktree: true,
        baseBranch: "branch-only-agent",
        agentConfig: { path: ".clanky/agents/branch-agent" },
      }),
    }, 201)).data;
    const wtInstructions = parseInstructionsReport(
      await sendAndReadLastAssistantMessage(
        app,
        worktreeChat.config.id,
        "[agent-instructions-check]",
        "worktree branch agent instructions",
      ),
    );
    expect(wtInstructions.instructions).toContain("BRANCH_AGENT_PROMPT_MARKER");
    expect(wtInstructions.instructions).toContain("BRANCH_ONLY_CONTEXT_MARKER");
    expect(wtInstructions.instructions).toContain("WORKTREE_DIR:");
    expect(wtInstructions.instructions).not.toContain(`WORKTREE_DIR:${gitFixture.repositoryDirectory}\n`);

    // 9. multi-git workspace discovery scans repository roots and returns repository-qualified paths.
    const multiGitParent = join(app.runDirectory, "multi-git-parent");
    await mkdir(multiGitParent, { recursive: true });
    const repoA = await createGitFixture(join(multiGitParent, "alpha-container"));
    const repoADir = join(multiGitParent, "alpha");
    await git(multiGitParent, ["clone", repoA.repositoryDirectory, repoADir]);
    const repoAAgentDir = join(repoADir, ".clanky", "agents", "repo-agent");
    await mkdir(repoAAgentDir, { recursive: true });
    await Bun.write(
      join(repoAAgentDir, "agent.json"),
      JSON.stringify({ id: "repo-agent", name: "Repo Alpha Agent", prompt: "Repo alpha" }),
    );
    const multiGitWorkspace = (await app.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Multi-Git Agent Workspace",
        directory: multiGitParent,
        workspaceType: "multi-git",
        executionHost: localRef,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;
    const multiGitDiscovered = (await app.json<DiscoveredAgentsResponse>(
      `/api/workspaces/${multiGitWorkspace.id}/agents`,
    )).data;
    const repoAgentEntry = multiGitDiscovered.agents.find((entry) => entry.id === "repo-agent");
    expect(repoAgentEntry?.path).toBe("alpha/.clanky/agents/repo-agent");
  } finally {
    await app.cleanup();
  }
});
