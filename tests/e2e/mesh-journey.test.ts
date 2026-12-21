import { expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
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
  displayName?: string | null;
  reportedName?: string | null;
}

interface Chat {
  config: { id: string; name?: string };
  state: {
    status: "idle" | "blocked" | "starting" | "streaming" | "waiting" | "interrupting" | "reconnecting" | "stopped" | "failed" | "done";
    worktree?: { workingBranch: string };
    error?: { message: string };
    connectionStatus?: string;
    harness?: {
      questions?: Array<{ requestId: string; status: string }>;
      activity?: {
        observation: "available" | "unavailable";
        reason?: string;
        principalProcessing?: boolean;
        activities?: Array<{ id: string; ownership: "owned" | "unverified"; status: "queued" | "running" | "waiting" | "stopping" | "completed" | "idle" | "stopped" | "failed" | "unknown" }>;
      };
    };
  };
}

test.concurrent("users enroll a worker, iterate on a plan and implement it in one chat", async () => {
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "clanky-mesh-e2e-"));
  const bin = join(fixtureDirectory, "bin");
  const controllerHome = join(fixtureDirectory, "controller-home");
  const workerHome = join(fixtureDirectory, "worker-home");
  const nodes: ManagedMeshNode[] = [];
  let failure: unknown;
  const cleanupFailures: unknown[] = [];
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
      }).then((node) => {
        nodes.push(node);
        return node;
      }),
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
      }).then((node) => {
        nodes.push(node);
        return node;
      }),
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
      async () => await meshJsonRequest<ExecutionHost[]>(controller, "/api/execution-hosts"),
      (response) => response.status === 200
        && response.body.some((host) => host.ref.kind === "mesh"),
      {
        description: "enrolled worker to appear as an execution host",
        timeoutMs: 10_000,
        formatLastObserved: (response) => JSON.stringify(response),
      },
    );
    const host = hosts.body.find((candidate) => candidate.ref.kind === "mesh")!;
    expect(host.name).toBe("smoke-worker");
    expect(host.displayName).toBeNull();
    expect(host.reportedName).toBe("smoke-worker");
    const workerNodeId = host.ref.nodeId!;
    const renamed = await meshJsonRequest<{
      worker: { workerNodeId: string; displayName: string | null; workerInstanceName: string | null };
    }>(controller, `/api/mesh/workers/${encodeURIComponent(workerNodeId)}/display-name`, {
      method: "PATCH",
      body: { displayName: "Build Box" },
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.worker.displayName).toBe("Build Box");
    expect(renamed.body.worker.workerInstanceName).toBe("smoke-worker");
    const hostsAfterRename = await meshJsonRequest<ExecutionHost[]>(controller, "/api/execution-hosts");
    expect(hostsAfterRename.status).toBe(200);
    const renamedHost = hostsAfterRename.body.find((candidate) => candidate.ref.nodeId === workerNodeId);
    expect(renamedHost).toEqual(expect.objectContaining({
      name: "Build Box",
      displayName: "Build Box",
      reportedName: "smoke-worker",
    }));
    const execution = await pollUntil(async () => await meshJsonRequest<{
      success: boolean; exitCode: number; stdout: string; stderr: string;
    }>(controller, `/api/execution-hosts/mesh/${encodeURIComponent(host.ref.nodeId!)}/exec`, {
      method: "POST",
      body: {
        command: "git",
        args: ["branch", "--show-current"],
        cwd: git.repositoryDirectory,
        timeoutMs: MESH_OPERATION_TIMEOUT_MS,
      },
    }), (response) => response.status === 200 && response.body.success, {
      description: "outbound worker connection to execute in its project",
      timeoutMs: MESH_OPERATION_TIMEOUT_MS,
      formatLastObserved: (response) => JSON.stringify(response),
    });
    expect(execution.status, JSON.stringify(execution.body)).toBe(200);
    expect(execution.body.success, JSON.stringify(execution.body)).toBe(true);
    expect(execution.body.exitCode).toBe(0);
    const baseBranch = execution.body.stdout.trim();
    expect(baseBranch).toBe(git.branch);
    const meshStatus = await meshJsonRequest<{
      node: { encryptionPublicKey: string };
      workers: Array<{ workerNodeId: string; workerEncryptionPublicKey: string; workerNegotiatedProtocolVersion: number }>;
    }>(controller, "/api/mesh/status");
    const enrolledWorker = meshStatus.body.workers.find((entry) => entry.workerNodeId === host.ref.nodeId)!;
    expect(enrolledWorker.workerNegotiatedProtocolVersion).toBe(9);
    for (const publicKey of [meshStatus.body.node.encryptionPublicKey, enrolledWorker.workerEncryptionPublicKey]) {
      expect(createPublicKey(publicKey).asymmetricKeyDetails?.namedCurve).toBe("secp384r1");
    }
    const migrationStatus = await meshJsonRequest<{
      targetAlgorithm: string;
      role: string;
      complete: boolean;
      localSigning: { primaryAlgorithm: string; legacyKeyRetained: boolean };
      localEncryption: { algorithm: string; legacyKeyRetained: boolean };
      deviceAuthJwt: { activeAlgorithm: string | null; migrated: boolean } | null;
      peers: {
        totalActive: number;
        migrated: number;
        pending: number;
        items: Array<{
          id: string;
          kind: string;
          peerSigningAlgorithm: string;
          peerEncryptionAlgorithm: string | null;
          localKeyConfirmed: boolean;
          protocolVersion: number | null;
          migrated: boolean;
        }>;
      };
    }>(controller, "/api/mesh/crypto-migration");
    expect(migrationStatus.status, JSON.stringify(migrationStatus.body)).toBe(200);
    expect(migrationStatus.body.targetAlgorithm).toBe("p384");
    expect(migrationStatus.body.role).toBe("controller");
    expect(migrationStatus.body.complete).toBe(true);
    expect(migrationStatus.body.localSigning.primaryAlgorithm).toBe("p384");
    expect(migrationStatus.body.localSigning.legacyKeyRetained).toBe(false);
    expect(migrationStatus.body.localEncryption.algorithm).toBe("p384");
    expect(migrationStatus.body.localEncryption.legacyKeyRetained).toBe(false);
    expect(migrationStatus.body.deviceAuthJwt?.migrated).toBe(true);
    expect(migrationStatus.body.peers.totalActive).toBe(1);
    expect(migrationStatus.body.peers.migrated).toBe(1);
    expect(migrationStatus.body.peers.pending).toBe(0);
    expect(migrationStatus.body.peers.items).toContainEqual(expect.objectContaining({
      id: host.ref.nodeId,
      kind: "worker",
      peerSigningAlgorithm: "p384",
      peerEncryptionAlgorithm: "p384",
      localKeyConfirmed: true,
      protocolVersion: 9,
      migrated: true,
    }));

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
    expect(workspace.status, JSON.stringify(workspace.body)).toBe(201);
    const models = await meshJsonRequest<Array<{
      providerID: string; modelID: string; connected: boolean;
    }>>(controller, `/api/models?workspaceId=${workspace.body.id}`);
    expect(models.status).toBe(200);
    const connected = models.body.find((entry) => entry.connected && entry.providerID === "copilot");
    if (!connected) throw new Error("Deterministic Copilot model unavailable");
    const refreshedWorkspaceLimits = await meshJsonRequest<{
      supported: boolean;
      limits: {
        items: Array<{ id: string; label: string; usedPercent?: number; detail?: string }>;
      } | null;
    }>(controller, `/api/workspaces/${encodeURIComponent(workspace.body.id)}/subscription-limits/refresh`, {
      method: "POST",
    });
    expect(refreshedWorkspaceLimits.status, JSON.stringify(refreshedWorkspaceLimits.body)).toBe(200);
    expect(refreshedWorkspaceLimits.body.supported).toBe(true);
    expect(refreshedWorkspaceLimits.body.limits?.items).toEqual([
      expect.objectContaining({ label: "Premium requests", usedPercent: 35, detail: "130 of 200 requests left" }),
      expect.objectContaining({ label: "Code review", usedPercent: 20, detail: "80 of 100 requests left" }),
    ]);
    const chat = await meshJsonRequest<Chat>(controller, "/api/chats", {
      method: "POST",
      body: {
        name: "Implement a project change",
        workspaceId: workspace.body.id,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
        baseBranch, useWorktree: true, startWithPlan: true,
      },
    });
    expect(chat.status, JSON.stringify(chat.body)).toBe(201);
    const chatPath = `/api/chats/${encodeURIComponent(chat.body.config.id)}`;
    const prepared = await pollUntil(
      async () => await meshJsonRequest<Chat>(controller, chatPath),
      (response) => response.status === 200
        && (!!response.body.state.worktree || response.body.state.status === "failed"),
      {
        description: "chat working directory",
        timeoutMs: 10_000,
        formatLastObserved: (response) => JSON.stringify(response),
      },
    );
    expect(prepared.body.state.worktree, JSON.stringify(prepared.body.state)).toBeDefined();
    const document = async (name: string) => {
      const response = await meshJsonRequest<{ exists: boolean; content: string }>(
        controller, `${chatPath}/${name}`,
      );
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body;
    };
    const send = async (message: string): Promise<Chat> => {
      const sent = await meshJsonRequest(controller, `${chatPath}/messages`, {
        method: "POST", body: { message },
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const settled = await pollUntil(
        async () => await meshJsonRequest<Chat>(controller, chatPath),
        (response) => response.status === 200
          && ["idle", "failed"].includes(response.body.state.status),
        {
          description: "planning conversation response",
          timeoutMs: 10_000,
          formatLastObserved: (response) => JSON.stringify(response),
        },
      );
      return settled.body;
    };
    expect((await document("plan")).exists).toBe(false);
    const requirements = "[plan-first] Create the requested fixture change.";
    expect((await send(requirements)).state.status).toBe("idle");
    expect((await document("plan")).content).toContain("Create the requested fixture change");
    expect((await document("status-file")).content).toContain("Waiting for implementation");
    const snapshot = await meshJsonRequest<{
      transcript: { messages: Array<{ role: string; content: string }> };
    }>(controller, `${chatPath}/snapshot?full=1`);
    expect(snapshot.status).toBe(200);
    const firstMessage = snapshot.body.transcript.messages.find((message) => message.role === "user")?.content;
    expect(firstMessage).toStartWith("Start with a plan for the user's request below.");
    expect(firstMessage).toContain("Wait for an explicit user request before implementing");
    expect(firstMessage).toEndWith(requirements);
    expect(snapshot.body.transcript.messages.some(
      (entry) => entry.role === "assistant" && entry.content.trim().length > 0,
    )).toBe(true);
    expect((await send("Why this approach?")).state.status).toBe("idle");
    expect((await send("[revise-plan] Include documentation.")).state.status).toBe("idle");
    expect((await document("plan")).content).toContain("Include documentation");
    const implementation = await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST", body: { message: "[confirm-implementation] [provider-write] Implement the revised plan now." },
    });
    expect(implementation.status, JSON.stringify(implementation.body)).toBe(200);
    const waiting = await pollUntil(
      async () => await meshJsonRequest<Chat>(controller, chatPath),
      (response) => response.body.state.harness?.questions?.some((question) => question.status === "pending") === true,
      { description: "native implementation confirmation", timeoutMs: 10_000 },
    );
    const question = waiting.body.state.harness!.questions!.find((question) => question.status === "pending")!;
    await restartMeshNode(controller);
    await pollUntil(
      async () => await meshJsonRequest<Chat>(controller, chatPath),
      (response) => response.body.state.status === "waiting"
        && response.body.state.connectionStatus === "connected",
      { description: "remote conversation reattachment after controller restart", timeoutMs: MESH_OPERATION_TIMEOUT_MS,
        formatLastObserved: (response) => JSON.stringify(response.body.state) },
    );
    const healthAfterRestart = await meshJsonRequest(controller, "/api/mesh/health", { method: "POST" });
    expect(healthAfterRestart.status, JSON.stringify(healthAfterRestart.body)).toBe(200);
    const hostsAfterRestart = await meshJsonRequest<ExecutionHost[]>(controller, "/api/execution-hosts");
    expect(hostsAfterRestart.status).toBe(200);
    expect(hostsAfterRestart.body.find((candidate) => candidate.ref.nodeId === workerNodeId)).toEqual(
      expect.objectContaining({
        name: "Build Box",
        displayName: "Build Box",
        reportedName: "smoke-worker",
      }),
    );
    const resetName = await meshJsonRequest<{
      worker: { displayName: string | null; workerInstanceName: string | null };
    }>(controller, `/api/mesh/workers/${encodeURIComponent(workerNodeId)}/display-name`, {
      method: "PATCH",
      body: { displayName: null },
    });
    expect(resetName.status, JSON.stringify(resetName.body)).toBe(200);
    expect(resetName.body.worker.displayName).toBeNull();
    expect(resetName.body.worker.workerInstanceName).toBe("smoke-worker");
    const hostsAfterReset = await meshJsonRequest<ExecutionHost[]>(controller, "/api/execution-hosts");
    expect(hostsAfterReset.status).toBe(200);
    expect(hostsAfterReset.body.find((candidate) => candidate.ref.nodeId === workerNodeId)).toEqual(
      expect.objectContaining({
        name: "smoke-worker",
        displayName: null,
        reportedName: "smoke-worker",
      }),
    );
    const answered = await meshJsonRequest(controller, `${chatPath}/questions/${encodeURIComponent(question.requestId)}`, {
      method: "POST", body: { answers: [["Proceed"]] },
    });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    const completed = await pollUntil(
      async () => await meshJsonRequest<Chat>(controller, chatPath),
      (response) => ["idle", "failed"].includes(response.body.state.status),
      { description: "implementation after restored native question", timeoutMs: 10_000 },
    );
    const implemented = completed.body;
    expect(implemented.state.status).toBe("idle");
    const changes = await meshJsonRequest<Array<{ path: string; patch?: string }>>(
      controller, `${chatPath}/diff`,
    );
    expect(changes.status, JSON.stringify(changes.body)).toBe(200);
    expect(changes.body.map((file) => file.path).sort())
      .toEqual(["README.md", "e2e-committed-change.txt", "e2e-provider-change.txt"]);
    expect(changes.body.every((file) => file.patch === undefined)).toBe(true);
    const base = changes.headers.get("X-Clanky-Diff-Base");
    if (!base) throw new Error("Chat Diff did not identify its comparison base");
    const selectedFile = await meshJsonRequest<{ patch: string }>(
      controller,
      `${chatPath}/diff/file?${new URLSearchParams({ base, path: "e2e-provider-change.txt" })}`,
    );
    expect(selectedFile.status, JSON.stringify(selectedFile.body)).toBe(200);
    expect(selectedFile.body.patch).toContain("+created by the external Copilot provider");
    const repository = await meshJsonRequest<{
      branch: string | null; pullRequestLookup: string;
    }>(controller, `${chatPath}/repository-context`);
    expect(repository.status, JSON.stringify(repository.body)).toBe(200);
    expect(repository.body.branch).toBe(implemented.state.worktree?.workingBranch ?? null);
    if (!repository.body.branch) throw new Error("Chat did not retain its working branch");
    expect(await readGitBranchFile(git, repository.body.branch, "e2e-committed-change.txt"))
      .toBe("committed implementation");
    expect((await document("status-file")).content).toContain("Implementation complete");
    expect(await gitStatus(git)).toBe("");
  } catch (error) {
    failure = error;
    console.error("Mesh journey failure:", error);
    for (const node of nodes) console.error(meshNodeDiagnostics(node));
  } finally {
    for (const node of nodes.reverse()) {
      try {
        await stopMeshNode(node);
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    try {
      await rm(fixtureDirectory, { recursive: true, force: true });
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  if (cleanupFailures.length > 0) {
    throw new AggregateError(
      failure === undefined ? cleanupFailures : [failure, ...cleanupFailures],
      "Failed to clean up Mesh chat fixtures",
    );
  }
  if (failure !== undefined) {
    throw failure;
  }
}, 120_000);

interface StartWorkerUpdatesResponse {
  success: boolean;
  totalWorkers: number;
  results: Array<
    | { workerNodeId: string; workerName: string; status: "started"; jobId: string }
    | { workerNodeId: string; workerName: string; status: "failed"; error: string }
    | { workerNodeId: string; workerName: string; status: "not_started"; reason: "already_active"; message: string }
    | { workerNodeId: string; workerName: string; status: "skipped"; reason: "worker_active"; jobId: string; message: string }
  >;
}

interface WorkerUpdateJobSnapshot {
  job: {
    config: { id: string; workerNodeId: string; workerName: string; channel?: string };
    state: {
      status: string;
      steps: { update: { status: string }; restart: { status: string } };
      error?: { code: string; message: string };
    };
  };
  logs: Array<{ source: string; text: string }>;
}

test.concurrent("worker updates skip workers with streaming or background chat work while updating idle workers", async () => {
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "clanky-mesh-worker-update-e2e-"));
  const bin = join(fixtureDirectory, "bin");
  const controllerHome = join(fixtureDirectory, "controller-home");
  const busyWorkerHome = join(fixtureDirectory, "busy-worker-home");
  const idleWorkerHome = join(fixtureDirectory, "idle-worker-home");
  const nodes: ManagedMeshNode[] = [];
  let failure: unknown;
  const cleanupFailures: unknown[] = [];
  try {
    await Promise.all([
      installExternalNativeCopilotProvider(bin),
      installExternalGitHubProvider(bin),
      mkdir(controllerHome, { mode: 0o700 }),
      mkdir(busyWorkerHome, { mode: 0o700 }),
      mkdir(idleWorkerHome, { mode: 0o700 }),
    ]);
    const git = await createGitFixture(fixtureDirectory);
    const command = await compiledClankyCommand();
    const workerEnv = (home: string) => ({
      HOME: home,
      PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
      BASH_ENV: undefined,
      ENV: undefined,
    });
    const startups = [
      startMeshNode({
        role: "controller",
        command,
        environment: { HOME: controllerHome, BASH_ENV: undefined, ENV: undefined },
      }).then((node) => {
        nodes.push(node);
        return node;
      }),
      startMeshNode({
        role: "worker",
        command,
        outboundOnly: true,
        instanceName: "busy-worker",
        environment: workerEnv(busyWorkerHome),
      }).then((node) => {
        nodes.push(node);
        return node;
      }),
      startMeshNode({
        role: "worker",
        command,
        outboundOnly: true,
        instanceName: "idle-worker",
        environment: workerEnv(idleWorkerHome),
      }).then((node) => {
        nodes.push(node);
        return node;
      }),
    ] as const;
    await Promise.allSettled(startups);
    const [controller, busyWorker, idleWorker] = await Promise.all(startups);
    await Promise.all([
      enrollMeshWorker(controller, busyWorker),
      enrollMeshWorker(controller, idleWorker),
    ]);

    const meshStatus = await pollUntil(
      async () => await meshJsonRequest<{
        workers: Array<{ workerNodeId: string; workerInstanceName: string | null }>;
      }>(controller, "/api/mesh/status"),
      (response) => response.status === 200 && response.body.workers.length === 2,
      { description: "both enrolled workers in mesh status", timeoutMs: 10_000 },
    );
    const busyNodeId = meshStatus.body.workers.find((entry) => entry.workerInstanceName === "busy-worker")!.workerNodeId;
    const idleNodeId = meshStatus.body.workers.find((entry) => entry.workerInstanceName === "idle-worker")!.workerNodeId;

    const hosts = await pollUntil(
      async () => await meshJsonRequest<ExecutionHost[]>(controller, "/api/execution-hosts"),
      (response) => response.status === 200
        && response.body.some((entry) => entry.ref.kind === "mesh" && entry.ref.nodeId === busyNodeId),
      { description: "busy worker execution host", timeoutMs: 10_000 },
    );
    const busyHost = hosts.body.find((entry) => entry.ref.kind === "mesh" && entry.ref.nodeId === busyNodeId)!;
    await pollUntil(
      async () => await meshJsonRequest<{ success: boolean }>(
        controller,
        `/api/execution-hosts/mesh/${encodeURIComponent(busyNodeId)}/exec`,
        {
          method: "POST",
          body: {
            command: "git",
            args: ["branch", "--show-current"],
            cwd: git.repositoryDirectory,
            timeoutMs: MESH_OPERATION_TIMEOUT_MS,
          },
        },
      ),
      (response) => response.status === 200 && response.body.success,
      { description: "busy-worker outbound connection readiness", timeoutMs: MESH_OPERATION_TIMEOUT_MS },
    );
    const workspace = await meshJsonRequest<{ id: string }>(controller, "/api/workspaces", {
      method: "POST",
      body: {
        name: "Worker Update Guard",
        directory: git.repositoryDirectory,
        executionHost: busyHost.ref,
        allowClankyContext: false,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      },
    });
    expect(workspace.status, JSON.stringify(workspace.body)).toBe(201);
    const models = await meshJsonRequest<Array<{
      providerID: string; modelID: string; connected: boolean;
    }>>(controller, `/api/models?workspaceId=${workspace.body.id}`);
    expect(models.status).toBe(200);
    const connected = models.body.find((entry) => entry.connected && entry.providerID === "copilot");
    if (!connected) throw new Error("Deterministic Copilot model unavailable");

    const chat = await meshJsonRequest<Chat>(controller, "/api/chats", {
      method: "POST",
      body: {
        name: "Background Monitor",
        workspaceId: workspace.body.id,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
        useWorktree: false,
      },
    });
    expect(chat.status, JSON.stringify(chat.body)).toBe(201);
    const chatId = chat.body.config.id;
    const chatPath = `/api/chats/${encodeURIComponent(chatId)}`;

    // 1. Streaming chat blocks updates on busy-worker while idle-worker still starts.
    const waitPath = join(fixtureDirectory, "stream-release.txt");
    const streamSent = await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST",
      body: { message: `Hold stream open. [wait-for-file:${waitPath}]` },
    });
    expect(streamSent.status, JSON.stringify(streamSent.body)).toBe(200);
    await pollUntil(
      async () => await meshJsonRequest<Chat>(controller, chatPath),
      (response) => response.status === 200 && response.body.state.status === "streaming",
      { description: "chat to enter streaming status", timeoutMs: 10_000 },
    );

    // 1a. Targeted single-worker update validates workerNodeId, only inspects that worker, and preserves global channel preferences.
    const unknownWorkerUpdate = await meshJsonRequest<{ error?: string; message?: string }>(controller, "/api/worker-update-jobs", {
      method: "POST",
      body: { workerNodeId: "missing-worker-node", channel: "default" },
    });
    expect(unknownWorkerUpdate.status, JSON.stringify(unknownWorkerUpdate.body)).toBe(404);
    expect(unknownWorkerUpdate.body.error).toBe("not_found");

    const targetedBusyUpdate = await meshJsonRequest<StartWorkerUpdatesResponse>(controller, "/api/worker-update-jobs", {
      method: "POST",
      body: { workerNodeId: busyNodeId, channel: "latest" },
    });
    expect(targetedBusyUpdate.status, JSON.stringify(targetedBusyUpdate.body)).toBe(202);
    expect(targetedBusyUpdate.body.totalWorkers).toBe(1);
    expect(targetedBusyUpdate.body.results).toHaveLength(1);
    expect(targetedBusyUpdate.body.results[0]).toMatchObject({
      workerNodeId: busyNodeId,
      workerName: "busy-worker",
      status: "skipped",
      reason: "worker_active",
    });
    if (targetedBusyUpdate.body.results[0]?.status === "skipped") {
      await meshJsonRequest(
        controller,
        `/api/worker-update-jobs/${encodeURIComponent(targetedBusyUpdate.body.results[0].jobId)}/dismiss`,
        { method: "POST" },
      );
    }
    const prefsAfterTargetedBusy = await meshJsonRequest<{ mode: string }>(controller, "/api/preferences/worker-updates");
    expect(prefsAfterTargetedBusy.status, JSON.stringify(prefsAfterTargetedBusy.body)).toBe(200);
    expect(prefsAfterTargetedBusy.body.mode).toBe("default");

    const streamingUpdate = await meshJsonRequest<StartWorkerUpdatesResponse>(controller, "/api/worker-update-jobs", {
      method: "POST",
      body: { channel: "default" },
    });
    expect(streamingUpdate.status, JSON.stringify(streamingUpdate.body)).toBe(202);
    expect(streamingUpdate.body.totalWorkers).toBe(2);
    const streamingBusyResult = streamingUpdate.body.results.find((entry) => entry.workerNodeId === busyNodeId);
    const streamingIdleResult = streamingUpdate.body.results.find((entry) => entry.workerNodeId === idleNodeId);
    expect(streamingBusyResult).toMatchObject({
      workerNodeId: busyNodeId,
      status: "skipped",
      reason: "worker_active",
    });
    expect(streamingIdleResult?.status).toBe("started");

    await Bun.write(waitPath, "release");
    await pollUntil(
      async () => await meshJsonRequest<Chat>(controller, chatPath),
      (response) => response.status === 200 && response.body.state.status === "idle",
      { description: "streaming chat to return to idle", timeoutMs: 10_000 },
    );

    // 2. Idle chat with owned running background subagent displays as "background" and still blocks worker updates.
    const resultPath = join(fixtureDirectory, "background-result.txt");
    const releasePath = join(fixtureDirectory, "background-release.txt");
    const bgSent = await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST",
      body: { message: `Monitor the background task. [background-result:${resultPath}] [continuation-release:${releasePath}]` },
    });
    expect(bgSent.status, JSON.stringify(bgSent.body)).toBe(200);
    const hasRunningOwnedBackgroundActivity = (entry: Chat | null): boolean => Boolean(
      entry
      && entry.state.harness?.activity?.observation === "available"
      && entry.state.harness.activity.activities?.some(
        (activity) => activity.ownership === "owned" && activity.status === "running",
      ),
    );
    const backgroundChat = await pollUntil(
      async () => {
        const response = await meshJsonRequest<Chat[]>(controller, "/api/chats");
        return response.status === 200
          ? response.body.find((entry) => entry.config.id === chatId) ?? null
          : null;
      },
      (entry) => entry !== null
        && entry.state.status === "idle"
        && hasRunningOwnedBackgroundActivity(entry),
      { description: "idle chat with running owned background work", timeoutMs: 10_000 },
    );
    expect(backgroundChat!.state.status).toBe("idle");
    expect(hasRunningOwnedBackgroundActivity(backgroundChat)).toBe(true);

    const bgUpdate = await meshJsonRequest<StartWorkerUpdatesResponse>(controller, "/api/worker-update-jobs", {
      method: "POST",
      body: { channel: "default" },
    });
    expect(bgUpdate.status, JSON.stringify(bgUpdate.body)).toBe(202);
    const bgBusyResult = bgUpdate.body.results.find((entry) => entry.workerNodeId === busyNodeId);
    expect(bgBusyResult).toMatchObject({
      workerNodeId: busyNodeId,
      workerName: "busy-worker",
      status: "skipped",
      reason: "worker_active",
    });
    if (!bgBusyResult || bgBusyResult.status !== "skipped") {
      throw new Error(`Expected busy-worker to be skipped, got: ${JSON.stringify(bgBusyResult)}`);
    }
    expect(bgBusyResult.message).toContain("Background Monitor");

    const skippedSnapshot = await meshJsonRequest<WorkerUpdateJobSnapshot>(
      controller,
      `/api/worker-update-jobs/${encodeURIComponent(bgBusyResult.jobId)}`,
    );
    expect(skippedSnapshot.status, JSON.stringify(skippedSnapshot.body)).toBe(200);
    expect(skippedSnapshot.body.job.state.status).toBe("skipped_active");
    expect(skippedSnapshot.body.job.state.steps.update.status).toBe("skipped");
    expect(skippedSnapshot.body.job.state.steps.restart.status).toBe("skipped");
    expect(skippedSnapshot.body.job.state.error).toBeUndefined();
    expect(skippedSnapshot.body.logs.some(
      (entry) => entry.source === "system" && entry.text.includes("Background Monitor"),
    )).toBe(true);

    const dismissed = await meshJsonRequest<{ success: boolean; dismissed: boolean }>(
      controller,
      `/api/worker-update-jobs/${encodeURIComponent(bgBusyResult.jobId)}/dismiss`,
      { method: "POST" },
    );
    expect(dismissed.status, JSON.stringify(dismissed.body)).toBe(200);
    expect(dismissed.body).toEqual({ success: true, dismissed: true });

    // 3. Once background work completes, the chat returns to "idle" and worker updates admit busy-worker.
    await Bun.write(resultPath, "Pipeline complete.");
    await Bun.write(releasePath, "release");
    const settledChat = await pollUntil(
      async () => {
        const list = await meshJsonRequest<Chat[]>(controller, "/api/chats");
        const snapshot = await meshJsonRequest<{
          transcript: { messages: Array<{ role: string; content: string }> };
        }>(controller, `${chatPath}/snapshot?full=1`);
        const entry = list.status === 200
          ? list.body.find((candidate) => candidate.config.id === chatId) ?? null
          : null;
        return {
          entry,
          hasReport: snapshot.status === 200 && snapshot.body.transcript.messages.some(
            (message) => message.role === "assistant" && message.content.includes("Background report: Pipeline complete."),
          ),
        };
      },
      (observed) => observed.entry !== null
        && observed.hasReport
        && observed.entry.state.status === "idle"
        && !hasRunningOwnedBackgroundActivity(observed.entry),
      { description: "background work to settle and chat to return to truly idle", timeoutMs: 10_000 },
    );
    expect(hasRunningOwnedBackgroundActivity(settledChat.entry)).toBe(false);

    // 3. Running code automation keeps busy-worker skipped even while its chat stays idle.
    const autoStartedPath = join(fixtureDirectory, "automation-started.txt");
    const autoReleasePath = join(fixtureDirectory, "automation-release.txt");
    const automation = await meshJsonRequest<{ config: { id: string } }>(controller, "/api/automations", {
      method: "POST",
      body: {
        name: "Deterministic Sync",
        workspaceId: workspace.body.id,
        prompt: "Hold deterministic automation open",
        code: `import { existsSync, writeFileSync } from "node:fs";
export default async function run() {
  writeFileSync(${JSON.stringify(autoStartedPath)}, "started");
  while (!existsSync(${JSON.stringify(autoReleasePath)})) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}`,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
        useWorktree: false,
        enabled: false,
        schedule: { startAtLocal: "2025-01-01T00:00", timezone: "UTC", interval: { value: 1, unit: "days" } },
      },
    });
    expect(automation.status, JSON.stringify(automation.body)).toBe(201);
    const automationRun = await meshJsonRequest<{ id: string }>(
      controller,
      `/api/automations/${encodeURIComponent(automation.body.config.id)}/run`,
      { method: "POST" },
    );
    expect(automationRun.status, JSON.stringify(automationRun.body)).toBe(202);
    const runPath = `/api/automation-runs/${encodeURIComponent(automationRun.body.id)}`;
    const activeRun = await pollUntil(
      async () => ({
        run: await meshJsonRequest<{ status: string; error?: string }>(controller, runPath),
        started: await Bun.file(autoStartedPath).exists(),
      }),
      (observed) => observed.run.status === 200
        && (observed.run.body.status === "failed" || (observed.run.body.status === "running" && observed.started)),
      { description: "code automation run to enter running state", timeoutMs: 15_000 },
    );
    expect(activeRun.run.body.status, activeRun.run.body.error).toBe("running");

    const autoUpdate = await meshJsonRequest<StartWorkerUpdatesResponse>(controller, "/api/worker-update-jobs", {
      method: "POST",
      body: { channel: "default" },
    });
    expect(autoUpdate.status, JSON.stringify(autoUpdate.body)).toBe(202);
    const autoBusyResult = autoUpdate.body.results.find((entry) => entry.workerNodeId === busyNodeId);
    expect(autoBusyResult).toMatchObject({
      workerNodeId: busyNodeId,
      workerName: "busy-worker",
      status: "skipped",
      reason: "worker_active",
    });
    if (!autoBusyResult || autoBusyResult.status !== "skipped") {
      throw new Error(`Expected busy-worker to be skipped during code automation, got: ${JSON.stringify(autoBusyResult)}`);
    }
    expect(autoBusyResult.message).toContain("Deterministic Sync");

    await Bun.write(autoReleasePath, "release");
    const completedRun = await pollUntil(
      async () => await meshJsonRequest<{ status: string }>(controller, runPath),
      (response) => response.status === 200 && ["completed", "failed", "interrupted"].includes(response.body.status),
      { description: "code automation run to complete", timeoutMs: 15_000 },
    );
    expect(completedRun.body.status).toBe("completed");
    await meshJsonRequest(controller, `/api/worker-update-jobs/${encodeURIComponent(autoBusyResult.jobId)}/dismiss`, {
      method: "POST",
    });
    await meshJsonRequest(controller, `/api/automations/${encodeURIComponent(automation.body.config.id)}`, {
      method: "DELETE",
    });

    // 4. Owned background work that outlives a completed prompt automation still blocks worker
    // updates, while a stale "reconnecting" backing chat after a worker restart does NOT.
    const promptBgResultPath = join(fixtureDirectory, "prompt-auto-bg-result.txt");
    const promptBgReleasePath = join(fixtureDirectory, "prompt-auto-bg-release.txt");
    const promptAutomation = await meshJsonRequest<{ config: { id: string } }>(controller, "/api/automations", {
      method: "POST",
      body: {
        name: "Completed Newsletter",
        workspaceId: workspace.body.id,
        prompt: `Finish with background follow-up. [background-result:${promptBgResultPath}] [continuation-release:${promptBgReleasePath}]`,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
        useWorktree: false,
        enabled: false,
        schedule: { startAtLocal: "2025-01-01T00:00", timezone: "UTC", interval: { value: 1, unit: "days" } },
      },
    });
    expect(promptAutomation.status, JSON.stringify(promptAutomation.body)).toBe(201);
    const promptRun = await meshJsonRequest<{ id: string }>(
      controller,
      `/api/automations/${encodeURIComponent(promptAutomation.body.config.id)}/run`,
      { method: "POST" },
    );
    expect(promptRun.status, JSON.stringify(promptRun.body)).toBe(202);
    const completedPromptRun = await pollUntil(
      async () => await meshJsonRequest<{ status: string; chatId?: string; error?: string }>(
        controller,
        `/api/automation-runs/${encodeURIComponent(promptRun.body.id)}`,
      ),
      (response) => response.status === 200 && ["completed", "failed", "interrupted"].includes(response.body.status),
      { description: "prompt automation run to complete", timeoutMs: 15_000 },
    );
    expect(completedPromptRun.body.status, completedPromptRun.body.error).toBe("completed");
    expect(completedPromptRun.body.chatId).toBeTruthy();

    const promptAutoChatPath = `/api/chats/${encodeURIComponent(completedPromptRun.body.chatId!)}`;
    await pollUntil(
      async () => await meshJsonRequest<Chat>(controller, promptAutoChatPath),
      (response) => response.status === 200
        && response.body.state.status === "idle"
        && hasRunningOwnedBackgroundActivity(response.body),
      { description: "completed prompt automation backing chat to have running background work", timeoutMs: 10_000 },
    );
    const promptBgUpdate = await meshJsonRequest<StartWorkerUpdatesResponse>(controller, "/api/worker-update-jobs", {
      method: "POST",
      body: { channel: "default" },
    });
    expect(promptBgUpdate.status, JSON.stringify(promptBgUpdate.body)).toBe(202);
    const promptBgBusyResult = promptBgUpdate.body.results.find((entry) => entry.workerNodeId === busyNodeId);
    expect(promptBgBusyResult).toMatchObject({
      workerNodeId: busyNodeId,
      workerName: "busy-worker",
      status: "skipped",
      reason: "worker_active",
    });
    if (!promptBgBusyResult || promptBgBusyResult.status !== "skipped") {
      throw new Error(`Expected busy-worker to be skipped while completed automation background work runs, got: ${JSON.stringify(promptBgBusyResult)}`);
    }
    await meshJsonRequest(controller, `/api/worker-update-jobs/${encodeURIComponent(promptBgBusyResult.jobId)}/dismiss`, {
      method: "POST",
    });

    await Bun.write(promptBgResultPath, "Newsletter sent.");
    await Bun.write(promptBgReleasePath, "release");
    await pollUntil(
      async () => await meshJsonRequest<Chat>(controller, promptAutoChatPath),
      (response) => response.status === 200
        && response.body.state.status === "idle"
        && !hasRunningOwnedBackgroundActivity(response.body),
      { description: "completed prompt automation background work to settle", timeoutMs: 10_000 },
    );

    await restartMeshNode(busyWorker);
    await pollUntil(
      async () => await meshJsonRequest<{ success: boolean }>(
        controller,
        `/api/execution-hosts/mesh/${encodeURIComponent(busyNodeId)}/exec`,
        {
          method: "POST",
          body: {
            command: "git",
            args: ["branch", "--show-current"],
            cwd: git.repositoryDirectory,
            timeoutMs: MESH_OPERATION_TIMEOUT_MS,
          },
        },
      ),
      (response) => response.status === 200 && response.body.success,
      { description: "busy-worker outbound reconnection after restart", timeoutMs: MESH_OPERATION_TIMEOUT_MS },
    );
    await pollUntil(
      async () => await meshJsonRequest<Chat>(controller, chatPath),
      (response) => response.status === 200 && response.body.state.status === "idle",
      { description: "standalone chat to recover to idle after worker restart", timeoutMs: 15_000 },
    );
    const staleAutomationChat = await meshJsonRequest<Chat>(controller, promptAutoChatPath);
    expect(staleAutomationChat.status, JSON.stringify(staleAutomationChat.body)).toBe(200);
    expect(staleAutomationChat.body.state.status).toBe("reconnecting");

    // 5. Manually interrupting a streaming chat clears stale observed activity so it returns to Idle (not Background)
    //    and does not block worker updates.
    const interruptWaitPath = join(fixtureDirectory, "interrupt-wait.txt");
    const interruptTurnSent = await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST",
      body: { message: `Hold stream for manual interrupt. [wait-for-file:${interruptWaitPath}]` },
    });
    expect(interruptTurnSent.status, JSON.stringify(interruptTurnSent.body)).toBe(200);
    await pollUntil(
      async () => await meshJsonRequest<Chat>(controller, chatPath),
      (response) => response.status === 200
        && response.body.state.status === "streaming"
        && response.body.state.harness?.activity?.observation === "available"
        && response.body.state.harness.activity.principalProcessing === true,
      { description: "streaming chat to publish observed principalProcessing before interrupt", timeoutMs: 10_000 },
    );
    const interrupted = await meshJsonRequest<Chat>(controller, `${chatPath}/interrupt`, {
      method: "POST",
      body: {},
    });
    expect(interrupted.status, JSON.stringify(interrupted.body)).toBe(200);
    expect(interrupted.body.state.status).toBe("idle");
    expect(interrupted.body.state.harness?.activity).toEqual({
      observation: "unavailable",
      reason: "disconnected",
    });
    expect(interrupted.body.state.connectionStatus).toBe("disconnected");

    // 6. Once all real work completes (and the interrupted chat is truly idle), a targeted update admits only busy-worker without mutating global preferences.
    const targetedIdleUpdate = await meshJsonRequest<StartWorkerUpdatesResponse>(controller, "/api/worker-update-jobs", {
      method: "POST",
      body: { workerNodeId: busyNodeId, channel: "latest" },
    });
    expect(targetedIdleUpdate.status, JSON.stringify(targetedIdleUpdate.body)).toBe(202);
    expect(targetedIdleUpdate.body.totalWorkers).toBe(1);
    expect(targetedIdleUpdate.body.results).toHaveLength(1);
    const targetedIdleResult = targetedIdleUpdate.body.results[0];
    expect(targetedIdleResult).toMatchObject({
      workerNodeId: busyNodeId,
      workerName: "busy-worker",
      status: "started",
    });
    if (!targetedIdleResult || targetedIdleResult.status !== "started") {
      throw new Error(`Expected targeted busy-worker update to start, got: ${JSON.stringify(targetedIdleResult)}`);
    }
    const prefsAfterTargetedIdle = await meshJsonRequest<{ mode: string }>(controller, "/api/preferences/worker-updates");
    expect(prefsAfterTargetedIdle.status, JSON.stringify(prefsAfterTargetedIdle.body)).toBe(200);
    expect(prefsAfterTargetedIdle.body.mode).toBe("default");

    const targetedSnapshot = await meshJsonRequest<WorkerUpdateJobSnapshot>(
      controller,
      `/api/worker-update-jobs/${encodeURIComponent(targetedIdleResult.jobId)}`,
    );
    expect(targetedSnapshot.status, JSON.stringify(targetedSnapshot.body)).toBe(200);
    expect(targetedSnapshot.body.job.config.workerNodeId).toBe(busyNodeId);
    expect(targetedSnapshot.body.job.config.channel).toBe("latest");

    // Bulk update omitting workerNodeId still covers all enrolled workers.
    const bulkUpdate = await meshJsonRequest<StartWorkerUpdatesResponse>(controller, "/api/worker-update-jobs", {
      method: "POST",
      body: { channel: "default" },
    });
    expect(bulkUpdate.status, JSON.stringify(bulkUpdate.body)).toBe(202);
    expect(bulkUpdate.body.totalWorkers).toBe(2);
  } catch (error) {
    failure = error;
    console.error("Mesh journey failure:", error);
    for (const node of nodes) console.error(meshNodeDiagnostics(node));
  } finally {
    for (const node of nodes.reverse()) {
      try {
        await stopMeshNode(node);
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    try {
      await rm(fixtureDirectory, { recursive: true, force: true });
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  if (cleanupFailures.length > 0) {
    throw new AggregateError(
      failure === undefined ? cleanupFailures : [failure, ...cleanupFailures],
      "Failed to clean up Mesh worker update fixtures",
    );
  }
  if (failure !== undefined) {
    throw failure;
  }
}, 120_000);
