import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { E2EApplication } from "./support/application";
import {
  compiledClankyCommand,
  enrollMeshWorker,
  meshJsonRequest,
  meshNodeDiagnostics,
  startMeshNode,
  stopMeshNode,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { pollUntil } from "./support/polling";
import { currentEnvironment, requireCommand } from "./support/process";
import { MESH_OPERATION_TIMEOUT_MS } from "./support/timeouts";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const FIXTURE_PATH = resolve(ROOT_DIR, "tests", "e2e", "providers", "provider-auth-fixtures.ts");

interface ProviderAuthStatus {
  providerID: "opencode" | "copilot" | "codex" | "claude";
  state: "authenticated" | "unauthenticated" | "unavailable" | "unknown";
  installed: boolean;
  signInSupported: boolean;
  methods: string[];
  manualCommand?: string | null;
  account?: {
    login?: string | null;
    email?: string | null;
    host?: string | null;
    plan?: string | null;
    authMethod?: string | null;
  } | null;
  integrations?: Array<{
    id: string;
    name: string;
    connected: boolean;
    methods: Array<{ id: string; label: string; type: "oauth" | "api" }>;
  }>;
  error?: string | null;
}

interface ExecutionHostProviderAuthResponse {
  supported: boolean;
  providers: ProviderAuthStatus[];
}

interface ProviderAuthSessionSnapshot {
  sessionId: string;
  providerID: string;
  method: string;
  state: string;
  verificationUrl?: string | null;
  userCode?: string | null;
  instructions?: string | null;
  prompt?: string | null;
  account?: {
    login?: string | null;
    email?: string | null;
    host?: string | null;
    authMethod?: string | null;
  } | null;
  error?: string | null;
}

interface ExecutionHost {
  ref: { kind: string; nodeId?: string };
  capabilities: { providerAuth?: number };
}

type ModelEntry = { modelID: string; providerID: string };

async function installProviderAuthFixtures(binDirectory: string): Promise<void> {
  await mkdir(binDirectory, { recursive: true, mode: 0o700 });
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const executable = process.execPath;
  for (const name of ["copilot", "codex", "opencode2", "claude"] as const) {
    const wrapperPath = join(binDirectory, name);
    await Bun.write(
      wrapperPath,
      `#!/bin/sh\nexec ${quote(executable)} ${quote(FIXTURE_PATH)} ${name} "$@"\n`,
    );
    await chmod(wrapperPath, 0o700);
  }
}

test.concurrent("local execution host detects provider auth, runs interactive sign-in flows, and invalidates model cache", async () => {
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
    expect(initial.providers).toHaveLength(4);

    const byId = (response: ExecutionHostProviderAuthResponse, id: ProviderAuthStatus["providerID"]) =>
      response.providers.find((entry) => entry.providerID === id)!;

    // 2. Claude is detection-only (never wraps `claude auth login`).
    const claudeInitial = byId(initial, "claude");
    expect(claudeInitial.state).toBe("unauthenticated");
    expect(claudeInitial.signInSupported).toBe(false);
    expect(claudeInitial.manualCommand).toBe("claude auth login");

    const claudeStart = await application.request(`${base}/sessions`, {
      method: "POST",
      body: JSON.stringify({ providerID: "claude", method: "codex_chatgpt_device_code" }),
    });
    expect(claudeStart.status).toBe(400);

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
    const copilotModelsBefore = await application.request(`${hostBase}/chat-models`, {
      method: "POST",
      body: JSON.stringify({ directory: application.runDirectory, providerID: "copilot" }),
    });
    expect(copilotModelsBefore.status).toBeGreaterThanOrEqual(400);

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

    const copilotConsent = await pollUntil(
      async () => (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions/${copilotStart.sessionId}`)).data,
      (snapshot) => snapshot.state === "consent_required",
      {
        description: "Copilot consent_required step",
        timeoutMs: 10_000,
        formatLastObserved: JSON.stringify,
      },
    );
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
      : await pollUntil(
          async () => (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions/${copilotStart.sessionId}`)).data,
          (snapshot) => snapshot.state === "completed",
          {
            description: "Copilot sign-in completion",
            timeoutMs: 10_000,
            formatLastObserved: JSON.stringify,
          },
        );
    expect(copilotDone.state).toBe("completed");
    expect(copilotDone.account?.login).toBe("octo-e2e");

    const copilotStatusAfter = (await application.json<ExecutionHostProviderAuthResponse>(`${base}?providers=copilot`)).data;
    expect(copilotStatusAfter.providers[0]?.state).toBe("authenticated");
    expect(copilotStatusAfter.providers[0]?.account?.login).toBe("octo-e2e");

    // Model cache must be invalidated immediately upon sign-in completion.
    const copilotModelsAfter = (await application.json<ModelEntry[]>(
      `${hostBase}/chat-models`,
      {
        method: "POST",
        body: JSON.stringify({ directory: application.runDirectory, providerID: "copilot" }),
      },
    )).data;
    expect(copilotModelsAfter.some((m) => m.modelID === "e2e-copilot-authed-model")).toBe(true);

    // 4. Codex device-code cancellation, device-code completion, and API key sign-in.
    await Bun.write(join(authStateDir, "codex-delay.json"), "60000");
    const codexCancelled = (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions`, {
      method: "POST",
      body: JSON.stringify({ providerID: "codex", method: "codex_chatgpt_device_code" }),
    }, 201)).data;
    expect(codexCancelled.state).toBe("device_code");
    expect(codexCancelled.userCode).toBe("CDX-4242");
    const cancelResponse = await application.request(`${base}/sessions/${codexCancelled.sessionId}`, {
      method: "DELETE",
    });
    expect(cancelResponse.status).toBe(200);

    // Now complete a fast Codex device-code sign-in and verify model cache invalidation.
    await Bun.write(join(authStateDir, "codex-delay.json"), "100");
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
    const codexDone = await pollUntil(
      async () => (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions/${codexStart.sessionId}`)).data,
      (snapshot) => snapshot.state === "completed",
      {
        description: "Codex device-code completion",
        timeoutMs: 10_000,
        formatLastObserved: JSON.stringify,
      },
    );
    expect(codexDone.state).toBe("completed");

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

    // 5. OpenCode 2: OAuth auto flow, OAuth code-paste flow, API key flow, and model cache invalidation.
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

    const ocAutoDone = await pollUntil(
      async () => (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions/${ocAutoStart.sessionId}`)).data,
      (snapshot) => snapshot.state === "completed",
      {
        description: "OpenCode OAuth auto completion",
        timeoutMs: 10_000,
        formatLastObserved: JSON.stringify,
      },
    );
    expect(ocAutoDone.state).toBe("completed");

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

    // Re-polling a recently completed session returns the retained terminal snapshot (for lost-response recovery).
    const ocCodePolledAfterComplete = (await application.json<ProviderAuthSessionSnapshot>(
      `${base}/sessions/${ocCodeStart.sessionId}`,
    )).data;
    expect(ocCodePolledAfterComplete.state).toBe("completed");

    // OpenCode API key flow.
    const ocKeyDone = (await application.json<ProviderAuthSessionSnapshot>(`${base}/sessions`, {
      method: "POST",
      body: JSON.stringify({
        providerID: "opencode",
        method: "opencode_api_key",
        integrationId: "openai",
        apiKey: "sk-e2e-opencode-key",
      }),
    }, 201)).data;
    expect(ocKeyDone.state).toBe("completed");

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
    expect((ocAsyncStatus.integrations ?? []).length).toBeGreaterThan(0);

    const ocAsyncModels = (await application.json<ModelEntry[]>(
      `${hostBase}/chat-models`,
      {
        method: "POST",
        body: JSON.stringify({ directory: asyncOpenCodeDir, providerID: "opencode" }),
      },
    )).data;
    expect(ocAsyncModels.some((m) => m.modelID === "e2e-opencode-free-model")).toBe(true);

    // 6. Unknown session ID returns 404.
    const unknownSession = await application.request(`${base}/sessions/does-not-exist`);
    expect(unknownSession.status).toBe(404);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("mesh worker advertises providerAuth capability, completes sign-in over Mesh RPC, and cleans up on revocation", async () => {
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
      async () => await meshJsonRequest<ExecutionHost[]>(controller, "/api/execution-hosts"),
      (response) => response.status === 200
        && response.body.some((entry) => entry.ref.kind === "mesh"),
      {
        description: "enrolled mesh worker host",
        timeoutMs: 10_000,
        formatLastObserved: JSON.stringify,
      },
    );
    const meshHost = hosts.body.find((entry) => entry.ref.kind === "mesh")!;
    expect(meshHost.capabilities.providerAuth).toBe(1);
    const nodeId = meshHost.ref.nodeId!;
    const base = `/api/execution-hosts/mesh/${encodeURIComponent(nodeId)}/provider-auth`;

    // Probe provider status on the Mesh worker over Mesh RPC.
    const status = await pollUntil(
      async () => await meshJsonRequest<ExecutionHostProviderAuthResponse>(controller, base),
      (response) => response.status === 200 && response.body.supported,
      {
        description: "mesh provider-auth status response",
        timeoutMs: 10_000,
        formatLastObserved: JSON.stringify,
      },
    );
    const copilotBefore = status.body.providers.find((entry) => entry.providerID === "copilot")!;
    const claudeBefore = status.body.providers.find((entry) => entry.providerID === "claude")!;
    expect(copilotBefore.state).toBe("unauthenticated");
    expect(copilotBefore.signInSupported).toBe(true);
    expect(claudeBefore.state).toBe("unauthenticated");
    expect(claudeBefore.signInSupported).toBe(false);
    expect(claudeBefore.manualCommand).toBe("claude auth login");

    // Model discovery fails while Copilot is unauthenticated on the worker.
    const modelsBefore = await meshJsonRequest<unknown>(
      controller,
      `/api/execution-hosts/mesh/${encodeURIComponent(nodeId)}/chat-models`,
      {
        method: "POST",
        body: { directory: workerProject, providerID: "copilot" },
      },
    );
    expect(modelsBefore.status).toBeGreaterThanOrEqual(400);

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

    const consentStep = await pollUntil(
      async () => await meshJsonRequest<ProviderAuthSessionSnapshot>(
        controller,
        `${base}/sessions/${started.body.sessionId}`,
      ),
      (response) => response.status === 200 && response.body.state === "consent_required",
      {
        description: "mesh Copilot consent_required step",
        timeoutMs: 10_000,
        formatLastObserved: JSON.stringify,
      },
    );
    expect(consentStep.body.state).toBe("consent_required");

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
      ? submitted
      : await pollUntil(
          async () => await meshJsonRequest<ProviderAuthSessionSnapshot>(
            controller,
            `${base}/sessions/${started.body.sessionId}`,
          ),
          (response) => response.status === 200 && response.body.state === "completed",
          {
            description: "mesh Copilot sign-in completion",
            timeoutMs: 10_000,
            formatLastObserved: JSON.stringify,
          },
        );
    expect(completed.body.account?.login).toBe("octo-e2e");

    // Verify worker status and invalidated model cache reflect authentication immediately.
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
    const workerAuthStateDir = join(workerHome, ".e2e-provider-auth");
    await mkdir(workerAuthStateDir, { recursive: true, mode: 0o700 });
    await Bun.write(join(workerAuthStateDir, "codex-delay.json"), "60000");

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
    const afterRevoke = await meshJsonRequest<unknown>(
      controller,
      `${base}/sessions/${pendingCodex.body.sessionId}`,
    );
    expect(afterRevoke.status).toBeGreaterThanOrEqual(400);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (failure) {
      for (const node of nodes) {
        console.error(await meshNodeDiagnostics(node));
      }
    }
    await Promise.allSettled(nodes.map((node) => stopMeshNode(node)));
    await rm(fixtureDirectory, { recursive: true, force: true });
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
    expect(workspace.status, JSON.stringify(workspace.body)).toBe(201);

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
    expect(statusBefore.status, JSON.stringify(statusBefore.body)).toBe(200);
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
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body.state).toBe("device_code");
    expect(started.body.userCode).toBe("CDX-4242");

    const completed = await pollUntil(
      async () => await meshJsonRequest<ProviderAuthSessionSnapshot>(
        controller,
        `${base}/sessions/${started.body.sessionId}`,
      ),
      (response) => response.status === 200 && response.body.state === "completed",
      {
        description: "private workspace worker Codex device-code completion",
        timeoutMs: 10_000,
        formatLastObserved: JSON.stringify,
      },
    );
    expect(completed.body.account?.email).toBe("codex-e2e@example.com");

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
    const mismatched = await meshJsonRequest<unknown>(
      controller,
      `/api/execution-hosts/mesh/${encodeURIComponent(mismatchedSourceId)}/provider-auth`,
    );
    expect(mismatched.status).toBeGreaterThanOrEqual(400);

    // Treating the private worker as a global host or calling global-only routes must be rejected.
    const unscopedAuth = await meshJsonRequest<unknown>(
      controller,
      `/api/execution-hosts/mesh/${encodeURIComponent(privateHost.nodeId)}/provider-auth`,
    );
    expect(unscopedAuth.status).toBeGreaterThanOrEqual(400);

    const globalOnlyExec = await meshJsonRequest<unknown>(
      controller,
      `/api/execution-hosts/mesh/${encodeURIComponent(scopedSourceId)}/exec`,
      {
        method: "POST",
        body: { command: "echo nope" },
      },
    );
    expect(globalOnlyExec.status).toBeGreaterThanOrEqual(400);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (failure) {
      for (const node of nodes) {
        console.error(await meshNodeDiagnostics(node));
      }
    }
    await Promise.allSettled(nodes.map((node) => stopMeshNode(node)));
    await rm(fixtureDirectory, { recursive: true, force: true });
  }
});
