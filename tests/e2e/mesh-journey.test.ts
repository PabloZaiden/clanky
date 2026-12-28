import { expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { publishBackgroundResult } from "./providers/background-work";
import { runAutomation } from "./support/automations";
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
  displayName?: string | null;
  reportedName?: string | null;
}

interface Chat {
  config: { id: string; name?: string };
  state: {
    status: "idle" | "blocked" | "starting" | "streaming" | "waiting" | "interrupting" | "reconnecting" | "stopped" | "failed" | "done";
    session?: { id: string };
    worktree?: { workingBranch: string };
    error?: { message: string };
    connectionStatus?: string;
    harness?: {
      remoteExecutionLost?: boolean;
      remoteExecutionReleased?: boolean;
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

interface ChatSnapshot extends Chat {
  transcript: { messages: Array<{ role: string; content: string }> };
}

type ChildSnapshot = Pick<ChatSnapshot, "transcript">;

function nodeRegistrar(nodes: ManagedMeshNode[]) {
  return (node: ManagedMeshNode) => {
    nodes.push(node);
    return node;
  };
}

function waitForWorkerBranch(controller: ManagedMeshNode, workerNodeId: string, directory: string, description: string) {
  return pollUntil((signal) => meshJsonRequest<{
    success: boolean; exitCode: number; stdout: string; stderr: string;
  }>(controller, `/api/execution-hosts/mesh/${encodeURIComponent(workerNodeId)}/exec`, {
    method: "POST", signal,
    body: {
      command: "git",
      args: ["branch", "--show-current"],
      cwd: directory,
      timeoutMs: MESH_OPERATION_TIMEOUT_MS,
    },
  }), (response) => response.status === 200 && response.body.success, {
    description,
    timeoutMs: MESH_OPERATION_TIMEOUT_MS,
    formatLastObserved: ({ status, body }) => `HTTP ${status}, success=${body.success}, exitCode=${body.exitCode}`,
  });
}

async function createCopilotWorkspace(
  controller: ManagedMeshNode, executionHost: ExecutionHost["ref"], directory: string, name: string,
) {
  const workspace = await meshJsonRequest<{ id: string }>(controller, "/api/workspaces", {
    method: "POST",
    body: {
      name,
      directory,
      executionHost,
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
  return { workspace, connected };
}

function describeChat(chat: Chat): string {
  const { status, connectionStatus, harness } = chat.state;
  return `status=${status}, connection=${connectionStatus}, activity=${harness?.activity?.observation}, processing=${harness?.activity?.principalProcessing}`;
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
    { description, timeoutMs, formatLastObserved: describeChat },
  );
}

test.concurrent("users enroll a worker, iterate on a plan and implement it in one chat", async () => {
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "clanky-mesh-e2e-"));
  const bin = join(fixtureDirectory, "bin");
  const controllerHome = join(fixtureDirectory, "controller-home");
  const workerHome = join(fixtureDirectory, "worker-home");
  const nodes: ManagedMeshNode[] = [];
  const registerNode = nodeRegistrar(nodes);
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
    expect(host.displayName).toBeNull();
    expect(host.reportedName).toBe("smoke-worker");
    const workerNodeId = host.ref.nodeId!;
    const renamed = await meshJsonRequest<{
      worker: { workerNodeId: string; displayName: string | null; workerInstanceName: string | null };
    }>(controller, `/api/mesh/workers/${encodeURIComponent(workerNodeId)}/display-name`, {
      method: "PATCH",
      body: { displayName: "Build Box" },
    });
    expect(renamed.status, renamed.request).toBe(200);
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
    const execution = await waitForWorkerBranch(
      controller, workerNodeId, git.repositoryDirectory, "outbound worker connection to execute in its project",
    );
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
      complete: boolean;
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
    expect(migrationStatus.status).toBe(200);
    expect(migrationStatus.body.complete).toBe(true);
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

    const { workspace, connected } = await createCopilotWorkspace(
      controller, host.ref, git.repositoryDirectory, "Everyday project",
    );
    const refreshedWorkspaceLimits = await meshJsonRequest<{
      supported: boolean;
      limits: {
        items: Array<{ id: string; usedPercent?: number }>;
      } | null;
    }>(controller, `/api/workspaces/${encodeURIComponent(workspace.body.id)}/subscription-limits/refresh`, {
      method: "POST",
    });
    expect(refreshedWorkspaceLimits.status).toBe(200);
    expect(refreshedWorkspaceLimits.body.supported).toBe(true);
    expect(refreshedWorkspaceLimits.body.limits?.items).toContainEqual(
      expect.objectContaining({ id: "premium_interactions", usedPercent: 35 }),
    );
    const chat = await meshJsonRequest<Chat>(controller, "/api/chats", {
      method: "POST",
      body: {
        name: "Implement a project change",
        workspaceId: workspace.body.id,
        automationContext: { folder: "exhibition-reminder" },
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
    const send = async (message: string) => {
      const sent = await meshJsonRequest(controller, `${chatPath}/messages`, {
        method: "POST", body: { message },
      });
      expect(sent.status, sent.request).toBe(200);
      await waitForChat(controller, chatPath, "planning conversation response", (state) => state.status === "idle");
    };
    expect((await document("plan")).exists).toBe(false);
    const requirements = "[plan-first] Create the requested fixture change.";
    await send(requirements);
    expect((await document("plan")).content).toContain("Create the requested fixture change");
    expect((await document("status-file")).content).toContain("Waiting for implementation");
    const snapshot = await meshJsonRequest<ChatSnapshot>(controller, `${chatPath}/snapshot?full=1`);
    expect(snapshot.status).toBe(200);
    const firstMessage = snapshot.body.transcript.messages.find((message) => message.role === "user")?.content;
    expect(firstMessage).toContain(requirements);
    expect(snapshot.body.transcript.messages.some(
      (entry) => entry.role === "assistant" && entry.content.trim().length > 0,
    )).toBe(true);
    // Marking a chat done immediately releases its remote harness; both explicit reconnect
    // and follow-up messages resume the same session cleanly without flagging remoteExecutionLost.
    const sessionIdBeforeDone = snapshot.body.state.session?.id;
    expect(sessionIdBeforeDone).toBeTruthy();
    const markedDone = await meshJsonRequest<Chat>(controller, `${chatPath}/done`, { method: "POST" });
    expect(markedDone.status, markedDone.request).toBe(200);
    expect(markedDone.body.state.status).toBe("done");
    expect(markedDone.body.state.connectionStatus).toBe("disconnected");
    expect(markedDone.body.state.harness?.remoteExecutionReleased).toBe(true);
    const reconnectedAfterDone = await meshJsonRequest<Chat>(controller, `${chatPath}/reconnect`, { method: "POST" });
    expect(reconnectedAfterDone.status, reconnectedAfterDone.request).toBe(200);
    expect(reconnectedAfterDone.body.state.connectionStatus).toBe("connected");
    expect(reconnectedAfterDone.body.state.session?.id).toBe(sessionIdBeforeDone);
    expect(reconnectedAfterDone.body.state.harness?.remoteExecutionLost).toBeUndefined();
    expect(reconnectedAfterDone.body.state.harness?.remoteExecutionReleased).toBeUndefined();
    const markedDoneAgain = await meshJsonRequest<Chat>(controller, `${chatPath}/done`, { method: "POST" });
    expect(markedDoneAgain.status, markedDoneAgain.request).toBe(200);
    expect(markedDoneAgain.body.state.connectionStatus).toBe("disconnected");
    expect(markedDoneAgain.body.state.harness?.remoteExecutionReleased).toBe(true);
    await send("[revise-plan] Include documentation.");
    const resumedAfterDone = await meshJsonRequest<ChatSnapshot>(controller, `${chatPath}/snapshot`);
    expect(resumedAfterDone.status).toBe(200);
    expect(resumedAfterDone.body.state.connectionStatus).toBe("connected");
    expect(resumedAfterDone.body.state.session?.id).toBe(sessionIdBeforeDone);
    expect(resumedAfterDone.body.state.harness?.remoteExecutionLost).toBeUndefined();
    expect(resumedAfterDone.body.state.harness?.remoteExecutionReleased).toBeUndefined();
    expect((await document("plan")).content).toContain("Include documentation");
    const implementation = await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST", body: { message: "[confirm-implementation] [provider-write] Implement the revised plan now." },
    });
    expect(implementation.status, implementation.request).toBe(200);
    const waiting = await waitForChat(controller, chatPath, "native implementation confirmation",
      (state) => state.harness?.questions?.some((question) => question.status === "pending") === true,
    );
    const question = waiting.state.harness!.questions!.find((question) => question.status === "pending")!;
    const updated = await meshJsonRequest(controller, `/api/workspaces/${workspace.body.id}`, {
      method: "PUT", body: { agentInstructions: "Updated exhibition instructions" },
    });
    expect(updated.status, updated.request).toBe(200);
    await restartMeshNode(controller);
    await waitForChat(controller, chatPath, "remote conversation reattachment after controller restart",
      (state) => state.status === "waiting" && state.connectionStatus === "connected",
      MESH_OPERATION_TIMEOUT_MS,
    );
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
    expect(resetName.status, resetName.request).toBe(200);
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
    expect(answered.status, answered.request).toBe(200);
    const implemented = await waitForChat(controller, chatPath, "implementation after restored native question",
      (state) => state.status === "idle",
    );
    const changes = await meshJsonRequest<Array<{ path: string; patch?: string }>>(
      controller, `${chatPath}/diff`,
    );
    expect(changes.status, changes.request).toBe(200);
    expect(changes.body.map((file) => file.path).sort())
      .toEqual(["README.md", "e2e-committed-change.txt", "e2e-provider-change.txt"]);
    expect(changes.body.every((file) => file.patch === undefined)).toBe(true);
    const base = changes.headers.get("X-Clanky-Diff-Base");
    if (!base) throw new Error("Chat Diff did not identify its comparison base");
    const selectedFile = await meshJsonRequest<{ patch: string }>(
      controller,
      `${chatPath}/diff/file?${new URLSearchParams({ base, path: "e2e-provider-change.txt" })}`,
    );
    expect(selectedFile.status, selectedFile.request).toBe(200);
    expect(selectedFile.body.patch).toContain("+created by the external Copilot provider");
    const repository = await meshJsonRequest<{
      branch: string | null; pullRequestLookup: string;
    }>(controller, `${chatPath}/repository-context`);
    expect(repository.status, repository.request).toBe(200);
    expect(repository.body.branch).toBe(implemented.state.worktree?.workingBranch ?? null);
    if (!repository.body.branch) throw new Error("Chat did not retain its working branch");
    expect(await readGitBranchFile(git, repository.body.branch, "e2e-committed-change.txt"))
      .toBe("committed implementation");
    expect((await document("status-file")).content).toContain("Implementation complete");
    await send("[agent-instructions-check]");
    const resumed = await meshJsonRequest<ChatSnapshot>(controller, `${chatPath}/snapshot?full=1`);
    const report = resumed.body.transcript.messages.findLast(message => message.role === "assistant")?.content;
    expect(report).toContain("Updated exhibition instructions");
    expect(report).toContain("exhibition-reminder");
    expect(await gitStatus(git)).toBe("");

    // Restarting only the worker invalidates the controller's cached Mesh execution session;
    // the next workspace exec must transparently open a fresh session and succeed.
    await restartMeshNode(worker);
    const recoveredExec = await pollUntil(
      async () => await meshJsonRequest<{ success: boolean; stdout: string; exitCode: number }>(
        controller,
        `/api/workspaces/${encodeURIComponent(workspace.body.id)}/exec`,
        { method: "POST", body: { command: "echo", args: ["mesh-session-recovered"] } },
      ),
      (result) => result.status === 200 && result.body.stdout === "mesh-session-recovered\n",
      { timeoutMs: MESH_OPERATION_TIMEOUT_MS, description: "transparent Mesh session recovery after worker restart" },
    );
    expect(recoveredExec.body).toMatchObject({ success: true, stdout: "mesh-session-recovered\n", exitCode: 0 });

    // Concurrent Mesh workspace exec calls overlap and stream >300 KB output without hitting output caps.
    const meshBarrierA = join(fixtureDirectory, ".mesh-exec-barrier-a");
    const meshBarrierB = join(fixtureDirectory, ".mesh-exec-barrier-b");
    const meshRendezvous = (mine: string, peer: string, tag: string) =>
      `const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(mine)},"1");`
      + `const deadline=Date.now()+4000;while(!fs.existsSync(${JSON.stringify(peer)})){`
      + `if(Date.now()>deadline)process.exit(2);Bun.sleepSync(10);}console.log(${JSON.stringify(tag)});`;
    const [meshParallelA, meshParallelB, meshLarge] = await Promise.all([
      meshJsonRequest<{ success: boolean; stdout: string; exitCode: number }>(
        controller,
        `/api/workspaces/${encodeURIComponent(workspace.body.id)}/exec`,
        { method: "POST", body: { command: process.execPath, args: ["-e", meshRendezvous(meshBarrierA, meshBarrierB, "mesh-a")] } },
      ),
      meshJsonRequest<{ success: boolean; stdout: string; exitCode: number }>(
        controller,
        `/api/workspaces/${encodeURIComponent(workspace.body.id)}/exec`,
        { method: "POST", body: { command: process.execPath, args: ["-e", meshRendezvous(meshBarrierB, meshBarrierA, "mesh-b")] } },
      ),
      meshJsonRequest<{ success: boolean; stdout: string; exitCode: number }>(
        controller,
        `/api/workspaces/${encodeURIComponent(workspace.body.id)}/exec`,
        { method: "POST", body: { command: process.execPath, args: ["-e", `process.stdout.write("M".repeat(350_000));`] } },
      ),
    ]);
    expect(meshParallelA.status).toBe(200);
    expect(meshParallelA.body).toMatchObject({ success: true, stdout: "mesh-a\n", exitCode: 0 });
    expect(meshParallelB.status).toBe(200);
    expect(meshParallelB.body).toMatchObject({ success: true, stdout: "mesh-b\n", exitCode: 0 });
    expect(meshLarge.status).toBe(200);
    expect(meshLarge.body.success).toBe(true);
    expect(meshLarge.body.stdout).toHaveLength(350_000);

    // Aborting a Mesh workspace exec propagates through Mesh Relay and terminates the worker child process.
    const meshCancelPidFile = join(fixtureDirectory, ".mesh-exec-cancel.pid");
    const meshAbort = new AbortController();
    const meshCancelled = meshJsonRequest(
      controller,
      `/api/workspaces/${encodeURIComponent(workspace.body.id)}/exec`,
      {
        method: "POST",
        signal: meshAbort.signal,
        body: {
          command: process.execPath,
          args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(meshCancelPidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`],
        },
      },
    ).catch(() => null);
    const meshSpawnedPid = await pollUntil(
      async () => {
        const text = await readFile(meshCancelPidFile, "utf8").catch(() => "");
        const parsed = Number.parseInt(text.trim(), 10);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      },
      (pid): pid is number => pid !== null,
      { timeoutMs: MESH_OPERATION_TIMEOUT_MS, description: "cancelled Mesh workspace exec pid" },
    );
    meshAbort.abort();
    await meshCancelled;
    await pollUntil(
      async () => {
        try { process.kill(meshSpawnedPid, 0); return true; } catch { return false; }
      },
      (alive) => !alive,
      { timeoutMs: MESH_OPERATION_TIMEOUT_MS, description: "cancelled Mesh workspace exec process termination" },
    );

    // Unauthenticated callers cannot force unbounded allocations on /api/mesh/internal/harness/rpc.
    const { request: httpRequest } = await import("node:http");
    const unauthOversizedStatus = await new Promise<number>((resolve, reject) => {
      const target = new URL(`${worker.baseUrl}/api/mesh/internal/harness/rpc`);
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path: target.pathname,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(90 * 1024 * 1024),
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.write("{}");
      req.end();
    });
    expect(unauthOversizedStatus).toBe(413);
    const forgedLease = await fetch(`${worker.baseUrl}/api/mesh/internal/harness/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-clanky-mesh-session-id": "non-existent-lease",
        "x-clanky-mesh-session-token": "forged-token",
      },
      body: JSON.stringify({ pad: "x".repeat(1_024) }),
    });
    expect(forgedLease.status).toBe(401);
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

test.concurrent("worker updates skip active chats and admit idle workers after automation work", async () => {
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "clanky-mesh-worker-update-e2e-"));
  const bin = join(fixtureDirectory, "bin");
  const controllerHome = join(fixtureDirectory, "controller-home");
  const busyWorkerHome = join(fixtureDirectory, "busy-worker-home");
  const idleWorkerHome = join(fixtureDirectory, "idle-worker-home");
  const nodes: ManagedMeshNode[] = [];
  const registerNode = nodeRegistrar(nodes);
  let failure: unknown;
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
      }).then(registerNode),
      startMeshNode({
        role: "worker",
        command,
        outboundOnly: true,
        instanceName: "busy-worker",
        environment: workerEnv(busyWorkerHome),
      }).then(registerNode),
      startMeshNode({
        role: "worker",
        command,
        outboundOnly: true,
        instanceName: "idle-worker",
        environment: workerEnv(idleWorkerHome),
      }).then(registerNode),
    ] as const;
    await Promise.allSettled(startups);
    const [controller, busyWorker, idleWorker] = await Promise.all(startups);
    await Promise.all([
      enrollMeshWorker(controller, busyWorker),
      enrollMeshWorker(controller, idleWorker),
    ]);

    const meshStatus = await pollUntil(
      (signal) => meshJsonRequest<{
        workers: Array<{ workerNodeId: string; workerInstanceName: string | null }>;
      }>(controller, "/api/mesh/status", { signal }),
      (response) => response.status === 200 && response.body.workers.length === 2,
      { description: "both enrolled workers in mesh status", timeoutMs: 10_000,
        formatLastObserved: ({ status, body }) => `HTTP ${status}, workers=${body.workers?.length}` },
    );
    const busyNodeId = meshStatus.body.workers.find((entry) => entry.workerInstanceName === "busy-worker")!.workerNodeId;
    const idleNodeId = meshStatus.body.workers.find((entry) => entry.workerInstanceName === "idle-worker")!.workerNodeId;

    const hosts = await pollUntil(
      (signal) => meshJsonRequest<ExecutionHost[]>(controller, "/api/execution-hosts", { signal }),
      (response) => response.status === 200
        && response.body.some((entry) => entry.ref.kind === "mesh" && entry.ref.nodeId === busyNodeId),
      { description: "busy worker execution host", timeoutMs: 10_000,
        formatLastObserved: ({ status, body }) => `HTTP ${status}, hosts=${body.length}` },
    );
    const busyHost = hosts.body.find((entry) => entry.ref.kind === "mesh" && entry.ref.nodeId === busyNodeId)!;
    await waitForWorkerBranch(
      controller, busyNodeId, git.repositoryDirectory, "busy-worker outbound connection readiness",
    );
    const { workspace, connected } = await createCopilotWorkspace(
      controller, busyHost.ref, git.repositoryDirectory, "Worker Update Guard",
    );

    const chat = await meshJsonRequest<Chat>(controller, "/api/chats", {
      method: "POST",
      body: {
        name: "Background Monitor",
        workspaceId: workspace.body.id,
        model: { providerID: connected.providerID, modelID: connected.modelID, variant: "" },
        useWorktree: false,
      },
    });
    expect(chat.status, chat.request).toBe(201);
    const chatPath = `/api/chats/${encodeURIComponent(chat.body.config.id)}`;

    // One bulk request distinguishes a streaming worker from its idle peer.
    const waitPath = join(fixtureDirectory, "stream-release.txt");
    const streamSent = await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST",
      body: { message: `Hold stream open. [wait-for-file:${waitPath}]` },
    });
    expect(streamSent.status, streamSent.request).toBe(200);
    await waitForChat(controller, chatPath, "chat to enter streaming status", (state) => state.status === "streaming");

    const unknownWorkerUpdate = await meshJsonRequest<{ error?: string; message?: string }>(controller, "/api/worker-update-jobs", {
      method: "POST",
      body: { workerNodeId: "missing-worker-node", channel: "default" },
    });
    expect(unknownWorkerUpdate.status, unknownWorkerUpdate.request).toBe(404);
    expect(unknownWorkerUpdate.body.error).toBe("not_found");

    const streamingUpdate = await meshJsonRequest<StartWorkerUpdatesResponse>(controller, "/api/worker-update-jobs", {
      method: "POST",
      body: { channel: "default" },
    });
    expect(streamingUpdate.status, streamingUpdate.request).toBe(202);
    expect(streamingUpdate.body.totalWorkers).toBe(2);
    const streamingBusyResult = streamingUpdate.body.results.find((entry) => entry.workerNodeId === busyNodeId);
    const streamingIdleResult = streamingUpdate.body.results.find((entry) => entry.workerNodeId === idleNodeId);
    expect(streamingBusyResult).toMatchObject({
      status: "skipped",
      reason: "worker_active",
    });
    expect(streamingIdleResult?.status).toBe("started");

    await Bun.write(waitPath, "release");
    await waitForChat(controller, chatPath, "streaming chat to return to idle", (state) => state.status === "idle");

    const targetedUpdate = async () => {
      const response = await meshJsonRequest<StartWorkerUpdatesResponse>(controller, "/api/worker-update-jobs", {
        body: { workerNodeId: busyNodeId, channel: "latest" },
      });
      expect(response.status).toBe(202);
      expect(response.body.totalWorkers).toBe(1);
      expect(response.body.results).toHaveLength(1);
      const result = response.body.results[0]!;
      expect(result.workerNodeId).toBe(busyNodeId);
      return result;
    };
    const expectSkipped = async () => {
      const result = await targetedUpdate();
      if (result.status !== "skipped") throw new Error(`Expected worker update to be skipped, got ${result.status}`);
      expect(result.reason).toBe("worker_active");
      return result;
    };

    // An idle chat may still own running background work.
    const resultPath = join(fixtureDirectory, "background-result.txt");
    const bgSent = await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST",
      body: { message: `Monitor the background task. [delayed-inventory] [background-result:${resultPath}]` },
    });
    expect(bgSent.status, bgSent.request).toBe(200);
    const hasRunningOwnedBackgroundActivity = (state: Chat["state"]): boolean => Boolean(
      state.status === "idle"
      && state.harness?.activity?.observation === "available"
      && state.harness.activity.activities?.some(
        (activity) => activity.ownership === "owned" && activity.status === "running",
      ),
    );
    await waitForChat(controller, chatPath, "idle chat with running owned background work", hasRunningOwnedBackgroundActivity);
    const bgBusyResult = await expectSkipped();
    expect(bgBusyResult.message).toContain("Background Monitor");

    const skippedSnapshot = await meshJsonRequest<WorkerUpdateJobSnapshot>(
      controller,
      `/api/worker-update-jobs/${encodeURIComponent(bgBusyResult.jobId)}`,
    );
    expect(skippedSnapshot.status, skippedSnapshot.request).toBe(200);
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
    expect(dismissed.status, dismissed.request).toBe(200);
    expect(dismissed.body).toEqual({ success: true, dismissed: true });

    const finishBackgroundWork = async (path: string, file: string, result: string) => {
      await publishBackgroundResult(file, result);
      await pollUntil(
        (signal) => meshJsonRequest<ChatSnapshot>(controller, `${path}/snapshot?full=1`, { signal }),
        ({ status, body }) => status === 200 && body.state.status === "idle"
          && !body.state.harness?.activity?.principalProcessing
          && !hasRunningOwnedBackgroundActivity(body.state)
          && body.transcript.messages.some((message) => message.role === "assistant" && message.content.includes(result)),
        { description: "background report and idle chat", timeoutMs: 10_000,
          formatLastObserved: ({ status, body }) => status === 200 ? describeChat(body) : `HTTP ${status}` },
      );
    };
    await finishBackgroundWork(chatPath, resultPath, "Pipeline complete.");

    // The provider releases inventory only after accepting the next prompt.
    await restartMeshNode(busyWorker);
    await waitForChat(controller, chatPath, "parent ready before activity inventory",
      (state) => state.status === "idle" && state.connectionStatus === "connected"
        && state.harness?.remoteExecutionLost === true);
    const children = await meshJsonRequest<{ items: Array<{ id: string }> }>(controller, `${chatPath}/subagents`);
    expect(children.body.items).toHaveLength(1);
    const childPath = `${chatPath}/subagents/${children.body.items[0]!.id}/snapshot`;
    const saved = await meshJsonRequest<ChildSnapshot>(controller, childPath);
    expect(saved.body.transcript.messages.filter((entry) => entry.content.includes("Pipeline complete."))).toHaveLength(1);
    const nextPrompt = "Continue after worker restart.";
    const resumed = await meshJsonRequest(controller, `${chatPath}/messages`, { body: { message: nextPrompt } });
    expect(resumed.status, resumed.request).toBe(200);
    await waitForChat(controller, chatPath, "resumed parent reply", (state) => state.status === "idle");
    const parent = await meshJsonRequest<ChatSnapshot>(controller, `${chatPath}/snapshot?full=1`);
    expect(parent.body.transcript.messages.filter((entry) => entry.role === "assistant"
      && entry.content.includes("Pipeline complete."))).toHaveLength(1);
    expect(parent.body.transcript.messages.filter((entry) => entry.role === "assistant"
      && entry.content.includes(nextPrompt))).toHaveLength(1);

    // An interrupted turn must no longer block a targeted update.
    const interruptWaitPath = join(fixtureDirectory, "interrupt-wait.txt");
    const interruptTurnSent = await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST",
      body: { message: `Hold stream for manual interrupt. [wait-for-file:${interruptWaitPath}]` },
    });
    expect(interruptTurnSent.status, interruptTurnSent.request).toBe(200);
    await waitForChat(controller, chatPath, "observed active turn before interrupt",
      (state) => state.status === "streaming" && state.harness?.activity?.observation === "available"
        && state.harness.activity.principalProcessing === true,
    );
    const interrupted = await meshJsonRequest<Chat>(controller, `${chatPath}/interrupt`, {
      method: "POST",
      body: {},
    });
    expect(interrupted.status, interrupted.request).toBe(200);
    expect(interrupted.body.state.status).toBe("idle");
    expect(interrupted.body.state.harness?.activity).toMatchObject({
      observation: "available",
      principalProcessing: false,
    });
    expect(interrupted.body.state.connectionStatus).toBe("connected");

    const followUp = "Confirm retained session after manual interrupt.";
    const followUpSent = await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST",
      body: { message: followUp },
    });
    expect(followUpSent.status, followUpSent.request).toBe(200);
    await pollUntil(
      (signal) => meshJsonRequest<ChatSnapshot>(controller, `${chatPath}/snapshot?full=1`, { signal }),
      ({ status, body }) => status === 200 && body.state.status === "idle" && body.state.connectionStatus === "connected"
        && body.state.harness?.activity?.observation === "available"
        && body.state.harness.activity.principalProcessing === false
        && body.transcript.messages.some((message) => message.role === "assistant" && message.content.includes(followUp)),
      { description: "reply to post-interrupt follow-up", timeoutMs: 10_000,
        formatLastObserved: ({ status, body }) => status === 200 ? describeChat(body) : `HTTP ${status}` },
    );

    // Read the worker checkout via its chat before starting a targeted update.
    const directory = join(git.repositoryDirectory, ".clanky", "automations", "inventory");
    await mkdir(directory, { recursive: true });
    await Bun.write(join(directory, "automation.json"), JSON.stringify({
      id: "inventory", name: "Workspace inventory", module: "./inventory.ts",
    }));
    await Bun.write(join(directory, "inventory.ts"), `export default async function run(ctx) {
      const branch = await ctx.workspace.exec("git", ["branch", "--show-current"]);
      if (branch.exitCode !== 0) throw new Error(branch.stderr);
      const chats = await ctx.clanky.chats.list({ query: { name: "Background Monitor", limit: 1 } });
      if (!chats.ok) throw new Error(chats.completion);
      return { branch: branch.stdout.trim(), monitor: chats.data.items[0]?.id };
    }`);
    const inventory = await runAutomation(controller, `/api/workspaces/${workspace.body.id}/automations/run`, {
      chatId: chat.body.config.id, folder: "inventory",
    });
    expect(inventory.steps[0]?.output).toEqual({ branch: git.branch, monitor: chat.body.config.id });

    const targetedIdleResult = await targetedUpdate();
    if (targetedIdleResult.status !== "started") {
      throw new Error(`Expected targeted worker update to start, got ${targetedIdleResult.status}`);
    }
    const preferences = await meshJsonRequest<{ mode: string; defaultChannel: string }>(controller, "/api/preferences/worker-updates");
    expect(preferences.status).toBe(200);
    expect(preferences.body).toMatchObject({ mode: "default", defaultChannel: "stable" });

    const targetedSnapshot = await meshJsonRequest<WorkerUpdateJobSnapshot>(
      controller,
      `/api/worker-update-jobs/${encodeURIComponent(targetedIdleResult.jobId)}`,
    );
    expect(targetedSnapshot.status, targetedSnapshot.request).toBe(200);
    expect(targetedSnapshot.body.job.config.workerNodeId).toBe(busyNodeId);
    expect(targetedSnapshot.body.job.config.channel).toBe("latest");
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
