import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { E2EApplication } from "./support/application";
import { bootstrapOwner, CookieJar, requestWithCookies } from "./support/passkey";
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
      name: "MCP project",
      directory: application.runDirectory, executionHost: host.ref,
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

    const page = await call<{ items: Array<{ id: string }>; complete: boolean }>("clanky_list_chats", {
      workspace: null, status: null, name: null, parentChat: null, cursor: null, limit: null,
    });
    expect(page.items.map((entry) => entry.id)).toContain(chat.config.id);
    expect(page.complete).toBe(true);

    const workspaceExec = await call<{
      ok: boolean;
      data: { workspaceId: string; success: boolean; stdout: string; exitCode: number };
    }>("clanky_exec_workspace", {
      workspace: workspace.id,
      command: "echo",
      args: ["workspace-exec-ok"],
      cwd: null,
      timeoutMs: null,
      confirmationDescription: null,
    });
    expect(workspaceExec).toMatchObject({
      ok: true,
      data: { workspaceId: workspace.id, success: true, stdout: "workspace-exec-ok\n", exitCode: 0 },
    });

    await human("/api/control/approval-policy", "PUT", { requireApproval: true });
    const confirmationDescription = "Move the finished project discussion to Trash.";
    const pending = await call<{ code: string; completion: string; requestId: string }>("clanky_update_chat_lifecycle", {
      target: chat.config.id, workspace: null, action: "move_to_trash", confirmationDescription,
    });
    expect(pending).toMatchObject({ code: "confirmation_required", completion: "not_executed" });
    const review = await human<{ id: string; status: string; description: string }>(`/api/control/requests/${pending.requestId}`);
    expect(review).toMatchObject({ id: pending.requestId, status: "pending", description: confirmationDescription });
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
