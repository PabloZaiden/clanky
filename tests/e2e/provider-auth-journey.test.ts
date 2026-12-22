import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { E2EApplication } from "./support/application";
import {
  compiledClankyCommand,
  enrollMeshWorker,
  meshJsonRequest,
  meshNodeDiagnostics,
  runMeshCleanup,
  startMeshNode,
  stopMeshNode,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { pollUntil } from "./support/polling";
import { currentEnvironment, requireCommand } from "./support/process";
import { installProviderAuthFixtures } from "./support/provider";
import { LIFECYCLE_TIMEOUT_MS, MESH_OPERATION_TIMEOUT_MS } from "./support/timeouts";

interface ProviderAuthStatus {
  providerID: "opencode" | "copilot" | "codex" | "claude";
  state: "authenticated" | "unauthenticated" | "unavailable" | "unknown";
  signInSupported: boolean;
  manualCommand?: string | null;
  account?: {
    login?: string | null;
    email?: string | null;
    authMethod?: string | null;
  } | null;
  integrations?: Array<{ id: string; connected: boolean }>;
}

interface ExecutionHostProviderAuthResponse {
  supported: boolean;
  providers: ProviderAuthStatus[];
}

interface ProviderAuthSessionSnapshot {
  sessionId: string;
  providerID: string;
  state: string;
  verificationUrl?: string | null;
  userCode?: string | null;
  prompt?: string | null;
  account?: {
    login?: string | null;
    email?: string | null;
  } | null;
}

interface ExecutionHost {
  ref: { kind: string; nodeId?: string };
  capabilities: { providerAuth?: number };
}

type ModelEntry = { modelID: string };
type ApiError = { error: string };

function waitForAuthStep(
  read: (signal: AbortSignal) => Promise<ProviderAuthSessionSnapshot>,
  state: "consent_required" | "completed",
  description: string,
) {
  return pollUntil(read, (snapshot) => {
    if (snapshot.state === state) return true;
    if (["completed", "failed", "expired", "cancelled"].includes(snapshot.state)) {
      throw new Error(`${description}: ${snapshot.state}`);
    }
    return false;
  }, {
    description, timeoutMs: LIFECYCLE_TIMEOUT_MS,
    formatLastObserved: ({ providerID, state }) => `${providerID}: ${state}`,
  });
}

function readMeshSession(controller: ManagedMeshNode, base: string, sessionId: string) {
  return async (signal: AbortSignal) => {
    const result = await meshJsonRequest<ProviderAuthSessionSnapshot>(controller, `${base}/sessions/${sessionId}`, { signal });
    expect(result.status).toBe(200);
    return result.body;
  };
}

test.concurrent("local execution host detects provider auth, runs interactive sign-in and discovers models after login", async () => {
  const application = await E2EApplication.create();
  try {
    await installProviderAuthFixtures(application.providerBinDirectory);
    await application.start();

    // 1. Local execution host advertises providerAuth capability v1.
    const hosts = (await application.json<ExecutionHost[]>("/api/execution-hosts")).data;
    const localHost = hosts.find((entry) => entry.ref.kind === "local");
    expect(localHost).toBeDefined();
    expect(localHost?.capabilities.providerAuth).toBe(1);

    const localNodeId = encodeURIComponent(localHost!.ref.nodeId!);
    const hostBase = `/api/execution-hosts/local/${localNodeId}`;
    const base = `${hostBase}/provider-auth`;
    const initial = (await application.json<ExecutionHostProviderAuthResponse>(base)).data;
    expect(initial.supported).toBe(true);

    const byId = (response: ExecutionHostProviderAuthResponse, id: ProviderAuthStatus["providerID"]) =>
      response.providers.find((entry) => entry.providerID === id)!;

    // 2. Claude is detection-only (never wraps `claude auth login`).
    const claudeInitial = byId(initial, "claude");
    expect(claudeInitial.state).toBe("unauthenticated");
    expect(claudeInitial.signInSupported).toBe(false);
    expect(claudeInitial.manualCommand).toBe("claude auth login");

    // Simulate external `claude auth login` in terminal -> next status probe detects authenticated.
    const authStateDir = join(application.homeDirectory, ".e2e-provider-auth");
    await mkdir(authStateDir, { recursive: true, mode: 0o700 });
    await Bun.write(
      join(authStateDir, "claude.json"),
      JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        email: "claude-e2e@example.com",
        subscriptionType: "max",
      }),
    );
    const claudeAfter = (await application.json<ExecutionHostProviderAuthResponse>(`${base}?providers=claude`)).data;
    expect(claudeAfter.providers).toHaveLength(1);
    expect(claudeAfter.providers[0]?.state).toBe("authenticated");
    expect(claudeAfter.providers[0]?.account?.email).toBe("claude-e2e@example.com");

    // 3. Copilot device-code + interactive consent + model discovery after sign-in.
    const copilotModelsBefore = await application.json<ApiError>(`${hostBase}/chat-models`, {
      method: "POST",
      body: JSON.stringify({ directory: application.runDirectory, providerID: "copilot" }),
    }, 401);
    expect(copilotModelsBefore.data.error).toBe("harness_authentication_required");

    const copilotStart = (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions`, {
      method: "POST",
      body: JSON.stringify({
        providerID: "copilot",
        method: "copilot_github_device_code",
      }),
    }, 201)).data;
    expect(copilotStart.state).toBe("device_code");
    expect(copilotStart.userCode).toBe("GH-9001");
    expect(copilotStart.verificationUrl).toBe("https://github.com/login/device");

    const readSession = (id: string) => async (signal: AbortSignal) =>
      (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions/${id}`, { signal })).data;
    const readCopilot = readSession(copilotStart.sessionId);
    const copilotConsent = await waitForAuthStep(readCopilot, "consent_required", "Copilot consent");
    expect(copilotConsent.prompt).toContain("plaintext");

    const copilotSubmitted = (await application.json<ProviderAuthSessionSnapshot>(
      `${base}/sessions/${copilotStart.sessionId}/input`,
      {
        method: "POST",
        body: JSON.stringify({ consent: "allow" }),
      },
    )).data;
    const copilotDone = copilotSubmitted.state === "completed"
      ? copilotSubmitted
      : await waitForAuthStep(readCopilot, "completed", "Copilot sign-in");
    expect(copilotDone.account?.login).toBe("octo-e2e");

    const copilotStatusAfter = (await application.json<ExecutionHostProviderAuthResponse>(`${base}?providers=copilot`)).data;
    expect(copilotStatusAfter.providers[0]?.state).toBe("authenticated");
    expect(copilotStatusAfter.providers[0]?.account?.login).toBe("octo-e2e");

    const copilotModelsAfter = (await application.json<ModelEntry[]>(
      `${hostBase}/chat-models`,
      {
        method: "POST",
        body: JSON.stringify({ directory: application.runDirectory, providerID: "copilot" }),
      },
    )).data;
    expect(copilotModelsAfter.some((m) => m.modelID === "e2e-copilot-authed-model")).toBe(true);

    // 4. Codex device-code cancellation, device-code completion, and API key sign-in.
    const codexCancelled = (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions`, {
      method: "POST",
      body: JSON.stringify({ providerID: "codex", method: "codex_chatgpt_device_code" }),
    }, 201)).data;
    expect(codexCancelled.state).toBe("device_code");
    expect(codexCancelled.userCode).toBe("CDX-4242");
    const cancelledPath = `${base}/sessions/${codexCancelled.sessionId}`;
    expect((await application.json<ProviderAuthSessionSnapshot>(cancelledPath)).data.state).toBe("device_code");
    await application.json(cancelledPath, { method: "DELETE" });
    const cancelled = await application.json<ApiError>(cancelledPath, {}, 404);
    expect(cancelled.data.error).toBe("provider_auth_session_not_found");

    const codexModelsBefore = (await application.json<ModelEntry[]>(
      `${hostBase}/chat-models`,
      {
        method: "POST",
        body: JSON.stringify({ directory: application.runDirectory, providerID: "codex" }),
      },
    )).data;
    expect(codexModelsBefore).toHaveLength(0);

    const codexStart = (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions`, {
      method: "POST",
      body: JSON.stringify({ providerID: "codex", method: "codex_chatgpt_device_code" }),
    }, 201)).data;
    expect(codexStart.userCode).toBe("CDX-4242");
    await Bun.write(join(authStateDir, "codex-approved.json"), "true");
    await waitForAuthStep(readSession(codexStart.sessionId), "completed", "Codex device-code sign-in");

    const codexModelsAfter = (await application.json<ModelEntry[]>(
      `${hostBase}/chat-models`,
      {
        method: "POST",
        body: JSON.stringify({ directory: application.runDirectory, providerID: "codex" }),
      },
    )).data;
    expect(codexModelsAfter.some((m) => m.modelID === "e2e-codex-authed-model")).toBe(true);

    // Codex API key sign-in completes immediately.
    const codexApiKey = (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions`, {
      method: "POST",
      body: JSON.stringify({
        providerID: "codex",
        method: "codex_api_key",
        apiKey: "sk-e2e-codex-key",
      }),
    }, 201)).data;
    expect(codexApiKey.state).toBe("completed");
    const codexStatusKey = (await application.json<ExecutionHostProviderAuthResponse>(`${base}?providers=codex`)).data;
    expect(codexStatusKey.providers[0]?.state).toBe("authenticated");
    expect(codexStatusKey.providers[0]?.account?.authMethod).toBe("apiKey");

    // 5. OpenCode 2: device OAuth, code paste and model discovery.
    const ocModelsBefore = (await application.json<ModelEntry[]>(
      `${hostBase}/chat-models`,
      {
        method: "POST",
        body: JSON.stringify({ directory: application.runDirectory, providerID: "opencode" }),
      },
    )).data;
    expect(ocModelsBefore).toHaveLength(0);

    const ocAutoStart = (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions`, {
      method: "POST",
      body: JSON.stringify({
        providerID: "opencode",
        method: "opencode_oauth",
        integrationId: "github-copilot",
        methodId: "device",
      }),
    }, 201)).data;
    expect(ocAutoStart.state).toBe("device_code");
    expect(ocAutoStart.verificationUrl).toBe("https://github.com/login/device");

    await waitForAuthStep(readSession(ocAutoStart.sessionId), "completed", "OpenCode device OAuth");

    const ocModelsAfter = (await application.json<ModelEntry[]>(
      `${hostBase}/chat-models`,
      {
        method: "POST",
        body: JSON.stringify({ directory: application.runDirectory, providerID: "opencode" }),
      },
    )).data;
    expect(ocModelsAfter.some((m) => m.modelID === "e2e-opencode-authed-model")).toBe(true);

    // OpenCode OAuth code-paste flow.
    const ocCodeStart = (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions`, {
      method: "POST",
      body: JSON.stringify({
        providerID: "opencode",
        method: "opencode_oauth",
        integrationId: "openai",
        methodId: "oauth-code",
      }),
    }, 201)).data;
    expect(ocCodeStart.state).toBe("code_input");
    const ocCodeDone = (await application.json<ProviderAuthSessionSnapshot>(
      `${base}/sessions/${ocCodeStart.sessionId}/input`,
      {
        method: "POST",
        body: JSON.stringify({ input: "auth-code-999" }),
      },
    )).data;
    expect(ocCodeDone.state).toBe("completed");
    const ocConnected = (await application.json<ExecutionHostProviderAuthResponse>(`${base}?providers=opencode`)).data;
    expect(byId(ocConnected, "opencode").integrations?.find((entry) => entry.id === "openai")?.connected).toBe(true);

    // Re-polling a recently completed session returns the retained terminal snapshot (for lost-response recovery).
    const ocCodePolledAfterComplete = (await application.json<ProviderAuthSessionSnapshot>(
      `${base}/sessions/${ocCodeStart.sessionId}`,
    )).data;
    expect(ocCodePolledAfterComplete.state).toBe("completed");

    // 5b. OpenCode 2.6.x async location hydration (plugin.updated SSE) and no-login readiness
    // when enabled models exist with zero connected integrations.
    const asyncOpenCodeDir = join(application.runDirectory, "opencode-async");
    await mkdir(asyncOpenCodeDir, { recursive: true, mode: 0o700 });
    await Bun.write(
      join(authStateDir, "opencode.json"),
      JSON.stringify({ connected: [], asyncHydration: true, freeModels: true }),
    );
    const ocAsyncAuth = (await application.json<ExecutionHostProviderAuthResponse>(
      `${base}?providers=opencode`,
    )).data;
    const ocAsyncStatus = byId(ocAsyncAuth, "opencode");
    expect(ocAsyncStatus.state).toBe("authenticated");
    expect(ocAsyncStatus.account).toBeNull();
    expect(ocAsyncStatus.signInSupported).toBe(true);
    expect(ocAsyncStatus.integrations?.find((entry) => entry.id === "openai")?.connected).toBe(false);

    const ocAsyncModels = (await application.json<ModelEntry[]>(
      `${hostBase}/chat-models`,
      {
        method: "POST",
        body: JSON.stringify({ directory: asyncOpenCodeDir, providerID: "opencode" }),
      },
    )).data;
    expect(ocAsyncModels.some((m) => m.modelID === "e2e-opencode-free-model")).toBe(true);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("a Mesh worker supports interactive provider sign-in until its enrollment is revoked", async () => {
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "clanky-provider-auth-mesh-"));
  const workerBin = join(fixtureDirectory, "worker-bin");
  const controllerHome = join(fixtureDirectory, "controller-home");
  const workerHome = join(fixtureDirectory, "worker-home");
  const workerProject = join(fixtureDirectory, "worker-project");
  const nodes: ManagedMeshNode[] = [];
  let failure: unknown;
  try {
    await Promise.all([
      installProviderAuthFixtures(workerBin),
      mkdir(controllerHome, { mode: 0o700 }),
      mkdir(workerHome, { mode: 0o700 }),
      mkdir(workerProject, { mode: 0o700 }),
    ]);
    const command = await compiledClankyCommand();

    // Controller has NO fake providers on PATH; only the Mesh worker does.
    const startups = [
      startMeshNode({
        role: "controller",
        command,
        environment: {
          HOME: controllerHome,
          BASH_ENV: undefined,
          ENV: undefined,
        },
      }).then((node) => {
        nodes.push(node);
        return node;
      }),
      startMeshNode({
        role: "worker",
        command,
        outboundOnly: true,
        instanceName: "auth-mesh-worker",
        environment: {
          HOME: workerHome,
          PATH: `${workerBin}${delimiter}${process.env["PATH"] ?? ""}`,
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
    await enrollMeshWorker(controller, worker);

    const hosts = await pollUntil(
      async (signal) => await meshJsonRequest<ExecutionHost[]>(controller, "/api/execution-hosts", { signal }),
      (response) => response.status === 200
        && response.body.some((entry) => entry.ref.kind === "mesh"),
      {
        description: "enrolled mesh worker host",
        timeoutMs: MESH_OPERATION_TIMEOUT_MS,
        formatLastObserved: ({ status, body }) => status === 200
          ? JSON.stringify(body.map(({ ref, capabilities }) => [ref.kind, capabilities.providerAuth]))
          : `HTTP ${status}`,
      },
    );
    const meshHost = hosts.body.find((entry) => entry.ref.kind === "mesh")!;
    expect(meshHost.capabilities.providerAuth).toBe(1);
    const nodeId = meshHost.ref.nodeId!;
    const base = `/api/execution-hosts/mesh/${encodeURIComponent(nodeId)}/provider-auth`;

    // Probe provider status on the Mesh worker over Mesh RPC.
    const status = await pollUntil(
      async (signal) => await meshJsonRequest<ExecutionHostProviderAuthResponse>(controller, `${base}?providers=copilot`, { signal }),
      (response) => response.status === 200 && response.body.supported,
      {
        description: "mesh provider-auth status response",
        timeoutMs: MESH_OPERATION_TIMEOUT_MS,
        formatLastObserved: ({ status, body }) => `HTTP ${status}, supported: ${body.supported}`,
      },
    );
    const copilotBefore = status.body.providers.find((entry) => entry.providerID === "copilot")!;
    expect(copilotBefore.state).toBe("unauthenticated");
    expect(copilotBefore.signInSupported).toBe(true);

    // Model discovery fails while Copilot is unauthenticated on the worker.
    const modelsBefore = await meshJsonRequest<ApiError>(
      controller,
      `/api/execution-hosts/mesh/${encodeURIComponent(nodeId)}/chat-models`,
      {
        method: "POST",
        body: { directory: workerProject, providerID: "copilot" },
      },
    );
    expect(modelsBefore.status).toBe(401);
    expect(modelsBefore.body.error).toBe("harness_authentication_required");

    // Run full interactive Copilot device-code + consent flow across Mesh RPC.
    const started = await meshJsonRequest<ProviderAuthSessionSnapshot>(controller, `${base}/sessions`, {
      method: "POST",
      body: {
        providerID: "copilot",
        method: "copilot_github_device_code",
      },
    });
    expect(started.status).toBe(201);
    expect(started.body.state).toBe("device_code");
    expect(started.body.userCode).toBe("GH-9001");

    const readCopilot = readMeshSession(controller, base, started.body.sessionId);
    await waitForAuthStep(readCopilot, "consent_required", "Mesh Copilot consent");

    const submitted = await meshJsonRequest<ProviderAuthSessionSnapshot>(
      controller,
      `${base}/sessions/${started.body.sessionId}/input`,
      {
        method: "POST",
        body: { consent: "allow" },
      },
    );
    expect(submitted.status).toBe(200);
    const completed = submitted.body.state === "completed"
      ? submitted.body
      : await waitForAuthStep(readCopilot, "completed", "Mesh Copilot sign-in");
    expect(completed.account?.login).toBe("octo-e2e");

    // The worker now reports an authenticated account and can discover models.
    const statusAfter = await meshJsonRequest<ExecutionHostProviderAuthResponse>(
      controller,
      `${base}?providers=copilot`,
    );
    expect(statusAfter.status).toBe(200);
    expect(statusAfter.body.providers[0]?.state).toBe("authenticated");

    const modelsAfter = await meshJsonRequest<ModelEntry[]>(
      controller,
      `/api/execution-hosts/mesh/${encodeURIComponent(nodeId)}/chat-models`,
      {
        method: "POST",
        body: { directory: workerProject, providerID: "copilot" },
      },
    );
    expect(modelsAfter.status).toBe(200);
    expect(modelsAfter.body.some((m) => m.modelID === "e2e-copilot-authed-model")).toBe(true);

    // Start a long-lived pending Codex session on the worker, then revoke the worker enrollment.
    const pendingCodex = await meshJsonRequest<ProviderAuthSessionSnapshot>(controller, `${base}/sessions`, {
      method: "POST",
      body: {
        providerID: "codex",
        method: "codex_chatgpt_device_code",
      },
    });
    expect(pendingCodex.status).toBe(201);
    expect(pendingCodex.body.state).toBe("device_code");

    const revoke = await meshJsonRequest<unknown>(
      controller,
      "/api/mesh/workers/revoke",
      {
        method: "POST",
        body: { workerNodeId: nodeId },
      },
    );
    expect(revoke.status).toBe(200);

    // Polling the session after revocation must fail cleanly (not hang).
    const afterRevoke = await meshJsonRequest<ApiError>(
      controller,
      `${base}/sessions/${pendingCodex.body.sessionId}`,
    );
    expect(afterRevoke.status).toBe(404);
    expect(afterRevoke.body.error).toBe("execution_host_unavailable");
  } catch (error) {
    failure = error;
    for (const node of nodes) console.error(meshNodeDiagnostics(node));
  } finally {
    await runMeshCleanup([
      ...nodes.reverse().map((node) => () => stopMeshNode(node)),
      () => rm(fixtureDirectory, { recursive: true, force: true }),
    ], failure);
  }
});

test.concurrent("private workspace-scoped Mesh worker supports provider auth status and interactive Codex sign-in", async () => {
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "clanky-provider-auth-private-mesh-"));
  const workerBin = join(fixtureDirectory, "worker-bin");
  const controllerHome = join(fixtureDirectory, "controller-home");
  const workerHome = join(fixtureDirectory, "worker-home");
  const nodes: ManagedMeshNode[] = [];
  let failure: unknown;
  try {
    await Promise.all([
      installProviderAuthFixtures(workerBin),
      mkdir(controllerHome, { mode: 0o700 }),
      mkdir(workerHome, { mode: 0o700 }),
    ]);
    const command = await compiledClankyCommand();

    const controller = await startMeshNode({
      role: "controller",
      command,
      environment: {
        HOME: controllerHome,
        BASH_ENV: undefined,
        ENV: undefined,
      },
    });
    nodes.push(controller);

    const reservation = await meshJsonRequest<{ enrollment: { id: string }; token: string }>(
      controller,
      "/api/workspace-worker-enrollments",
      {
        method: "POST",
        body: { name: "Private Vertex Worker", ttlSeconds: 900, route: "direct" },
      },
    );
    expect(reservation.status).toBe(201);
    const controllerStatus = await meshJsonRequest<{ node: { fingerprint: string } }>(
      controller,
      "/api/mesh/status",
    );
    expect(controllerStatus.status).toBe(200);

    const worker = await startMeshNode({
      role: "worker",
      command,
      instanceName: "private-auth-worker",
      environment: {
        HOME: workerHome,
        PATH: `${workerBin}${delimiter}${process.env["PATH"] ?? ""}`,
        BASH_ENV: undefined,
        ENV: undefined,
      },
    });
    nodes.push(worker);

    await requireCommand(
      [
        ...command,
        "worker",
        "join",
        controller.meshEndpoint!,
        "--token",
        reservation.body.token,
        "--fingerprint",
        controllerStatus.body.node.fingerprint,
      ],
      {
        cwd: fixtureDirectory,
        env: currentEnvironment(worker.environment),
        timeoutMs: MESH_OPERATION_TIMEOUT_MS,
      },
    );

    const workspace = await meshJsonRequest<{
      id: string;
      executionHostBinding: {
        host: { kind: "mesh"; scope: "workspace"; workspaceId: string; nodeId: string };
      };
    }>(controller, "/api/workspaces", {
      method: "POST",
      body: {
        name: "Private Codex Workspace",
        directory: worker.dataDir,
        workspaceWorkerEnrollmentId: reservation.body.enrollment.id,
        workspaceType: "directory",
        serverSettings: { agent: { adapter: "codex", provider: "codex" } },
      },
    });
    expect(workspace.status).toBe(201);

    const privateHost = workspace.body.executionHostBinding.host;
    expect(privateHost.scope).toBe("workspace");
    expect(privateHost.workspaceId).toBe(workspace.body.id);

    // Private workspace workers are intentionally excluded from global /api/execution-hosts.
    const globalHosts = await meshJsonRequest<ExecutionHost[]>(controller, "/api/execution-hosts");
    expect(globalHosts.status).toBe(200);
    expect(globalHosts.body.some((entry) => entry.ref.nodeId === privateHost.nodeId)).toBe(false);

    const scopedSourceId = `mesh-scoped:${encodeURIComponent(JSON.stringify({
      scope: "workspace",
      workspaceId: privateHost.workspaceId,
      nodeId: privateHost.nodeId,
    }))}`;
    const base = `/api/execution-hosts/mesh/${encodeURIComponent(scopedSourceId)}/provider-auth`;

    // Status works on the private workspace worker and reports Codex sign-in is supported.
    const statusBefore = await meshJsonRequest<ExecutionHostProviderAuthResponse>(
      controller,
      `${base}?providers=codex`,
    );
    expect(statusBefore.status).toBe(200);
    expect(statusBefore.body.supported).toBe(true);
    expect(statusBefore.body.providers).toHaveLength(1);
    expect(statusBefore.body.providers[0]?.state).toBe("unauthenticated");
    expect(statusBefore.body.providers[0]?.signInSupported).toBe(true);

    // Interactive Codex ChatGPT device-code sign-in completes on the private workspace worker.
    const started = await meshJsonRequest<ProviderAuthSessionSnapshot>(
      controller,
      `${base}/sessions`,
      {
        method: "POST",
        body: {
          providerID: "codex",
          method: "codex_chatgpt_device_code",
        },
      },
    );
    expect(started.status).toBe(201);
    expect(started.body.state).toBe("device_code");
    expect(started.body.userCode).toBe("CDX-4242");

    await Bun.write(join(workerHome, ".e2e-provider-auth", "codex-approved.json"), "true");
    const completed = await waitForAuthStep(
      readMeshSession(controller, base, started.body.sessionId), "completed", "private workspace worker Codex sign-in",
    );
    expect(completed.account?.email).toBe("codex-e2e@example.com");

    const statusAfter = await meshJsonRequest<ExecutionHostProviderAuthResponse>(
      controller,
      `${base}?providers=codex`,
    );
    expect(statusAfter.status).toBe(200);
    expect(statusAfter.body.providers[0]?.state).toBe("authenticated");

    // Mismatched workspaceId on the same private worker node must be rejected.
    const mismatchedSourceId = `mesh-scoped:${encodeURIComponent(JSON.stringify({
      scope: "workspace",
      workspaceId: "00000000-0000-4000-8000-000000000000",
      nodeId: privateHost.nodeId,
    }))}`;
    const mismatched = await meshJsonRequest<ApiError>(
      controller,
      `/api/execution-hosts/mesh/${encodeURIComponent(mismatchedSourceId)}/provider-auth`,
    );
    expect(mismatched.status).toBe(404);
    expect(mismatched.body.error).toBe("execution_host_unavailable");

    // Treating the private worker as a global host or calling global-only routes must be rejected.
    const unscopedAuth = await meshJsonRequest<ApiError>(
      controller,
      `/api/execution-hosts/mesh/${encodeURIComponent(privateHost.nodeId)}/provider-auth`,
    );
    expect(unscopedAuth.status).toBe(404);
    expect(unscopedAuth.body.error).toBe("execution_host_unavailable");

    const globalOnlyExec = await meshJsonRequest<ApiError>(
      controller,
      `/api/execution-hosts/mesh/${encodeURIComponent(scopedSourceId)}/exec`,
      {
        method: "POST",
        body: { command: "echo", args: ["nope"] },
      },
    );
    expect(globalOnlyExec.status).toBe(404);
    expect(globalOnlyExec.body.error).toBe("execution_host_unavailable");
  } catch (error) {
    failure = error;
    for (const node of nodes) console.error(meshNodeDiagnostics(node));
  } finally {
    await runMeshCleanup([
      ...nodes.reverse().map((node) => () => stopMeshNode(node)),
      () => rm(fixtureDirectory, { recursive: true, force: true }),
    ], failure);
  }
});
