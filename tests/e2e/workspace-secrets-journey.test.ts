import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { discoverAutomation, runAutomation } from "./support/automations";
import { waitForIdleSnapshot, type Snapshot } from "./support/chat-snapshot";
import { createLocalChat } from "./support/local-chat";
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
  installExternalNativeClaudeProvider,
  installExternalNativeCopilotProvider,
} from "./support/provider";

interface WorkspaceSecretMetadata {
  id: string;
  name: string;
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

interface ExecutionHost {
  ref: { kind: string; nodeId: string };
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

function parseReport<T>(source: Snapshot | string, prefix: string): T {
  const content = typeof source === "string" ? source : lastAssistantMessage(source).content;
  if (!content.startsWith(prefix)) {
    throw new Error(`Expected "${prefix}...", observed: ${content}`);
  }
  return JSON.parse(content.slice(prefix.length)) as T;
}

function parseSecretFileReport(source: Snapshot | string): SecretFileReport {
  return parseReport(source, "Secret file used: ");
}

function parseListedSecrets(snapshot: Snapshot): { secrets: string[] } {
  return parseReport(snapshot, "Secrets listed: ");
}

test("workspace secrets API, interactive auto-resolution, multiline PEM, rotation, deletion, Clanky Control, and unattended automations", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalNativeClaudeProvider(application.providerBinDirectory);
    await application.start();

    const host = (await application.json<ExecutionHost[]>("/api/execution-hosts"))
      .data.find((entry) => entry.ref.kind === "local");
    if (!host) throw new Error("Local execution host unavailable");

    type Provider = "copilot" | "claude";
    const createWorkspace = async (provider: Provider, name: string) =>
      (await application.json<{ id: string }>("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({
          name, directory: application.runDirectory, executionHost: host.ref,
          workspaceType: "directory", allowClankyContext: true,
          serverSettings: { agent: { adapter: provider, provider } },
        }),
      }, 201)).data;

    async function connectedModel(workspaceId: string, provider: Provider) {
      const models = (await application.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
        `/api/models?workspaceId=${encodeURIComponent(workspaceId)}`,
      )).data;
      const connected = models.find((entry) => entry.connected && entry.providerID === provider);
      if (!connected) throw new Error(`Connected ${provider === "copilot" ? "Copilot" : "Claude"} model unavailable`);
      return { providerID: connected.providerID, modelID: connected.modelID, variant: "" };
    }

    const workspace = await createWorkspace("copilot", "Secrets Workspace");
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

    const model = await connectedModel(workspace.id, "copilot");

    // 2. Interactive chat: clanky_list_secrets & clanky_request_secret auto-resolution.
    const chat = await createLocalChat(application, workspace.id, model, "Secrets Chat");
    const chatPath = `/api/chats/${encodeURIComponent(chat.id)}`;

    await application.json(`${chatPath}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "List secrets request" }),
    });
    const listSnapshot = await waitForIdleSnapshot(application, chat.id, "interactive list secrets");
    expect(parseListedSecrets(listSnapshot)).toEqual({ secrets: ["deploy-token", "pem-cert"] });
    expect(listSnapshot.transcript.toolCalls).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "clanky_secret",
        summary: "List workspace secrets",
        outputLabel: "Result",
      }),
    ]));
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
    const pemSnapshot1 = await waitForIdleSnapshot(application, chat.id, "auto-resolve multiline secret");
    const report1 = parseSecretFileReport(pemSnapshot1);
    expect(pemSnapshot1.transcript.toolCalls).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "clanky_secret",
        summary: 'Request secret "Signing key"',
        outputLabel: "Result",
      }),
    ]));
    expect(report1.mode).toBe(0o600);
    expect(report1.sha256).toBe(sha256(pemV1));
    expect(report1.bytes).toBe(Buffer.byteLength(pemV1, "utf8"));
    expect(JSON.stringify(pemSnapshot1)).not.toContain("PRIVATE KEY");

    // Re-requesting reuses the same file and expiry without extending it.
    await application.json(`${chatPath}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: pemReq }),
    });
    const pemSnapshot2 = await waitForIdleSnapshot(application, chat.id, "reuse cached workspace secret");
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
    const rotatedSnapshot = await waitForIdleSnapshot(application, chat.id, "resolve rotated secret");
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
          bodyFile: null,
          headersFile: null,
          responseFile: null,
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
          bodyFile: null,
          headersFile: null,
          responseFile: null,
          confirmationDescription: null,
        },
      },
    ];
    await application.json(`${chatPath}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: `Control request: ${JSON.stringify(controlCalls)}` }),
    });
    const controlSnapshot = await waitForIdleSnapshot(application, chat.id, "clanky control secret reads");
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
    const fallbackSnapshot = await waitForIdleSnapshot(application, chat.id, "manual fallback completion");
    const fallbackReport = parseSecretFileReport(fallbackSnapshot);
    expect(fallbackReport.sha256).toBe(sha256(manualFallback));

    // 6. Unattended automation lists and auto-resolves saved secrets, and declines missing ones.
    const runUnattended = async (id: string, prompt: string) => {
      const active = await discoverAutomation(application, workspace.id, id, async () => {
        const directory = join(application.runDirectory, ".clanky", "automations", id);
        await mkdir(directory, { recursive: true });
        await Bun.write(join(directory, "automation.json"), JSON.stringify({ id, name: id, model, prompt }));
      });
      const { steps } = await runAutomation(application, `/api/automations/${encodeURIComponent(active.id)}/run`);
      const principal = steps[0]?.chatId;
      if (!principal) throw new Error(`Missing managed chat for ${id}`);
      return (await application.json<Snapshot>(`/api/chats/${principal}/snapshot?full=1`)).data;
    };
    const autoListSnapshot = await runUnattended("list-secrets", "List secrets request");
    expect(parseListedSecrets(autoListSnapshot)).toEqual({ secrets: ["deploy-token"] });

    const autoResolveSnapshot = await runUnattended(
      "resolve-secret",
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

    const autoMissingSnapshot = await runUnattended(
      "missing-secret",
      `Secret request: ${JSON.stringify({
        identifier: "missing-secret",
        label: "Missing secret",
        reason: "Verify unattended decline.",
      })}`,
    );
    expect(lastAssistantMessage(autoMissingSnapshot).content).toBe("Secret declined.");

    // 7. Direct host chat (outside any workspace) sees an empty secret list.
    const hostId = host.ref.nodeId;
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
    const claudeWorkspace = await createWorkspace("claude", "Claude Secrets Workspace");
    const claudeSecretValue = "claude-subagent-secret-4242";
    await application.json<WorkspaceSecretMetadata>(
      `/api/workspaces/${encodeURIComponent(claudeWorkspace.id)}/secrets`,
      { method: "POST", body: JSON.stringify({ name: "subagent-token", value: claudeSecretValue }) },
      201,
    );
    const claudeModel = await connectedModel(claudeWorkspace.id, "claude");
    const restricted = await discoverAutomation(application, claudeWorkspace.id, "restricted", async () => {
      const directory = join(application.runDirectory, ".clanky", "automations", "restricted");
      await mkdir(directory, { recursive: true });
      await Bun.write(join(directory, "automation.json"), JSON.stringify({
        id: "restricted", name: "Restricted", model: claudeModel, prompt: "List secrets request", tools: { allow: [] },
      }));
    });
    const restrictedRun = await runAutomation(application, `/api/automations/${restricted.id}/run`, {}, "completed");
    const restrictedChatId = restrictedRun.steps[0]?.chatId;
    if (!restrictedChatId) throw new Error("Missing managed chat for restricted Claude automation");
    const restrictedSnapshot = (await application.json<Snapshot>(`/api/chats/${restrictedChatId}/snapshot?full=1`)).data;
    expect(lastAssistantMessage(restrictedSnapshot).content).toBe("List secrets tool unavailable.");
    expect(JSON.stringify(restrictedSnapshot)).not.toContain("subagent-token");
    const claudeChat = await createLocalChat(application, claudeWorkspace.id, claudeModel, "Claude subagent secrets");
    await application.json(`/api/chats/${encodeURIComponent(claudeChat.id)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        message: `Subagent secret check: ${JSON.stringify({ saved: "subagent-token", missing: "absent-token" })}`,
      }),
    });
    const claudeSubagentSnapshot = await waitForIdleSnapshot(
      application,
      claudeChat.id,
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
    const subagentSecretReport = parseSecretFileReport(subagentResult.savedOutcome);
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
    const { request, worker, workspaceWorkerEnrollmentId } = await startWorkspaceWorker({
      command, directory, home, providerBin, nodes, reservationName: "Mesh Secrets Worker",
    });

    const workspace = await request<{ id: string }>("/api/workspaces", "POST", {
      name: "Mesh Secrets Workspace",
      directory: worker.dataDir,
      workspaceWorkerEnrollmentId,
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

    const chatPath = await createMeshWorkspaceChat(request, workspace.id, "Mesh Secrets Chat");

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
