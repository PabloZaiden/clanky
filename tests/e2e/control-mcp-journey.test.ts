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
        method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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

test("a general-access workspace chat discovers and creates a stdio MCP server while respecting explicit exclusions and credential safety", async () => {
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

    const requests = [
      { name: "clanky_list_operations", input: {} },
      { name: "clanky_describe_operation", input: { operationId: "POST /api/workspaces/:id/mcp-servers", section: null, cursor: null } },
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
          operationId: "POST /api/workspaces/:id/mcp-servers",
          parameters: [{ name: "id", value: workspace.id }],
          query: [],
          bodyJson: JSON.stringify({
            name: "Inline Secret Server",
            transport: "stdio",
            stdio: { command: "npx", args: ["-y", "@example/mcp"] },
            credentials: { env: { GITHUB_TOKEN: "inline-secret-must-fail" } },
          }),
          confirmationDescription: "Attempt to add an MCP server with inline environment credentials.",
        },
      },
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "POST /api/workspaces/:id/mcp-servers/:serverId/oauth/complete",
          parameters: [
            { name: "id", value: workspace.id },
            { name: "serverId", value: "server-1" },
          ],
          query: [],
          bodyJson: JSON.stringify({
            transactionId: "tx-1",
            pastedCallbackUrl: "https://clanky.example/api/mcp/oauth/callback?code=inline-code&state=abc",
          }),
          confirmationDescription: "Attempt to complete OAuth with an inline callback URL.",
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
          }),
          confirmationDescription: 'Add the local stdio MCP server "WorkIQ" to workspace "General control project".',
        },
      },
    ];

    await application.json(`/api/chats/${chat.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        message: `Configure workspace MCP.\nControl request: ${JSON.stringify(requests)}`,
      }),
    });

    type ChatStatus = { state: { status: string } };
    await pollUntil(
      async () => (await application.json<ChatStatus>(`/api/chats/${chat.config.id}`)).data,
      (entry) => entry.state.status === "idle",
      { description: "general-access control turn to finish", timeoutMs: OPERATION_TIMEOUT_MS, formatLastObserved: JSON.stringify },
    );

    type Snapshot = { transcript: { messages: Array<{ role: string; content: string }> } };
    const snapshot = (await application.json<Snapshot>(`/api/chats/${chat.config.id}/snapshot?full=1`)).data;
    const reply = snapshot.transcript.messages.findLast((message) => message.role === "assistant")?.content;
    if (!reply?.startsWith("Control results: ")) throw new Error(`Unexpected assistant reply: ${reply}`);
    const rawResults = JSON.parse(reply.slice("Control results: ".length)) as Array<string | Record<string, unknown>>;
    const results = rawResults.map((entry) => {
      if (typeof entry === "string") return JSON.parse(entry) as Record<string, unknown>;
      if (typeof entry["textResultForLlm"] === "string") return JSON.parse(entry["textResultForLlm"]) as Record<string, unknown>;
      return entry;
    });
    expect(results).toHaveLength(6);

    const index = results[0] as { operations: Array<[string, string, string]> };
    const opIds = index.operations.map(([id]) => id);
    expect(opIds).toContain("POST /api/workspaces/:id/mcp-servers");
    expect(opIds).toContain("PATCH /api/workspaces/:id/mcp-servers/:serverId");
    expect(opIds).toContain("DELETE /api/workspaces/:id/mcp-servers/:serverId");
    expect(opIds).toContain("POST /api/workspaces/:id/mcp-servers/:serverId/verify");
    expect(opIds).toContain("POST /api/workspaces/:id/mcp-servers/:serverId/oauth/start");
    expect(opIds).not.toContain("PUT /api/control/approval-policy");
    expect(opIds).not.toContain("GET /api/mcp/oauth/callback");

    const described = results[1] as { description: string; policy: string };
    expect(described.policy).toBe("confirm");
    expect(described.description).toContain("stdio");
    expect(described.description).toContain("HTTP");

    const excluded = results[2] as { ok: boolean; code: string; message: string };
    expect(excluded.ok).toBe(false);
    expect(excluded.code).toBe("voice_operation_unavailable");
    expect(excluded.message).toContain("excluded from this control context");
    expect(excluded.message).not.toContain("through voice");

    const inlineCredentials = results[3] as { ok: boolean; code: string; message: string };
    expect(inlineCredentials.ok).toBe(false);
    expect(inlineCredentials.code).toBe("voice_operation_invalid");
    expect(inlineCredentials.message).toContain("private input file");

    const inlineOAuthCallback = results[4] as { ok: boolean; code: string; message: string };
    expect(inlineOAuthCallback.ok).toBe(false);
    expect(inlineOAuthCallback.code).toBe("voice_operation_invalid");
    expect(inlineOAuthCallback.message).toContain("private input file");

    const pendingCreate = results[5] as { ok: boolean; code: string; requestId: string };
    expect(pendingCreate.ok).toBe(true);
    expect(pendingCreate.code).toBe("confirmation_required");
    expect(typeof pendingCreate.requestId).toBe("string");

    const decided = (await application.json<{ ok: boolean; completion: string }>(
      `/api/control/requests/${pendingCreate.requestId}/decision`,
      { method: "POST", body: JSON.stringify({ approved: true }) },
    )).data;
    expect(decided).toMatchObject({ ok: true, completion: "completed" });

    const listed = (await application.json<{
      servers: Array<{ name: string; transport: string; stdio?: { command: string; args: string[] } }>;
    }>(`/api/workspaces/${workspace.id}/mcp-servers`)).data;
    expect(listed.servers).toEqual([
      expect.objectContaining({
        name: "WorkIQ",
        transport: "stdio",
        stdio: expect.objectContaining({ command: "npx", args: ["-y", "@microsoft/workiq", "mcp"] }),
      }),
    ]);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
