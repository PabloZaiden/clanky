import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { runAutomationPrompt, waitForIdleSnapshot, type Snapshot } from "./support/chat-snapshot";
import { createGitFixture, gitStatus } from "./support/git";
import {
  compiledClankyCommand,
  meshNodeDiagnostics,
  runMeshCleanup,
  stopMeshNode,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { createMeshWorkspaceChat, startWorkspaceWorker } from "./support/mesh-workspace";
import { pollUntil } from "./support/polling";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";
import {
  installExternalCodexProvider,
  installExternalNativeClaudeProvider,
  installExternalNativeCopilotProvider,
  installExternalNativeOpenCodeProvider,
} from "./support/provider";
import { requireCommand } from "./support/process";

interface Chat {
  config: { id: string };
  state: Snapshot["state"];
}

interface WorkspaceRecord {
  id: string;
  name: string;
  agentInstructions?: string;
  includeUserInstructions?: boolean;
}

interface ExecutionHost {
  ref: { kind: string; nodeId?: string };
  id?: string;
}

function parseReportedInstructions(snapshot: Snapshot, previous?: Snapshot): string | null {
  const prefix = "Agent instructions: ";
  const { messages } = snapshot.transcript;
  const userIndex = messages.findLastIndex((message) => message.role === "user");
  const userMessage = messages[userIndex];
  const assistantMessage = messages.slice(userIndex + 1).findLast((message) => message.role === "assistant");
  if (!userMessage?.id || !assistantMessage?.id || !assistantMessage.content.startsWith(prefix)) {
    throw new Error(`Expected assistant instructions report after the last user message, observed: ${JSON.stringify(messages)}`);
  }
  if (previous) {
    const previousIds = previous.transcript.messages.map((message) => message.id);
    expect(previousIds).not.toContain(userMessage.id);
    expect(previousIds).not.toContain(assistantMessage.id);
  }
  const parsed: unknown = JSON.parse(assistantMessage.content.slice(prefix.length));
  if (parsed !== null && typeof parsed !== "string") {
    throw new Error(`Unexpected instructions payload: ${assistantMessage.content}`);
  }
  return parsed;
}

async function queryInstructions(
  application: E2EApplication,
  chatId: string,
  description: string,
): Promise<Snapshot> {
  await application.json(`/api/chats/${encodeURIComponent(chatId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ message: "[agent-instructions-check]" }),
  });
  return await waitForIdleSnapshot(application, chatId, description);
}

const providers = [
  { adapter: "copilot", provider: "copilot" },
  { adapter: "codex", provider: "codex", install: installExternalCodexProvider },
  { adapter: "opencode2", provider: "opencode", install: installExternalNativeOpenCodeProvider },
  { adapter: "claude", provider: "claude", install: installExternalNativeClaudeProvider },
] as const;

for (const provider of providers) {
  test(`${provider.adapter} injects workspace and optional user instructions on create and resume`, async () => {
    const application = await E2EApplication.create();
    try {
      if ("install" in provider) await provider.install(application.providerBinDirectory);
      await application.start();

      const userMarker = `USER-INSTR-${provider.adapter}-42`;
      const workspaceMarker = `WS-INSTR-${provider.adapter}-99`;

      const initialPrefs = (await application.json<{ instructions: string }>("/api/preferences/agent-instructions")).data;
      expect(initialPrefs.instructions).toBe("");

      const savedPrefs = (await application.json<{ instructions: string }>("/api/preferences/agent-instructions", {
        method: "PUT",
        body: JSON.stringify({ instructions: userMarker }),
      })).data;
      expect(savedPrefs.instructions).toBe(userMarker);

      const host = (await application.json<ExecutionHost[]>("/api/execution-hosts"))
        .data.find((entry) => entry.ref.kind === "local");
      if (!host) throw new Error("Local execution host unavailable");

      const workspace = (await application.json<WorkspaceRecord>("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({
          name: `Instructions ${provider.adapter}`,
          directory: application.runDirectory,
          executionHost: host.ref,
          workspaceType: "directory",
          allowWorktrees: false,
          allowClankyContext: false,
          agentInstructions: workspaceMarker,
          serverSettings: { agent: { adapter: provider.adapter, provider: provider.provider } },
        }),
      }, 201)).data;

      // includeUserInstructions defaults to false.
      expect(workspace.includeUserInstructions).toBe(false);
      expect(workspace.agentInstructions).toBe(workspaceMarker);

      // Summary list omits agentInstructions, while detail includes it.
      const summary = (await application.json<WorkspaceRecord[]>("/api/workspaces"))
        .data.find((entry) => entry.id === workspace.id);
      expect(summary).toBeDefined();
      expect(summary?.agentInstructions).toBeUndefined();
      expect(summary?.includeUserInstructions).toBe(false);

      const detail = (await application.json<WorkspaceRecord>(`/api/workspaces/${workspace.id}`)).data;
      expect(detail.agentInstructions).toBe(workspaceMarker);
      expect(detail.includeUserInstructions).toBe(false);

      const connected = (await application.json<Array<{
        providerID: string; modelID: string; connected: boolean;
      }>>(`/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected);
      if (!connected) throw new Error(`${provider.adapter} model unavailable`);
      const model = { providerID: connected.providerID, modelID: connected.modelID, variant: "" };

      // Workspace-only instructions when includeUserInstructions is false.
      const workspaceOnlyChat = (await application.json<Chat>("/api/chats", {
        method: "POST",
        body: JSON.stringify({
          name: "Workspace only",
          workspaceId: workspace.id,
          useWorktree: false,
          model,
        }),
      }, 201)).data;
      const workspaceOnlySnapshot = await queryInstructions(
        application,
        workspaceOnlyChat.config.id,
        `${provider.adapter} workspace-only instructions`,
      );
      const workspaceOnlyReported = parseReportedInstructions(workspaceOnlySnapshot);
      expect(workspaceOnlyReported!).toContain(workspaceMarker);
      expect(workspaceOnlyReported!).not.toContain(userMarker);

      // Opt in to user instructions on the workspace.
      const updatedWorkspace = (await application.json<WorkspaceRecord>(`/api/workspaces/${workspace.id}`, {
        method: "PUT",
        body: JSON.stringify({ includeUserInstructions: true }),
      })).data;
      expect(updatedWorkspace.includeUserInstructions).toBe(true);
      expect(updatedWorkspace.agentInstructions).toBe(workspaceMarker);

      const combinedChat = (await application.json<Chat>("/api/chats", {
        method: "POST",
        body: JSON.stringify({
          name: "Combined instructions",
          workspaceId: workspace.id,
          useWorktree: false,
          model,
        }),
      }, 201)).data;
      const combinedSnapshot = await queryInstructions(
        application,
        combinedChat.config.id,
        `${provider.adapter} combined user + workspace instructions`,
      );
      const combinedReported = parseReportedInstructions(combinedSnapshot);
      expect(combinedReported!).toContain(userMarker);
      expect(combinedReported!).toContain(workspaceMarker);
      expect(combinedReported!.indexOf(userMarker)).toBeLessThan(combinedReported!.indexOf(workspaceMarker));

      // Instructions are preserved across server restart + native session resume.
      await application.restart({ env: {
        ...(provider.adapter === "codex" && { CODEX_E2E_OVERLOAD_HISTORY: "1" }),
        ...(provider.adapter === "opencode2" && { OPENCODE_E2E_TRUNCATE_LOG: "1" }),
      } });
      const resumedSnapshot = await queryInstructions(
        application,
        combinedChat.config.id,
        `${provider.adapter} resumed instructions after restart`,
      );
      const resumedReported = parseReportedInstructions(resumedSnapshot, combinedSnapshot);
      expect(resumedReported!).toContain(userMarker);
      expect(resumedReported!).toContain(workspaceMarker);
    } finally {
      await application.cleanup();
    }
  });
}

test("worktree chats and automations inherit workspace instructions without modifying Git, while direct host chats do not", async () => {
  const application = await E2EApplication.create();
  try {
    await application.start();
    const gitFixture = await createGitFixture(application.runDirectory);

    const userMarker = "USER-GLOBAL-WORKTREE-RULE";
    const workspaceMarker = "WORKSPACE-PRIVATE-WORKTREE-RULE";

    // Reject oversized instructions (> 50,000 chars).
    const oversized = "x".repeat(50_001);
    const oversizedPref = await application.request("/api/preferences/agent-instructions", {
      method: "PUT",
      body: JSON.stringify({ instructions: oversized }),
    });
    expect(oversizedPref.status).toBe(400);
    await oversizedPref.body?.cancel().catch(() => {});

    await application.json("/api/preferences/agent-instructions", {
      method: "PUT",
      body: JSON.stringify({ instructions: userMarker }),
    });

    const host = (await application.json<ExecutionHost[]>("/api/execution-hosts"))
      .data.find((entry) => entry.ref.kind === "local");
    if (!host) throw new Error("Local execution host unavailable");

    const workspace = (await application.json<WorkspaceRecord>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Git Workspace",
        directory: gitFixture.repositoryDirectory,
        executionHost: host.ref,
        workspaceType: "git",
        allowWorktrees: true,
        allowClankyContext: false,
        agentInstructions: workspaceMarker,
        includeUserInstructions: true,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;

    const oversizedWs = await application.request(`/api/workspaces/${workspace.id}`, {
      method: "PUT",
      body: JSON.stringify({ agentInstructions: oversized }),
    });
    expect(oversizedWs.status).toBe(400);
    await oversizedWs.body?.cancel().catch(() => {});

    const connected = (await application.json<Array<{
      providerID: string; modelID: string; connected: boolean;
    }>>(`/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected);
    if (!connected) throw new Error("Copilot model unavailable");
    const model = { providerID: connected.providerID, modelID: connected.modelID, variant: "" };

    // 1. Worktree chat receives custom instructions and leaves both repo and worktree clean.
    const worktreeChat = (await application.json<Chat>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Worktree feature",
        workspaceId: workspace.id,
        useWorktree: true,
        model,
      }),
    }, 201)).data;
    const worktreeSnapshot = await queryInstructions(
      application,
      worktreeChat.config.id,
      "worktree chat custom instructions",
    );
    const worktreeReported = parseReportedInstructions(worktreeSnapshot);
    expect(worktreeReported!).toContain(userMarker);
    expect(worktreeReported!).toContain(workspaceMarker);

    expect(await gitStatus(gitFixture)).toBe("");
    const worktreeDir = worktreeSnapshot.state.worktree?.worktreePath;
    if (!worktreeDir) throw new Error("Missing chat worktree path");
    expect(worktreeDir).not.toBe(gitFixture.repositoryDirectory);
    const worktreeGitStatus = (await requireCommand(["git", "status", "--short"], { cwd: worktreeDir })).stdout.trim();
    expect(worktreeGitStatus).toBe("");

    // 2. Workspace automation run receives custom instructions too.
    const automationSnapshot = await runAutomationPrompt(
      application,
      workspace.id,
      model,
      "Instructions Check Automation",
      "[agent-instructions-check]",
    );
    const automationReported = parseReportedInstructions(automationSnapshot);
    expect(automationReported!).toContain(userMarker);
    expect(automationReported!).toContain(workspaceMarker);

    // 3. Direct execution-host chat (outside any workspace) does not receive workspace instructions.
    const hostId = host.ref.nodeId ?? host.id;
    if (!hostId) throw new Error("Local execution host ID unavailable");
    const directChat = (await application.json<Chat>(
      `/api/execution-hosts/${encodeURIComponent(host.ref.kind)}/${encodeURIComponent(hostId)}/chats`,
      {
        method: "POST",
        body: JSON.stringify({
          name: "Direct host chat",
          adapter: "copilot",
          directory: application.runDirectory,
          model,
        }),
      },
      201,
    )).data;
    const directSnapshot = await queryInstructions(
      application,
      directChat.config.id,
      "direct execution host chat instructions",
    );
    const directReported = parseReportedInstructions(directSnapshot);
    expect(directReported ?? "").not.toContain(workspaceMarker);
    expect(directReported ?? "").not.toContain(userMarker);
  } finally {
    await application.cleanup();
  }
});

test("Mesh worker workspaces receive workspace and optional user instructions over Mesh RPC", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "clanky-e2e-mesh-instr-")));
  const home = join(directory, "home");
  const providerBin = join(directory, "provider-bin");
  await mkdir(home, { recursive: true });
  await installExternalNativeCopilotProvider(providerBin);
  const command = await compiledClankyCommand();
  const nodes: ManagedMeshNode[] = [];
  let failure: unknown;
  try {
    const { request, worker, workspaceWorkerEnrollmentId } = await startWorkspaceWorker({
      command, directory, home, providerBin, nodes, reservationName: "Mesh Instructions Worker",
    });

    const userMarker = "MESH-USER-INSTR-77";
    const workspaceMarker = "MESH-WS-INSTR-88";
    await request("/api/preferences/agent-instructions", "PUT", { instructions: userMarker });

    const workspace = await request<WorkspaceRecord>("/api/workspaces", "POST", {
      name: "Mesh Instructions Workspace",
      directory: worker.dataDir,
      workspaceWorkerEnrollmentId,
      workspaceType: "directory",
      agentInstructions: workspaceMarker,
      includeUserInstructions: true,
      serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
    }, 201);

    const chatPath = await createMeshWorkspaceChat(request, workspace.id, "Mesh Instructions Chat");
    await request(`${chatPath}/messages`, "POST", { message: "[agent-instructions-check]" });
    const snapshot = await pollUntil(
      async (signal) => {
        const { state } = await request<Chat>(chatPath, "GET", undefined, 200, signal);
        if (state.status === "failed" || state.status === "stopped") {
          throw new Error(`Mesh instructions turn ${state.status}`);
        }
        if (state.status !== "idle") return null;
        return await request<Snapshot>(`${chatPath}/snapshot?full=1`, "GET", undefined, 200, signal);
      },
      (value): value is Snapshot => value !== null,
      { description: "Mesh worker instructions check", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    const reported = parseReportedInstructions(snapshot);
    expect(reported!).toContain(userMarker);
    expect(reported!).toContain(workspaceMarker);
    expect(reported!.indexOf(userMarker)).toBeLessThan(reported!.indexOf(workspaceMarker));
  } catch (error) {
    failure = error;
    for (const node of nodes) console.error(meshNodeDiagnostics(node));
  } finally {
    await runMeshCleanup([
      ...nodes.reverse().map((node) => () => stopMeshNode(node)),
      () => rm(directory, { recursive: true, force: true }),
    ], failure);
  }
});
