import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createGitFixture, gitStatus, readGitBranchFile } from "./support/git";
import { runProductionHttpSmoke } from "./support/http-smoke";
import {
  compiledClankyCommand,
  enrollMeshWorker,
  meshJsonRequest,
  meshNodeDiagnostics,
  runMeshCleanup,
  startMeshNode,
  restartMeshNode,
  stopMeshNode,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { pollUntil } from "./support/polling";
import { currentEnvironment, requireCommand } from "./support/process";
import { installExternalNativeCopilotProvider, installExternalGitHubProvider } from "./support/provider";
import { MESH_OPERATION_TIMEOUT_MS } from "./support/timeouts";

interface ExecutionHost {
  ref: { kind: string; nodeId?: string };
  name: string;
}

interface Chat {
  config: { id: string; name?: string };
  state: {
    status: "idle" | "blocked" | "starting" | "streaming" | "waiting" | "interrupting" | "reconnecting" | "stopped" | "failed" | "done";
    worktree?: { workingBranch: string };
    connectionStatus?: string;
    harness?: {
      questions?: Array<{ requestId: string; status: string }>;
    };
  };
}

interface ChatSnapshot extends Chat {
  transcript: { messages: Array<{ role: string; content: string }> };
}

function waitForChat(
  controller: ManagedMeshNode, path: string, description: string,
  ready: (state: Chat["state"]) => boolean, timeoutMs = 10_000,
): Promise<Chat> {
  return pollUntil(
    async (signal) => {
      const response = await meshJsonRequest<Chat>(controller, path, { signal });
      expect(response.status, response.request).toBe(200);
      if (response.body.state.status === "failed") throw new Error(`${description}: chat failed`);
      return response.body;
    },
    (chat) => ready(chat.state),
    {
      description,
      timeoutMs,
      formatLastObserved: (chat) => `status=${chat.state.status}, connection=${chat.state.connectionStatus}`,
    },
  );
}

test("users enroll a worker, iterate on a plan and implement it in one chat", async () => {
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "clanky-mesh-e2e-"));
  const bin = join(fixtureDirectory, "bin");
  const controllerHome = join(fixtureDirectory, "controller-home");
  const workerHome = join(fixtureDirectory, "worker-home");
  const nodes: ManagedMeshNode[] = [];
  const registerNode = (node: ManagedMeshNode) => {
    nodes.push(node);
    return node;
  };
  let failure: unknown;
  try {
    await Promise.all([
      installExternalNativeCopilotProvider(bin),
      installExternalGitHubProvider(bin),
      mkdir(controllerHome, { mode: 0o700 }),
      mkdir(workerHome, { mode: 0o700 }),
    ]);
    const git = await createGitFixture(fixtureDirectory);
    const command = await compiledClankyCommand();
    const startups = [
      startMeshNode({
        role: "controller",
        command,
        environment: { HOME: controllerHome, BASH_ENV: undefined, ENV: undefined },
      }).then(registerNode),
      startMeshNode({
        role: "worker",
        command,
        outboundOnly: true,
        instanceName: "smoke-worker",
        environment: {
          HOME: workerHome,
          PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
          BASH_ENV: undefined,
          ENV: undefined,
        },
      }).then(registerNode),
    ] as const;
    await Promise.allSettled(startups);
    const [controller, worker] = await Promise.all(startups);
    await Promise.all([
      runProductionHttpSmoke({
        baseUrl: controller.baseUrl,
        ensureProcessRunning() {
          if (controller.child.exitCode !== null) throw new Error("Compiled Clanky exited during HTTP smoke");
        },
      }),
      requireCommand([...command, "api"], {
        cwd: fixtureDirectory,
        env: currentEnvironment({
          HOME: controllerHome,
          CLANKY_API_KEY: undefined,
          CLANKY_BASE_URL: controller.baseUrl,
        }),
      }).then((discovery) => {
        expect(discovery.stdout).toContain("chats");
      }),
      enrollMeshWorker(controller, worker),
    ]);

    const hosts = await pollUntil(
      (signal) => meshJsonRequest<ExecutionHost[]>(controller, "/api/execution-hosts", { signal }),
      (response) => response.status === 200
        && response.body.some((host) => host.ref.kind === "mesh"),
      {
        description: "enrolled worker to appear as an execution host",
        timeoutMs: 10_000,
        formatLastObserved: ({ status, body }) => `HTTP ${status}, hosts=${body.length}`,
      },
    );
    const host = hosts.body.find((candidate) => candidate.ref.kind === "mesh")!;
    expect(host.name).toBe("smoke-worker");
    const workerNodeId = host.ref.nodeId!;

    const execution = await pollUntil((signal) => meshJsonRequest<{
      success: boolean; exitCode: number; stdout: string;
    }>(controller, `/api/execution-hosts/mesh/${encodeURIComponent(workerNodeId)}/exec`, {
      method: "POST", signal,
      body: {
        command: "git",
        args: ["branch", "--show-current"],
        cwd: git.repositoryDirectory,
        timeoutMs: MESH_OPERATION_TIMEOUT_MS,
      },
    }), (response) => response.status === 200 && response.body.success, {
      description: "outbound worker connection to execute in its project",
      timeoutMs: MESH_OPERATION_TIMEOUT_MS,
      formatLastObserved: ({ status, body }) => `HTTP ${status}, success=${body.success}, exitCode=${body.exitCode}`,
    });
    const baseBranch = execution.body.stdout.trim();
    expect(baseBranch).toBe(git.branch);

    const workspace = await meshJsonRequest<{ id: string }>(controller, "/api/workspaces", {
      method: "POST",
      body: {
        name: "Everyday project",
        directory: git.repositoryDirectory,
        executionHost: host.ref,
        allowClankyContext: false,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      },
    });
    expect(workspace.status, workspace.request).toBe(201);
    const models = await meshJsonRequest<Array<{
      providerID: string; modelID: string; connected: boolean;
    }>>(controller, `/api/models?workspaceId=${workspace.body.id}`);
    expect(models.status).toBe(200);
    const connected = models.body.find((entry) => entry.connected && entry.providerID === "copilot");
    if (!connected) throw new Error("Deterministic Copilot model unavailable");

    const chat = await meshJsonRequest<Chat>(controller, "/api/chats", {
      method: "POST",
      body: {
        name: "Implement a project change",
        workspaceId: workspace.body.id,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
        baseBranch, useWorktree: true, startWithPlan: true,
      },
    });
    expect(chat.status, chat.request).toBe(201);
    const chatPath = `/api/chats/${encodeURIComponent(chat.body.config.id)}`;
    await waitForChat(controller, chatPath, "chat working directory", (state) => !!state.worktree);
    const document = async (name: string) => {
      const response = await meshJsonRequest<{ exists: boolean; content: string }>(
        controller, `${chatPath}/${name}`,
      );
      expect(response.status, response.request).toBe(200);
      return response.body;
    };

    const requirements = "[plan-first] Create the requested fixture change.";
    expect((await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST", body: { message: requirements },
    })).status).toBe(200);
    await waitForChat(controller, chatPath, "planning conversation response", (state) => state.status === "idle");
    expect((await document("plan")).content).toContain("Create the requested fixture change");
    const snapshot = await meshJsonRequest<ChatSnapshot>(controller, `${chatPath}/snapshot?full=1`);
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.transcript.messages.some(
      (entry) => entry.role === "assistant" && entry.content.trim().length > 0,
    )).toBe(true);

    const implementation = await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST", body: { message: "[confirm-implementation] [provider-write] Implement the revised plan now." },
    });
    expect(implementation.status, implementation.request).toBe(200);
    const waiting = await waitForChat(controller, chatPath, "native implementation confirmation",
      (state) => state.harness?.questions?.some((question) => question.status === "pending") === true,
    );
    const question = waiting.state.harness!.questions!.find((question) => question.status === "pending")!;

    await restartMeshNode(controller);
    await waitForChat(controller, chatPath, "remote conversation reattachment after controller restart",
      (state) => state.status === "waiting" && state.connectionStatus === "connected",
      MESH_OPERATION_TIMEOUT_MS,
    );

    const answered = await meshJsonRequest(controller, `${chatPath}/questions/${encodeURIComponent(question.requestId)}`, {
      method: "POST", body: { answers: [["Proceed"]] },
    });
    expect(answered.status, answered.request).toBe(200);
    const implemented = await waitForChat(controller, chatPath, "implementation after restored native question",
      (state) => state.status === "idle",
    );

    const changes = await meshJsonRequest<Array<{ path: string }>>(controller, `${chatPath}/diff`);
    expect(changes.status, changes.request).toBe(200);
    expect(changes.body.map((file) => file.path).sort())
      .toEqual(["README.md", "e2e-committed-change.txt", "e2e-provider-change.txt"]);
    const base = changes.headers.get("X-Clanky-Diff-Base");
    if (!base) throw new Error("Chat Diff did not identify its comparison base");
    const selectedFile = await meshJsonRequest<{ patch: string }>(
      controller,
      `${chatPath}/diff/file?${new URLSearchParams({ base, path: "e2e-provider-change.txt" })}`,
    );
    expect(selectedFile.status, selectedFile.request).toBe(200);
    expect(selectedFile.body.patch).toContain("+created by the external Copilot provider");
    const repository = await meshJsonRequest<{ branch: string | null }>(controller, `${chatPath}/repository-context`);
    expect(repository.status, repository.request).toBe(200);
    expect(repository.body.branch).toBe(implemented.state.worktree?.workingBranch ?? null);
    if (!repository.body.branch) throw new Error("Chat did not retain its working branch");
    expect(await readGitBranchFile(git, repository.body.branch, "e2e-committed-change.txt"))
      .toBe("committed implementation");
    expect(await gitStatus(git)).toBe("");
  } catch (error) {
    failure = error;
    for (const node of nodes) console.error(meshNodeDiagnostics(node));
  } finally {
    await runMeshCleanup([
      ...nodes.reverse().map((node) => () => stopMeshNode(node)),
      () => rm(fixtureDirectory, { recursive: true, force: true }),
    ], failure);
  }
}, 120_000);
