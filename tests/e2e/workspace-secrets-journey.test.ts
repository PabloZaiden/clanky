import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import {
  compiledClankyCommand,
  meshJsonRequest,
  meshNodeDiagnostics,
  runMeshCleanup,
  startMeshNode,
  stopMeshNode,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { pollUntil } from "./support/polling";
import { LIFECYCLE_TIMEOUT_MS, MESH_OPERATION_TIMEOUT_MS } from "./support/timeouts";
import {
  installExternalNativeClaudeProvider,
  installExternalNativeCopilotProvider,
} from "./support/provider";
import { currentEnvironment, requireCommand } from "./support/process";

interface WorkspaceSecretMetadata {
  id: string;
  workspaceId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

interface WorkspaceSecretValue {
  name: string;
  value: string;
}

interface Chat {
  config: { id: string };
  state: {
    status: string;
    error?: string;
    harness?: {
      questions?: Array<{
        requestId: string;
        status?: string;
        secretIdentifier?: string;
      }>;
    };
  };
}

interface Snapshot {
  state: Chat["state"];
  transcript: { messages: Array<{ id: string; role: string; content: string }> };
}

interface ExecutionHost {
  ref: { kind: string; nodeId?: string };
  id?: string;
}

interface SecretFileReport {
  path: string;
  expiresAt: number;
  mode: number;
  sha256: string;
  bytes: number;
}

function sha256(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function lastAssistantMessage(snapshot: Snapshot) {
  const message = snapshot.transcript.messages.findLast((entry) => entry.role === "assistant");
  if (!message?.id) {
    throw new Error(`Expected assistant message, observed: ${JSON.stringify(snapshot.transcript.messages)}`);
  }
  return message;
}

function parseSecretFileReport(snapshot: Snapshot): SecretFileReport {
  const prefix = "Secret file used: ";
  const { content } = lastAssistantMessage(snapshot);
  if (!content.startsWith(prefix)) {
    throw new Error(`Expected "${prefix}...", observed: ${content}`);
  }
  return JSON.parse(content.slice(prefix.length)) as SecretFileReport;
}

function parseListedSecrets(snapshot: Snapshot): { secrets: string[] } {
  const prefix = "Secrets listed: ";
  const { content } = lastAssistantMessage(snapshot);
  if (!content.startsWith(prefix)) {
    throw new Error(`Expected "${prefix}...", observed: ${content}`);
  }
  return JSON.parse(content.slice(prefix.length)) as { secrets: string[] };
}

async function waitForIdleSnapshot(
  application: E2EApplication,
  chatId: string,
  description: string,
): Promise<Snapshot> {
  const chatPath = `/api/chats/${encodeURIComponent(chatId)}`;
  const chat = await pollUntil(
    async (signal) => (await application.json<Chat>(chatPath, { signal })).data,
    (value) => ["idle", "failed", "stopped"].includes(value.state.status),
    {
      description,
      timeoutMs: LIFECYCLE_TIMEOUT_MS,
      formatLastObserved: (value) => JSON.stringify(value.state),
    },
  );
  expect(chat.state.status, JSON.stringify(chat.state)).toBe("idle");
  return (await application.json<Snapshot>(`${chatPath}/snapshot?full=1`)).data;
}

async function runAutomationPrompt(
  application: E2EApplication,
  workspaceId: string,
  model: { providerID: string; modelID: string; variant: string },
  name: string,
  prompt: string,
): Promise<Snapshot> {
  const automation = (await application.json<{ config: { id: string } }>("/api/automations", {
    method: "POST",
    body: JSON.stringify({
      name,
      workspaceId,
      prompt,
      model,
      useWorktree: false,
      enabled: false,
      schedule: { startAtLocal: "2025-01-01T00:00", timezone: "UTC", interval: { value: 1, unit: "days" } },
    }),
  }, 201)).data;
  const run = (await application.json<{ id: string }>(
    `/api/automations/${encodeURIComponent(automation.config.id)}/run`,
    { method: "POST" },
    202,
  )).data;
  const completed = await pollUntil(
    async (signal) => (await application.json<{ status: string; chatId?: string; error?: string }>(
      `/api/automation-runs/${encodeURIComponent(run.id)}`,
      { signal },
    )).data,
    (value) => ["completed", "failed"].includes(value.status),
    {
      description: `automation "${name}" completion`,
      timeoutMs: LIFECYCLE_TIMEOUT_MS,
      formatLastObserved: (value) => JSON.stringify(value),
    },
  );
  expect(completed.status, JSON.stringify(completed)).toBe("completed");
  expect(completed.chatId).toBeTruthy();
  return await waitForIdleSnapshot(application, completed.chatId!, `automation "${name}" snapshot`);
}

test("workspace secrets API, interactive auto-resolution, multiline PEM, rotation, deletion, Clanky Control, and unattended automations", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalNativeClaudeProvider(application.providerBinDirectory);
    await application.start();

    const host = (await application.json<ExecutionHost[]>("/api/execution-hosts"))
      .data.find((entry) => entry.ref.kind === "local");
    if (!host) throw new Error("Local execution host unavailable");

    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Secrets Workspace",
        directory: application.runDirectory,
        executionHost: host.ref,
        workspaceType: "directory",
        allowClankyContext: true,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;

    const secretsPath = `/api/workspaces/${encodeURIComponent(workspace.id)}/secrets`;
    const deployToken = "clanky-deploy-token-9911";
    const pemV1 = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCtestLineOne",
      "secondLineOfPrivateKeyMaterial1234567890",
      "-----END PRIVATE KEY-----",
      "",
    ].join("\n");
    const pemV2 = [
      "-----BEGIN PRIVATE KEY-----",
      "ROTATED-KEY-LINE-ONE",
      "ROTATED-KEY-LINE-TWO",
      "-----END PRIVATE KEY-----",
    ].join("\n");

    // 1. Split REST API: create returns metadata only; duplicate name returns 409.
    const createdDeploy = (await application.json<WorkspaceSecretMetadata>(secretsPath, {
      method: "POST",
      body: JSON.stringify({ name: "deploy-token", value: deployToken }),
    }, 201)).data;
    expect(createdDeploy.name).toBe("deploy-token");
    expect(JSON.stringify(createdDeploy)).not.toContain(deployToken);

    const createdPem = (await application.json<WorkspaceSecretMetadata>(secretsPath, {
      method: "POST",
      body: JSON.stringify({ name: "pem-cert", value: pemV1 }),
    }, 201)).data;
    expect(createdPem.name).toBe("pem-cert");
    expect(JSON.stringify(createdPem)).not.toContain("PRIVATE KEY");

    const duplicateResp = await application.request(secretsPath, {
      method: "POST",
      body: JSON.stringify({ name: "deploy-token", value: "other" }),
    });
    expect(duplicateResp.status).toBe(409);
    await duplicateResp.body?.cancel().catch(() => {});

    // List returns metadata only, never values.
    const listed = (await application.json<{ secrets: WorkspaceSecretMetadata[] }>(secretsPath)).data;
    expect(listed.secrets.map((entry) => entry.name)).toEqual(["deploy-token", "pem-cert"]);
    expect(JSON.stringify(listed)).not.toContain(deployToken);
    expect(JSON.stringify(listed)).not.toContain("PRIVATE KEY");

    // Dedicated value endpoint returns exact multiline value with Cache-Control: no-store.
    const revealResp = await application.request(`${secretsPath}/${encodeURIComponent(createdPem.id)}/value`);
    expect(revealResp.status).toBe(200);
    expect(revealResp.headers.get("cache-control")).toContain("no-store");
    const revealedPem = await revealResp.json() as WorkspaceSecretValue;
    expect(revealedPem).toEqual({ name: "pem-cert", value: pemV1 });

    // Concurrent name-only and value-only PATCH requests preserve both updates.
    const createdConcurrent = (await application.json<WorkspaceSecretMetadata>(secretsPath, {
      method: "POST",
      body: JSON.stringify({ name: "concurrent-old", value: "value-v1" }),
    }, 201)).data;
    const concurrentPath = `${secretsPath}/${encodeURIComponent(createdConcurrent.id)}`;
    await Promise.all([
      application.json<WorkspaceSecretMetadata>(concurrentPath, {
        method: "PATCH",
        body: JSON.stringify({ name: "concurrent-new" }),
      }),
      application.json<WorkspaceSecretMetadata>(concurrentPath, {
        method: "PATCH",
        body: JSON.stringify({ value: "value-v2" }),
      }),
    ]);
    const afterConcurrent = (await application.json<WorkspaceSecretValue>(`${concurrentPath}/value`)).data;
    expect(afterConcurrent).toEqual({ name: "concurrent-new", value: "value-v2" });
    await application.json<{ deleted: true }>(concurrentPath, { method: "DELETE" });

    // Select a connected Copilot model.
    const models = (await application.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${encodeURIComponent(workspace.id)}`,
    )).data;
    const connected = models.find((entry) => entry.connected && entry.providerID === "copilot");
    if (!connected) throw new Error("Connected Copilot model unavailable");
    const model = { providerID: connected.providerID, modelID: connected.modelID, variant: "" };

    // 2. Interactive chat: clanky_list_secrets & clanky_request_secret auto-resolution.
    const chat = (await application.json<Chat>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Secrets Chat",
        workspaceId: workspace.id,
        useWorktree: false,
        model,
      }),
    }, 201)).data;
    const chatPath = `/api/chats/${encodeURIComponent(chat.config.id)}`;

    await application.json(`${chatPath}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "List secrets request" }),
    });
    const listSnapshot = await waitForIdleSnapshot(application, chat.config.id, "interactive list secrets");
    expect(parseListedSecrets(listSnapshot)).toEqual({ secrets: ["deploy-token", "pem-cert"] });
    expect(JSON.stringify(listSnapshot)).not.toContain(deployToken);
    expect(JSON.stringify(listSnapshot)).not.toContain("PRIVATE KEY");

    // Auto-resolve multiline PEM secret without any user question.
    const pemReq = `Secret request: ${JSON.stringify({
      identifier: "pem-cert",
      label: "Signing key",
      reason: "Sign release artifact.",
    })}`;
    await application.json(`${chatPath}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: pemReq }),
    });
    const pemSnapshot1 = await waitForIdleSnapshot(application, chat.config.id, "auto-resolve multiline secret");
    const report1 = parseSecretFileReport(pemSnapshot1);
    expect(report1.mode).toBe(0o600);
    expect(report1.sha256).toBe(sha256(pemV1));
    expect(report1.bytes).toBe(Buffer.byteLength(pemV1, "utf8"));
    expect(JSON.stringify(pemSnapshot1)).not.toContain("PRIVATE KEY");

    // Re-requesting reuses the same file and expiry without extending it.
    await application.json(`${chatPath}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: pemReq }),
    });
    const pemSnapshot2 = await waitForIdleSnapshot(application, chat.config.id, "reuse cached workspace secret");
    expect(lastAssistantMessage(pemSnapshot2).id).not.toBe(lastAssistantMessage(pemSnapshot1).id);
    const report2 = parseSecretFileReport(pemSnapshot2);
    expect(report2.path).toBe(report1.path);
    expect(report2.expiresAt).toBe(report1.expiresAt);

    // 3. Rotate secret via PATCH (returns metadata only) -> next tool call writes a fresh file.
    const rotatedMeta = (await application.json<WorkspaceSecretMetadata>(
      `${secretsPath}/${encodeURIComponent(createdPem.id)}`,
      { method: "PATCH", body: JSON.stringify({ value: pemV2 }) },
    )).data;
    expect(rotatedMeta.name).toBe("pem-cert");
    expect(JSON.stringify(rotatedMeta)).not.toContain("ROTATED-KEY");

    await application.json(`${chatPath}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: pemReq }),
    });
    const rotatedSnapshot = await waitForIdleSnapshot(application, chat.config.id, "resolve rotated secret");
    const rotatedReport = parseSecretFileReport(rotatedSnapshot);
    expect(rotatedReport.mode).toBe(0o600);
    expect(rotatedReport.sha256).toBe(sha256(pemV2));
    expect(rotatedReport.path).not.toBe(report1.path);

    // 4. Clanky Control agent can list metadata and read secret values via the separate operation.
    const controlCalls = [
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "GET /api/workspaces/:id/secrets",
          parameters: [{ name: "id", value: workspace.id }],
          query: [],
          bodyJson: null,
          confirmationDescription: null,
        },
      },
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "GET /api/workspaces/:id/secrets/:secretId/value",
          parameters: [
            { name: "id", value: workspace.id },
            { name: "secretId", value: createdDeploy.id },
          ],
          query: [],
          bodyJson: null,
          confirmationDescription: null,
        },
      },
    ];
    await application.json(`${chatPath}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: `Control request: ${JSON.stringify(controlCalls)}` }),
    });
    const controlSnapshot = await waitForIdleSnapshot(application, chat.config.id, "clanky control secret reads");
    const controlText = lastAssistantMessage(controlSnapshot).content;
    expect(controlText.startsWith("Control results: ")).toBe(true);
    const controlResults = JSON.parse(controlText.slice("Control results: ".length)) as Array<string | Record<string, unknown>>;
    expect(JSON.stringify(controlResults[0])).not.toContain(deployToken);
    const [controlList, controlValue] = controlResults.map((entry) => {
      if (typeof entry === "string") return JSON.parse(entry) as Record<string, unknown>;
      if (typeof entry["textResultForLlm"] === "string") return JSON.parse(entry["textResultForLlm"]) as Record<string, unknown>;
      return entry;
    });
    expect(controlList).toMatchObject({ ok: true, data: { items: [{ name: "deploy-token" }, { name: "pem-cert" }] } });
    expect(controlValue).toMatchObject({ ok: true, data: { name: "deploy-token", value: deployToken } });

    // 5. Delete pem-cert -> next interactive request falls back to the private user form.
    await application.json(`${secretsPath}/${encodeURIComponent(createdPem.id)}`, { method: "DELETE" });

    await application.json(`${chatPath}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: pemReq }),
    });
    const pendingQuestion = await pollUntil(
      async (signal) => (await application.json<Chat>(chatPath, { signal })).data.state.harness?.questions?.find(
        (entry) => entry.status === "pending" && entry.secretIdentifier === "pem-cert",
      ),
      (value) => Boolean(value),
      { description: "deleted secret to fall back to private form", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    const manualFallback = "manual-one-time-fallback-secret";
    await application.json(`${chatPath}/secrets/${encodeURIComponent(pendingQuestion!.requestId)}`, {
      method: "POST",
      body: JSON.stringify({ value: manualFallback }),
    });
    const fallbackSnapshot = await waitForIdleSnapshot(application, chat.config.id, "manual fallback completion");
    const fallbackReport = parseSecretFileReport(fallbackSnapshot);
    expect(fallbackReport.sha256).toBe(sha256(manualFallback));

    // 6. Unattended automation lists and auto-resolves saved secrets, and declines missing ones.
    const autoListSnapshot = await runAutomationPrompt(
      application,
      workspace.id,
      model,
      "List Secrets Automation",
      "List secrets request",
    );
    expect(parseListedSecrets(autoListSnapshot)).toEqual({ secrets: ["deploy-token"] });

    const autoResolveSnapshot = await runAutomationPrompt(
      application,
      workspace.id,
      model,
      "Resolve Secret Automation",
      `Secret request: ${JSON.stringify({
        identifier: "deploy-token",
        label: "Deploy token",
        reason: "Authenticate unattended deployment.",
      })}`,
    );
    const autoReport = parseSecretFileReport(autoResolveSnapshot);
    expect(autoReport.mode).toBe(0o600);
    expect(autoReport.sha256).toBe(sha256(deployToken));
    expect(JSON.stringify(autoResolveSnapshot)).not.toContain(deployToken);

    const autoMissingSnapshot = await runAutomationPrompt(
      application,
      workspace.id,
      model,
      "Missing Secret Automation",
      `Secret request: ${JSON.stringify({
        identifier: "missing-secret",
        label: "Missing secret",
        reason: "Verify unattended decline.",
      })}`,
    );
    expect(lastAssistantMessage(autoMissingSnapshot).content).toBe("Secret declined.");

    // 7. Direct host chat (outside any workspace) sees an empty secret list.
    const hostId = host.ref.nodeId ?? host.id;
    if (!hostId) throw new Error("Local execution host ID unavailable");
    const directChat = (await application.json<Chat>(
      `/api/execution-hosts/${encodeURIComponent(host.ref.kind)}/${encodeURIComponent(hostId)}/chats`,
      {
        method: "POST",
        body: JSON.stringify({
          name: "Direct host secrets check",
          adapter: "copilot",
          directory: application.runDirectory,
          model,
        }),
      },
      201,
    )).data;
    await application.json(`/api/chats/${encodeURIComponent(directChat.config.id)}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "List secrets request" }),
    });
    const directListSnapshot = await waitForIdleSnapshot(
      application,
      directChat.config.id,
      "direct host list secrets",
    );
    expect(parseListedSecrets(directListSnapshot)).toEqual({ secrets: [] });

    // 8. Claude native subagent can list and auto-resolve workspace secrets, declines missing ones,
    // and remains blocked from application-control tools.
    const claudeWorkspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Claude Secrets Workspace",
        directory: application.runDirectory,
        executionHost: host.ref,
        workspaceType: "directory",
        allowClankyContext: true,
        serverSettings: { agent: { adapter: "claude", provider: "claude" } },
      }),
    }, 201)).data;
    const claudeSecretValue = "claude-subagent-secret-4242";
    await application.json<WorkspaceSecretMetadata>(
      `/api/workspaces/${encodeURIComponent(claudeWorkspace.id)}/secrets`,
      { method: "POST", body: JSON.stringify({ name: "subagent-token", value: claudeSecretValue }) },
      201,
    );
    const claudeModels = (await application.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${encodeURIComponent(claudeWorkspace.id)}`,
    )).data;
    const claudeModelEntry = claudeModels.find((entry) => entry.connected && entry.providerID === "claude");
    if (!claudeModelEntry) throw new Error("Connected Claude model unavailable");
    const claudeChat = (await application.json<Chat>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        workspaceId: claudeWorkspace.id,
        name: "Claude subagent secrets",
        model: { providerID: claudeModelEntry.providerID, modelID: claudeModelEntry.modelID, variant: "" },
        useWorktree: false,
      }),
    }, 201)).data;
    await application.json(`/api/chats/${encodeURIComponent(claudeChat.config.id)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        message: `Subagent secret check: ${JSON.stringify({ saved: "subagent-token", missing: "absent-token" })}`,
      }),
    });
    const claudeSubagentSnapshot = await waitForIdleSnapshot(
      application,
      claudeChat.config.id,
      "claude subagent secret check",
    );
    const subagentText = lastAssistantMessage(claudeSubagentSnapshot).content;
    expect(subagentText.startsWith("Subagent secrets: "), subagentText).toBe(true);
    const subagentResult = JSON.parse(subagentText.slice("Subagent secrets: ".length)) as {
      listed: { secrets: string[] };
      savedOutcome: string;
      missingOutcome: string;
      controlAttempt: { ok?: boolean; error?: { code?: string } };
    };
    expect(subagentResult.listed).toEqual({ secrets: ["subagent-token"] });
    expect(subagentResult.savedOutcome.startsWith("Secret file used: "), subagentResult.savedOutcome).toBe(true);
    const subagentSecretReport = JSON.parse(subagentResult.savedOutcome.slice("Secret file used: ".length)) as SecretFileReport;
    expect(subagentSecretReport.mode).toBe(0o600);
    expect(subagentSecretReport.sha256).toBe(sha256(claudeSecretValue));
    expect(subagentResult.missingOutcome).toBe("Secret declined.");
    expect(subagentResult.controlAttempt.ok).toBe(false);
    expect(subagentResult.controlAttempt.error?.code).toBe("pre_tool_use_denied");
    expect(JSON.stringify(claudeSubagentSnapshot)).not.toContain(claudeSecretValue);
  } finally {
    await application.cleanup();
  }
});

test("Mesh worker workspaces list, auto-resolve, and rotate saved secrets over live Mesh RPC", async () => {
  const nodes: ManagedMeshNode[] = [];
  let failure: unknown;
  const tempDirectory = await mkdtemp(join(tmpdir(), "clanky-e2e-mesh-secrets-"));
  try {
    const directory = await realpath(tempDirectory);
    const home = join(directory, "home");
    const providerBin = join(directory, "provider-bin");
    await mkdir(home, { recursive: true });
    await installExternalNativeCopilotProvider(providerBin);
    const command = await compiledClankyCommand();
    const controller = await startMeshNode({
      role: "controller",
      command,
      environment: { HOME: home, BASH_ENV: undefined, ENV: undefined },
    });
    nodes.push(controller);
    async function request<T>(path: string, method = "GET", body?: unknown, expected = 200, signal?: AbortSignal): Promise<T> {
      const response = await meshJsonRequest<T>(controller, path, { method, body, signal });
      if (response.status !== expected) {
        throw new Error(`${method} ${new URL(path, controller.baseUrl).pathname} returned HTTP ${response.status}, expected ${expected}`);
      }
      return response.body;
    }

    const reservation = await request<{ enrollment: { id: string }; token: string }>(
      "/api/workspace-worker-enrollments",
      "POST",
      { name: "Mesh Secrets Worker", ttlSeconds: 900, route: "direct" },
      201,
    );
    const controllerStatus = await request<{ node: { fingerprint: string } }>("/api/mesh/status");
    const worker = await startMeshNode({
      role: "worker",
      command,
      instanceName: "Mesh Secrets Worker",
      environment: {
        HOME: home,
        PATH: `${providerBin}:${process.env["PATH"] ?? ""}`,
        BASH_ENV: undefined,
        ENV: undefined,
      },
    });
    nodes.push(worker);
    await requireCommand([
      ...command, "worker", "join", controller.meshEndpoint!, "--token", reservation.token,
      "--fingerprint", controllerStatus.node.fingerprint,
    ], { cwd: directory, env: currentEnvironment(worker.environment), timeoutMs: MESH_OPERATION_TIMEOUT_MS });

    const workspace = await request<{ id: string }>("/api/workspaces", "POST", {
      name: "Mesh Secrets Workspace",
      directory: worker.dataDir,
      workspaceWorkerEnrollmentId: reservation.enrollment.id,
      workspaceType: "directory",
      serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
    }, 201);

    const meshSecretV1 = "mesh-secret-v1\nsecond-line";
    const meshSecretV2 = "mesh-secret-v2-rotated";
    const secretsPath = `/api/workspaces/${encodeURIComponent(workspace.id)}/secrets`;
    const created = await request<WorkspaceSecretMetadata>(
      secretsPath,
      "POST",
      { name: "mesh-api-key", value: meshSecretV1 },
      201,
    );

    const models = await request<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${encodeURIComponent(workspace.id)}`,
    );
    const model = models.find((entry) => entry.connected && entry.providerID === "copilot");
    if (!model) throw new Error("Copilot model unavailable on Mesh worker");

    const chat = await request<Chat>("/api/chats", "POST", {
      name: "Mesh Secrets Chat",
      workspaceId: workspace.id,
      useWorktree: false,
      model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
    }, 201);
    const chatPath = `/api/chats/${encodeURIComponent(chat.config.id)}`;

    async function waitForMeshIdle(description: string): Promise<Snapshot> {
      return await pollUntil(
        async (signal) => {
          const { state } = await request<Chat>(chatPath, "GET", undefined, 200, signal);
          if (state.status === "failed" || state.status === "stopped") {
            throw new Error(`Mesh secrets turn ${state.status}: ${state.error ?? "unknown"}`);
          }
          if (state.status !== "idle") return null;
          return await request<Snapshot>(`${chatPath}/snapshot?full=1`, "GET", undefined, 200, signal);
        },
        (value): value is Snapshot => value !== null,
        { description, timeoutMs: LIFECYCLE_TIMEOUT_MS },
      );
    }

    await request(`${chatPath}/messages`, "POST", { message: "List secrets request" });
    const listSnapshot = await waitForMeshIdle("mesh list secrets");
    expect(parseListedSecrets(listSnapshot)).toEqual({ secrets: ["mesh-api-key"] });

    const reqMessage = `Secret request: ${JSON.stringify({
      identifier: "mesh-api-key",
      label: "Mesh API key",
      reason: "Authenticate CLI on Mesh worker.",
    })}`;
    await request(`${chatPath}/messages`, "POST", { message: reqMessage });
    const resolveSnapshot1 = await waitForMeshIdle("mesh auto-resolve secret");
    const report1 = parseSecretFileReport(resolveSnapshot1);
    expect(report1.mode).toBe(0o600);
    expect(report1.sha256).toBe(sha256(meshSecretV1));
    expect(JSON.stringify(resolveSnapshot1)).not.toContain("mesh-secret-v1");

    // Rotate on controller -> worker resolves updated value over live RPC.
    await request(`${secretsPath}/${encodeURIComponent(created.id)}`, "PATCH", { value: meshSecretV2 });
    await request(`${chatPath}/messages`, "POST", { message: reqMessage });
    const resolveSnapshot2 = await waitForMeshIdle("mesh resolve rotated secret");
    const report2 = parseSecretFileReport(resolveSnapshot2);
    expect(report2.mode).toBe(0o600);
    expect(report2.sha256).toBe(sha256(meshSecretV2));
  } catch (error) {
    failure = error;
    for (const node of nodes) console.error(meshNodeDiagnostics(node));
  } finally {
    await runMeshCleanup([
      ...nodes.reverse().map((node) => () => stopMeshNode(node)),
      () => rm(tempDirectory, { recursive: true, force: true }),
    ], failure);
  }
});
