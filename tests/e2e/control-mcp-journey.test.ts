import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { E2EApplication } from "./support/application";
import { createGitFixture } from "./support/git";
import { bootstrapOwner, CookieJar, requestWithCookies } from "./support/passkey";
import { pollUntil } from "./support/polling";
import { OPERATION_TIMEOUT_MS, operationSignal } from "./support/timeouts";

test("an MCP client reads its project and a user approves a requested change", async () => {
  const application = await E2EApplication.create();
  const client = new Client({ name: "Sanity integration", version: "1.0.0" });
  try {
    await application.start({ disablePasskey: false, requestHostname: "localhost" });
    const cookies = new CookieJar();
    await bootstrapOwner(application, cookies);
    async function human<T>(path: string, method = "GET", body?: unknown, expected = 200): Promise<T> {
      const response = await requestWithCookies(application, cookies, path, {
        method, headers: { origin: application.baseUrl }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (response.status !== expected) throw new Error(`${method} ${path}: HTTP ${response.status}: ${text}`);
      return JSON.parse(text) as T;
    }
    const git = await createGitFixture(application.runDirectory);
    const host = (await human<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");
    const workspace = await human<{ id: string }>("/api/workspaces", "POST", {
      name: "MCP project", directory: git.repositoryDirectory, executionHost: host.ref,
      allowClankyContext: false,
      serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
    }, 201);
    const model = (await human<Array<{ connected: boolean; providerID: string; modelID: string }>>(
      `/api/models?workspaceId=${workspace.id}`,
    )).find((entry) => entry.connected && entry.providerID === "copilot");
    if (!model) throw new Error("Deterministic Copilot model unavailable");
    const chat = await human<{ config: { id: string } }>("/api/chats", "POST", {
      name: "Project discussion", workspaceId: workspace.id, useWorktree: false,
      baseBranch: git.branch, model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
    }, 201);
    const requestedAt = Date.now();
    const credential = await human<{ token: string; credential: { expiresAt: string } }>("/api/control/credentials", "POST", {
      name: "Project integration", grant: { level: "workspace", workspaceId: workspace.id }, expiresInDays: 365,
    }, 201);
    const year = 365 * 86_400_000;
    expect(Date.parse(credential.credential.expiresAt)).toBeGreaterThanOrEqual(requestedAt + year);
    expect(Date.parse(credential.credential.expiresAt)).toBeLessThanOrEqual(Date.now() + year);
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", application.baseUrl), {
      requestInit: { headers: { authorization: `Bearer ${credential.token}` } },
      fetch: (input, options) => fetch(input, { ...options, signal: operationSignal(options?.signal) }),
    }), { timeout: OPERATION_TIMEOUT_MS });
    async function call<T>(name: string, input: Record<string, unknown>): Promise<T> {
      const result = await client.callTool({ name, arguments: input }, undefined, { timeout: OPERATION_TIMEOUT_MS });
      const content = result.content as Array<{ type: string; text?: string }>;
      const text = content.find((entry) => entry.type === "text")?.text;
      if (!text || result.isError) throw new Error(`MCP ${name} failed: ${JSON.stringify(result)}`);
      return JSON.parse(text) as T;
    }
    const page = await call<{ items: Array<{ id: string }> }>("clanky_list_chats", {});
    expect(page.items.map((entry) => entry.id)).toContain(chat.config.id);
    expect(await human<{ requireApproval: boolean }>("/api/control/approval-policy")).toEqual({ requireApproval: false });
    expect(await human<{ requireApproval: boolean }>("/api/control/approval-policy", "PUT", { requireApproval: true }))
      .toEqual({ requireApproval: true });
    const pending = await call<{ code: string; requestId: string }>("clanky_update_chat_lifecycle", {
      target: chat.config.id, action: "move_to_trash",
      confirmationDescription: "Move the finished project discussion to Trash.",
    });
    expect(pending.code).toBe("confirmation_required");
    expect((await human<{ config: { id: string } }>(`/api/chats/${chat.config.id}`)).config.id).toBe(chat.config.id);
    expect(await human(`/api/control/requests/${pending.requestId}/decision`, "POST", { approved: true }))
      .toMatchObject({ ok: true, completion: "completed" });
    expect((await human<{ items: Array<{ id: string }> }>("/api/trash")).items.map((entry) => entry.id))
      .toContain(chat.config.id);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    try {
      await client.close();
    } finally {
      await application.cleanup();
    }
  }
});

test("a general-access workspace chat discovers dedicated secret endpoints, passes inline credentials, and respects explicit exclusions", async () => {
  const application = await E2EApplication.create();
  try {
    await application.start();
    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");
    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST", body: JSON.stringify({
        name: "General control project", directory: application.runDirectory, executionHost: host.ref,
        workspaceType: "directory", allowWorktrees: false, allowClankyContext: true,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;

    // Seed saved voice API keys and notification webhook URL so the authorized chat can read them
    // through dedicated single-purpose endpoints while general reads omit them.
    const voiceApiKey = "sk-control-voice-secret-123";
    const liveApiKey = "sk-control-live-secret-456";
    const webhookUrl = "https://hooks.example.test/control-webhook-secret";
    await application.json("/api/voice/settings", {
      method: "PUT",
      body: JSON.stringify({
        baseUrl: "https://api.openai.com/v1",
        apiKey: voiceApiKey,
        models: { transcription: "gpt-4o-mini-transcribe", text: "gpt-4o-mini" },
        languageHints: ["en"],
        live: {
          useVoiceProvider: false,
          baseUrl: "https://api.openai.com/v1",
          apiKey: liveApiKey,
          model: "gpt-realtime",
        },
      }),
    });
    await application.json("/api/preferences/notifications", {
      method: "PUT",
      body: JSON.stringify({ webhookUrl }),
    });
    expect((await application.json<{ requireApproval: boolean }>("/api/control/approval-policy", {
      headers: { origin: application.baseUrl },
    })).data).toEqual({ requireApproval: false });
    await application.json("/api/control/approval-policy", {
      method: "PUT",
      body: JSON.stringify({ requireApproval: true }),
    });

    const model = (await application.json<Array<{ connected: boolean; providerID: string; modelID: string }>>(
      `/api/models?workspaceId=${workspace.id}`,
    )).data.find((entry) => entry.connected && entry.providerID === "copilot");
    if (!model) throw new Error("Deterministic Copilot model unavailable");
    const chat = (await application.json<{ config: { id: string } }>("/api/chats", {
      method: "POST", body: JSON.stringify({
        name: "Configure MCP", workspaceId: workspace.id, useWorktree: false,
        model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
      }),
    }, 201)).data;

    const inlineToken = "ghp_inline_allowed_secret_789";
    const requests = [
      { name: "clanky_list_operations", input: {} },
      { name: "clanky_describe_operation", input: { operationId: "POST /api/workspaces/:id/mcp-servers", section: null, cursor: null } },
      { name: "clanky_describe_operation", input: { operationId: "GET /api/voice/settings/api-key", section: null, cursor: null } },
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "PUT /api/control/approval-policy",
          parameters: [],
          query: [],
          bodyJson: JSON.stringify({ requireApproval: false }),
          confirmationDescription: null,
        },
      },
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "GET /api/voice/settings",
          parameters: [],
          query: [],
          bodyJson: null,
          confirmationDescription: null,
        },
      },
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "GET /api/voice/settings/api-key",
          parameters: [],
          query: [],
          bodyJson: null,
          confirmationDescription: null,
        },
      },
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "GET /api/voice/settings/live-api-key",
          parameters: [],
          query: [],
          bodyJson: null,
          confirmationDescription: null,
        },
      },
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "GET /api/preferences/notifications",
          parameters: [],
          query: [],
          bodyJson: null,
          confirmationDescription: null,
        },
      },
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "GET /api/preferences/notifications/webhook-url",
          parameters: [],
          query: [],
          bodyJson: null,
          confirmationDescription: null,
        },
      },
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "POST /api/workspaces/:id/mcp-servers",
          parameters: [{ name: "id", value: workspace.id }],
          query: [],
          bodyJson: JSON.stringify({
            name: "WorkIQ",
            transport: "stdio",
            stdio: { command: "npx", args: ["-y", "@microsoft/workiq", "mcp"] },
            credentials: { env: { GITHUB_TOKEN: inlineToken } },
          }),
          confirmationDescription: 'Add the local stdio MCP server "WorkIQ" with credentials to workspace "General control project".',
        },
      },
    ];

    async function runControlTurn(
      batch: Array<{ name: string; input: Record<string, unknown> }>,
      label: string,
    ): Promise<Array<Record<string, unknown>>> {
      const before = (await application.json<{ transcript: { messages: Array<{ id: string; role: string; content: string }> } }>(
        `/api/chats/${chat.config.id}/snapshot?full=1`,
      )).data.transcript.messages.filter((message) => message.role === "assistant").length;
      await application.json(`/api/chats/${chat.config.id}/messages`, {
        method: "POST",
        body: JSON.stringify({
          message: `${label}\nControl request: ${JSON.stringify(batch)}`,
        }),
      });
      type ChatStatus = { state: { status: string } };
      await pollUntil(
        async () => {
          const status = (await application.json<ChatStatus>(`/api/chats/${chat.config.id}`)).data;
          if (status.state.status !== "idle") return null;
          const snap = (await application.json<{ transcript: { messages: Array<{ role: string; content: string }> } }>(
            `/api/chats/${chat.config.id}/snapshot?full=1`,
          )).data;
          const assistants = snap.transcript.messages.filter((message) => message.role === "assistant");
          return assistants.length > before ? assistants.at(-1)?.content ?? null : null;
        },
        (content): content is string => typeof content === "string",
        { description: `${label} turn to finish`, timeoutMs: OPERATION_TIMEOUT_MS, formatLastObserved: JSON.stringify },
      );
      const snapshot = (await application.json<{ transcript: { messages: Array<{ role: string; content: string }> } }>(
        `/api/chats/${chat.config.id}/snapshot?full=1`,
      )).data;
      const reply = snapshot.transcript.messages.findLast((message) => message.role === "assistant")?.content;
      if (!reply?.startsWith("Control results: ")) throw new Error(`Unexpected assistant reply: ${reply}`);
      const rawResults = JSON.parse(reply.slice("Control results: ".length)) as Array<string | Record<string, unknown>>;
      return rawResults.map((entry) => {
        if (typeof entry === "string") return JSON.parse(entry) as Record<string, unknown>;
        if (typeof entry["textResultForLlm"] === "string") return JSON.parse(entry["textResultForLlm"]) as Record<string, unknown>;
        return entry;
      });
    }

    const results = await runControlTurn(requests, "Configure workspace MCP and read secrets.");
    expect(results).toHaveLength(10);

    const index = results[0] as { operations: Array<[string, string, string]> };
    const opById = new Map(index.operations.map(([id, policy, description]) => [id, { policy, description }]));
    expect(opById.has("POST /api/workspaces/:id/mcp-servers")).toBe(true);
    expect(opById.has("PATCH /api/workspaces/:id/mcp-servers/:serverId")).toBe(true);
    expect(opById.has("DELETE /api/workspaces/:id/mcp-servers/:serverId")).toBe(true);
    expect(opById.has("POST /api/workspaces/:id/mcp-servers/:serverId/verify")).toBe(true);
    expect(opById.has("POST /api/workspaces/:id/mcp-servers/:serverId/oauth/start")).toBe(true);
    expect(opById.get("GET /api/voice/settings/api-key")?.policy).toBe("read");
    expect(opById.get("GET /api/voice/settings/live-api-key")?.policy).toBe("read");
    expect(opById.get("GET /api/preferences/notifications/webhook-url")?.policy).toBe("read");
    expect(opById.get("GET /api/workspaces/:id/mcp-servers/:serverId/credentials")?.policy).toBe("read");
    expect(opById.has("PUT /api/control/approval-policy")).toBe(false);
    expect(opById.has("GET /api/mcp/oauth/callback")).toBe(false);

    const describedMcp = results[1] as { description: string; policy: string };
    expect(describedMcp.policy).toBe("confirm");
    expect(describedMcp.description).toContain("stdio");
    expect(describedMcp.description).toContain("HTTP");

    const describedVoiceKey = results[2] as {
      description: string;
      policy: string;
      responseSchema?: { properties?: Record<string, unknown>; anyOf?: Array<{ properties?: Record<string, unknown> }> };
    };
    expect(describedVoiceKey.policy).toBe("read");
    const voiceKeyProps = describedVoiceKey.responseSchema?.properties
      ?? describedVoiceKey.responseSchema?.anyOf?.[0]?.properties;
    expect(voiceKeyProps).toHaveProperty("apiKey");

    const excluded = results[3] as { ok: boolean; code: string; message: string };
    expect(excluded.ok).toBe(false);
    expect(excluded.code).toBe("voice_operation_unavailable");
    expect(excluded.message).toContain("excluded from this control context");
    expect(excluded.message).not.toContain("through voice");

    // General voice settings read omits API keys; dedicated endpoints return them inline.
    const generalVoice = results[4] as { ok: boolean; data: Record<string, unknown> & { live: Record<string, unknown> } };
    expect(generalVoice.ok).toBe(true);
    expect("apiKey" in generalVoice.data).toBe(false);
    expect("apiKey" in generalVoice.data.live).toBe(false);
    expect(generalVoice.data["apiKeyConfigured"]).toBe(true);

    const readVoiceKey = results[5] as { ok: boolean; data: { apiKey: string | null } };
    expect(readVoiceKey.ok).toBe(true);
    expect(readVoiceKey.data).toEqual({ apiKey: voiceApiKey });

    const readLiveKey = results[6] as { ok: boolean; data: { apiKey: string | null } };
    expect(readLiveKey.ok).toBe(true);
    expect(readLiveKey.data).toEqual({ apiKey: liveApiKey });

    // General notification settings read omits webhookUrl; dedicated endpoint returns it inline.
    const generalNotifications = results[7] as { ok: boolean; data: Record<string, unknown> };
    expect(generalNotifications.ok).toBe(true);
    expect("webhookUrl" in generalNotifications.data).toBe(false);
    expect(generalNotifications.data["configured"]).toBe(true);

    const readWebhookUrl = results[8] as { ok: boolean; data: { webhookUrl: string | null } };
    expect(readWebhookUrl.ok).toBe(true);
    expect(readWebhookUrl.data).toEqual({ webhookUrl });

    // Inline credentials in bodyJson proceed directly to confirmation instead of failing.
    const pendingCreate = results[9] as { ok: boolean; code: string; requestId: string };
    expect(pendingCreate.ok).toBe(true);
    expect(pendingCreate.code).toBe("confirmation_required");
    expect(typeof pendingCreate.requestId).toBe("string");

    const decided = (await application.json<{ ok: boolean; completion: string }>(
      `/api/control/requests/${pendingCreate.requestId}/decision`,
      { method: "POST", body: JSON.stringify({ approved: true }) },
    )).data;
    expect(decided).toMatchObject({ ok: true, completion: "completed" });

    const listed = (await application.json<{
      servers: Array<{
        id: string;
        name: string;
        transport: string;
        hasCredentials: boolean;
        stdio?: { command: string; args: string[] };
      }>;
    }>(`/api/workspaces/${workspace.id}/mcp-servers`)).data;
    expect(listed.servers).toEqual([
      expect.objectContaining({
        name: "WorkIQ",
        transport: "stdio",
        hasCredentials: true,
        stdio: expect.objectContaining({ command: "npx", args: ["-y", "@microsoft/workiq", "mcp"] }),
      }),
    ]);
    expect(JSON.stringify(listed)).not.toContain(inlineToken);

    const createdServerId = listed.servers[0]!.id;
    const mcpCredResults = await runControlTurn([
      {
        name: "clanky_describe_operation",
        input: {
          operationId: "GET /api/workspaces/:id/mcp-servers/:serverId/credentials",
          section: null,
          cursor: null,
        },
      },
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "GET /api/workspaces/:id/mcp-servers/:serverId/credentials",
          parameters: [
            { name: "id", value: workspace.id },
            { name: "serverId", value: createdServerId },
          ],
          query: [],
          bodyJson: null,
          confirmationDescription: null,
        },
      },
    ], "Read MCP server credentials.");

    const describedMcpCreds = mcpCredResults[0] as {
      policy: string;
      responseSchema?: { properties?: Record<string, unknown>; anyOf?: Array<{ properties?: Record<string, unknown> }> };
    };
    expect(describedMcpCreds.policy).toBe("read");
    const mcpCredProps = describedMcpCreds.responseSchema?.properties
      ?? describedMcpCreds.responseSchema?.anyOf?.[0]?.properties;
    expect(mcpCredProps).toHaveProperty("credentials");

    const readMcpCreds = mcpCredResults[1] as {
      ok: boolean;
      data: { authMode: string; transport: string; credentials: { kind: string; env?: Record<string, string> } };
    };
    expect(readMcpCreds.ok).toBe(true);
    expect(readMcpCreds.data).toEqual({
      authMode: "none",
      transport: "stdio",
      credentials: { kind: "stdio_env", env: { GITHUB_TOKEN: inlineToken } },
    });
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
