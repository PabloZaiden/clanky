import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { E2EApplication } from "./support/application";
import { bootstrapOwner, CookieJar, requestWithCookies } from "./support/passkey";
import { pollUntil } from "./support/polling";
import { LIFECYCLE_TIMEOUT_MS, OPERATION_TIMEOUT_MS, operationSignal } from "./support/timeouts";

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
      if (response.status !== expected) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`${method} ${new URL(path, application.baseUrl).pathname} returned HTTP ${response.status}, expected ${expected}`);
      }
      return await response.json() as T;
    }
    const host = (await human<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");
    const workspace = await human<{ id: string }>("/api/workspaces", "POST", {
      name: "MCP project", directory: application.runDirectory, executionHost: host.ref,
      workspaceType: "directory", allowWorktrees: false, allowClankyContext: false,
      serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
    }, 201);
    const model = (await human<Array<{ connected: boolean; providerID: string; modelID: string }>>(
      `/api/models?workspaceId=${workspace.id}`,
    )).find((entry) => entry.connected && entry.providerID === "copilot");
    if (!model) throw new Error("Deterministic Copilot model unavailable");
    const chat = await human<{ config: { id: string } }>("/api/chats", "POST", {
      name: "Project discussion", workspaceId: workspace.id, useWorktree: false,
      model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
    }, 201);
    const credential = await human<{ token: string }>("/api/control/credentials", "POST", {
      name: "Project integration", grant: { level: "workspace", workspaceId: workspace.id },
    }, 201);
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", application.baseUrl), {
      requestInit: { headers: { authorization: `Bearer ${credential.token}` } },
      fetch: (input, options) => fetch(input, { ...options, signal: operationSignal(options?.signal) }),
    }), { timeout: OPERATION_TIMEOUT_MS });
    async function call<T>(name: string, input: Record<string, unknown>): Promise<T> {
      const result = await client.callTool({ name, arguments: input }, undefined, { timeout: OPERATION_TIMEOUT_MS });
      const content = result.content as Array<{ type: string; text?: string }>;
      const text = content.find((entry) => entry.type === "text")?.text;
      if (!text || result.isError) throw new Error(`MCP ${name} failed`);
      return JSON.parse(text) as T;
    }
    const listedTools = await client.listTools(undefined, { timeout: OPERATION_TIMEOUT_MS });
    const toolNames = listedTools.tools.map((entry) => entry.name);
    expect(toolNames).toContain("clanky_exec_workspace");
    expect(toolNames).not.toContain("clanky_exec_server");
    const page = await call<{ items: Array<{ id: string }> }>("clanky_list_chats", {});
    expect(page.items.map((entry) => entry.id)).toContain(chat.config.id);
    const workspaceExec = await call<{
      ok: boolean;
      data: { workspaceId: string; success: boolean; stdout: string; exitCode: number };
    }>("clanky_exec_workspace", {
      workspace: workspace.id,
      command: "echo",
      args: ["workspace-exec-ok"],
    });
    expect(workspaceExec).toMatchObject({
      ok: true,
      data: {
        workspaceId: workspace.id,
        success: true,
        stdout: "workspace-exec-ok\n",
        exitCode: 0,
      },
    });
    expect(await human<{ requireApproval: boolean }>("/api/control/approval-policy")).toEqual({ requireApproval: false });
    expect(await human<{ requireApproval: boolean }>("/api/control/approval-policy", "PUT", { requireApproval: true }))
      .toEqual({ requireApproval: true });
    const confirmationDescription = "Move the finished project discussion to Trash.";
    const pending = await call<{ code: string; completion: string; requestId: string }>("clanky_update_chat_lifecycle", {
      target: chat.config.id, action: "move_to_trash", confirmationDescription,
    });
    expect(pending).toMatchObject({ code: "confirmation_required", completion: "not_executed" });
    const review = await human<{ id: string; status: string; description: string }>(`/api/control/requests/${pending.requestId}`);
    expect(review).toMatchObject({ id: pending.requestId, status: "pending", description: confirmationDescription });
    expect((await human<{ config: { id: string } }>(`/api/chats/${chat.config.id}`)).config.id).toBe(chat.config.id);
    expect(await human(`/api/control/requests/${review.id}/decision`, "POST", { approved: true }))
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

    const voiceApiKey = "sk-control-voice-secret-123";
    await application.json("/api/voice/settings", {
      method: "PUT",
      body: JSON.stringify({
        baseUrl: "https://api.openai.com/v1",
        apiKey: voiceApiKey,
        models: { transcription: "gpt-4o-mini-transcribe", text: "gpt-4o-mini" },
      }),
    });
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

    let previousReplyId: string | undefined;
    async function runControlTurn(
      batch: Array<{ name: string; input: Record<string, unknown> }>,
      label: string,
    ): Promise<Array<Record<string, unknown>>> {
      await application.json(`/api/chats/${chat.config.id}/messages`, {
        method: "POST",
        body: JSON.stringify({
          message: `${label}\nControl request: ${JSON.stringify(batch)}`,
        }),
      });
      type Reply = { id: string; role: string; content: string };
      const result = await pollUntil(
        async (signal) => {
          const { state } = (await application.json<{ state: { status: string } }>(`/api/chats/${chat.config.id}`, { signal })).data;
          if (state.status === "failed" || state.status === "stopped") throw new Error(`${label} turn ${state.status}`);
          if (state.status !== "idle") return { status: state.status };
          const snap = (await application.json<{ transcript: { messages: Reply[] } }>(
            `/api/chats/${chat.config.id}/snapshot?full=1`, { signal },
          )).data;
          return { status: state.status, reply: snap.transcript.messages.findLast((message) => message.role === "assistant") };
        },
        (value) => value.reply !== undefined && value.reply.id !== previousReplyId,
        { description: `${label} turn to finish`, timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: (value) => value.status },
      );
      if (!result.reply?.content.startsWith("Control results: ")) throw new Error(`Unexpected assistant reply for ${label}`);
      previousReplyId = result.reply.id;
      const reply = result.reply.content;
      const rawResults = JSON.parse(reply.slice("Control results: ".length)) as Array<string | Record<string, unknown>>;
      return rawResults.map((entry) => {
        if (typeof entry === "string") return JSON.parse(entry) as Record<string, unknown>;
        if (typeof entry["textResultForLlm"] === "string") return JSON.parse(entry["textResultForLlm"]) as Record<string, unknown>;
        return entry;
      });
    }

    const [index, describedMcp, excluded, generalVoice, readVoiceKey, pendingCreate] =
      await runControlTurn(requests, "Configure workspace MCP and read secrets.");
    const operations = index!["operations"] as Array<[string, string, string]>;
    const opById = new Map(operations.map(([id, policy]) => [id, policy]));
    expect(opById.get("POST /api/workspaces/:id/mcp-servers")).toBe("confirm");
    expect(opById.get("GET /api/voice/settings/api-key")).toBe("read");
    expect(opById.get("GET /api/workspaces/:id/mcp-servers/:serverId/credentials")).toBe("read");
    expect(opById.has("PUT /api/control/approval-policy")).toBe(false);
    expect(opById.has("GET /api/mcp/oauth/callback")).toBe(false);
    expect(describedMcp).toMatchObject({ policy: "confirm" });
    expect(excluded).toMatchObject({ ok: false, code: "voice_operation_unavailable" });
    expect(generalVoice).toMatchObject({ ok: true, data: { apiKeyConfigured: true } });
    expect(generalVoice!["data"]).not.toHaveProperty("apiKey");
    expect(readVoiceKey).toMatchObject({ ok: true, data: { apiKey: voiceApiKey } });
    expect(pendingCreate).toMatchObject({ ok: true, code: "confirmation_required", completion: "not_executed" });

    const requestId = pendingCreate?.["requestId"];
    if (typeof requestId !== "string") throw new Error("Missing MCP approval request");
    const decided = (await application.json<{ ok: boolean; completion: string }>(
      `/api/control/requests/${requestId}/decision`,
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
    expect(JSON.stringify(listed).includes(inlineToken)).toBe(false);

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
      {
        name: "clanky_exec_server",
        input: {
          host: "local",
          command: "echo",
          args: ["server-exec-ok"],
          confirmationDescription: "Run echo on the local execution host.",
        },
      },
    ], "Read MCP server credentials and run a server command.");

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

    const pendingServerExec = mcpCredResults[2] as {
      ok: boolean;
      code: string;
      completion: string;
      requestId?: string;
    };
    expect(pendingServerExec).toMatchObject({
      ok: true,
      code: "confirmation_required",
      completion: "not_executed",
    });
    if (typeof pendingServerExec.requestId !== "string") throw new Error("Missing server exec approval request");
    const decidedServerExec = (await application.json<{
      ok: boolean;
      completion: string;
      data: { executionHost: string; success: boolean; stdout: string; exitCode: number };
    }>(
      `/api/control/requests/${pendingServerExec.requestId}/decision`,
      { method: "POST", body: JSON.stringify({ approved: true }) },
    )).data;
    expect(decidedServerExec).toMatchObject({
      ok: true,
      completion: "completed",
      data: {
        success: true,
        stdout: "server-exec-ok\n",
        exitCode: 0,
      },
    });
    expect(decidedServerExec.data.executionHost).toMatch(/^local:/u);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
