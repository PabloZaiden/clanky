import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { E2EApplication } from "./support/application";
import { bootstrapOwner, CookieJar, requestWithCookies } from "./support/passkey";
import { pollUntil } from "./support/polling";
import { LIFECYCLE_TIMEOUT_MS, OPERATION_TIMEOUT_MS, operationSignal } from "./support/timeouts";

interface RetainedSummary {
  id: string;
  name: string;
  parentChatId: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  scope: string;
  isPrivate: boolean;
  createdAt: string;
  deletedAt: string;
  messageCount: number;
  toolCount: number;
  childChatCount: number;
  subagentCount: number;
}

interface RetainedPage {
  items: RetainedSummary[];
  nextCursor: string | null;
}

interface RetainedDetail extends RetainedSummary {
  childChats: RetainedSummary[];
  subagents: Array<{ id: string; entryCount: number }>;
}

interface RetainedEntriesPage {
  chatId: string;
  items: Array<{
    id: string;
    subagentId: string | null;
    sequence: number;
    timestamp: string;
    kind: "message" | "tool";
    role: string | null;
    content: string | null;
    toolName: string | null;
  }>;
  nextCursor: string | null;
}

interface RetainedTurnsPage {
  chatId: string;
  items: Array<{
    turnId: string;
    agent: string;
    outcome: string;
    startedAt: string;
    finishedAt: string;
  }>;
  nextCursor: string | null;
}

interface RetainedSearchPage {
  items: Array<{
    chatId: string;
    chatName: string;
    workspaceId: string | null;
    workspaceName: string | null;
    scope: string;
    isPrivate: boolean;
    matchKind: "title" | "message";
    entryId: string | null;
    sequence: number | null;
    role: string | null;
    snippet: string;
  }>;
  nextCursor: string | null;
}

test("purged chats are browsable, searchable, privacy-filtered, and workspace-isolated via /api/retained-chats", async () => {
  const application = await E2EApplication.create();
  const mcpClient = new Client({ name: "Retained workspace scope check", version: "1.0.0" });
  try {
    await application.start({ disablePasskey: false, requestHostname: "localhost" });
    const cookies = new CookieJar();
    await bootstrapOwner(application, cookies);

    async function humanResponse(path: string, method = "GET", body?: unknown): Promise<Response> {
      return await requestWithCookies(application, cookies, path, {
        method,
        headers: { origin: application.baseUrl },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    }

    async function human<T>(path: string, method = "GET", body?: unknown, expected = 200): Promise<T> {
      const response = await humanResponse(path, method, body);
      if (response.status !== expected) {
        const text = await response.text().catch(() => "");
        throw new Error(`${method} ${path} returned HTTP ${response.status}, expected ${expected}: ${text}`);
      }
      return await response.json() as T;
    }

    const host = (await human<Array<{ nodeId?: string; ref: Record<string, string> }>>("/api/execution-hosts"))
      .find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");
    const hostKind = host.ref["kind"]!;
    const hostId = host.ref["nodeId"] ?? host.nodeId ?? host.ref["id"]!;

    const dirAlpha = join(application.runDirectory, "alpha");
    const dirBeta = join(application.runDirectory, "beta");
    const dirSecret = join(application.runDirectory, "secret");
    const dirDirect = join(application.runDirectory, "direct");
    await Promise.all([
      mkdir(dirAlpha, { recursive: true }),
      mkdir(dirBeta, { recursive: true }),
      mkdir(dirSecret, { recursive: true }),
      mkdir(dirDirect, { recursive: true }),
    ]);

    const createWorkspace = async (name: string, directory: string, isPrivate = false) => {
      const ws = await human<{ id: string; name: string }>("/api/workspaces", "POST", {
        name, directory, executionHost: host.ref, workspaceType: "directory",
        allowWorktrees: false, allowClankyContext: false,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }, 201);
      if (isPrivate) {
        await human(`/api/workspaces/${ws.id}`, "PUT", { isPrivate: true });
      }
      return ws;
    };

    const alpha = await createWorkspace("Alpha Project", dirAlpha);
    const beta = await createWorkspace("Beta Archive", dirBeta);
    const secretWs = await createWorkspace("Secret Vault", dirSecret, true);

    const model = (await human<Array<{ connected: boolean; providerID: string; modelID: string }>>(
      `/api/models?workspaceId=${alpha.id}`,
    )).find((entry) => entry.connected && entry.providerID === "copilot");
    if (!model) throw new Error("Deterministic Copilot model unavailable");
    const modelConfig = { providerID: model.providerID, modelID: model.modelID, variant: "" };

    const createChat = async (
      name: string,
      workspaceId: string,
      extra: { parentChatId?: string; isPrivate?: boolean } = {},
    ) => {
      const chat = await human<{ config: { id: string } }>("/api/chats", "POST", {
        name,
        workspaceId,
        useWorktree: false,
        model: modelConfig,
        ...(extra.parentChatId ? { parentChatId: extra.parentChatId } : {}),
      }, 201);
      if (extra.isPrivate) {
        await human(`/api/chats/${chat.config.id}`, "PATCH", { isPrivate: true });
      }
      return chat;
    };

    const waitForIdle = async (chatId: string) => {
      await pollUntil(
        () => human<{ state: { status: string }; transcript: { messages: unknown[] } }>(
          `/api/chats/${chatId}/snapshot`,
        ),
        (snapshot) => snapshot.state.status === "idle" && snapshot.transcript.messages.length >= 2,
        { description: `chat ${chatId} turn completion`, timeoutMs: LIFECYCLE_TIMEOUT_MS },
      );
    };

    const alphaChat = await createChat("Quarterly Billing Audit", alpha.id);
    await human(`/api/chats/${alphaChat.config.id}/messages`, "POST", {
      message: "Investigate invoice_token_alpha_991 discrepancy in ledger.",
    });
    await waitForIdle(alphaChat.config.id);

    const alphaChild = await createChat("Billing Subtask", alpha.id, { parentChatId: alphaChat.config.id });
    await human(`/api/chats/${alphaChild.config.id}/messages`, "POST", {
      message: "Check child_marker_alpha_subtask entry.",
    });
    await waitForIdle(alphaChild.config.id);

    const privateParent = await createChat("Private Incident Alpha", alpha.id, { isPrivate: true });
    const privateChild = await createChat("Private Incident Child", alpha.id, { parentChatId: privateParent.config.id });
    await human(`/api/chats/${privateChild.config.id}/messages`, "POST", {
      message: "Confidential child_secret_phrase_777 note.",
    });
    await waitForIdle(privateChild.config.id);

    const betaChat = await createChat("Legacy Migration Notes", beta.id);
    await human(`/api/chats/${betaChat.config.id}/messages`, "POST", {
      message: "Document legacy_beta_token_404 rollback steps.",
    });
    await waitForIdle(betaChat.config.id);

    const secretWsChat = await createChat("Vault Audit", secretWs.id);

    const hostChat = await human<{ config: { id: string } }>(
      `/api/execution-hosts/${hostKind}/${hostId}/chats`,
      "POST",
      {
        name: "Direct Host Cleanup",
        directory: dirDirect,
        adapter: "copilot",
        model: modelConfig,
      },
      201,
    );
    await human(`/api/chats/${hostChat.config.id}/messages`, "POST", {
      message: "Inspect direct_host_marker_512 disk usage.",
    });
    await waitForIdle(hostChat.config.id);

    // Move standalone chats to Trash and permanently delete them; move betaChat to Trash
    // then delete its workspace so workspace deletion purges and retains it.
    for (const id of [alphaChat.config.id, privateParent.config.id, secretWsChat.config.id, hostChat.config.id]) {
      await human(`/api/chats/${id}`, "DELETE");
      await human(`/api/trash/${id}`, "DELETE", {});
    }
    await human(`/api/chats/${betaChat.config.id}`, "DELETE");
    await human(`/api/workspaces/${beta.id}`, "DELETE");

    // 1. Default list includes standalone chats (workspace + direct-host), excludes private and subagent chats.
    const defaultList = await human<RetainedPage>("/api/retained-chats");
    expect(defaultList.items.map((item) => item.id).sort()).toEqual(
      [alphaChat.config.id, betaChat.config.id, hostChat.config.id].sort(),
    );
    const retainedBeta = defaultList.items.find((item) => item.id === betaChat.config.id)!;
    expect(retainedBeta.workspaceName).toBe("Beta Archive");
    const retainedAlpha = defaultList.items.find((item) => item.id === alphaChat.config.id)!;
    expect(retainedAlpha.messageCount).toBeGreaterThanOrEqual(2);
    expect(retainedAlpha.childChatCount).toBe(1);

    // 2. Pagination with limit=1 and sort=createdAt covers all items without duplicates.
    const page1 = await human<RetainedPage>("/api/retained-chats?limit=1&sort=createdAt&sourceKind=workspace");
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await human<RetainedPage>(
      `/api/retained-chats?limit=1&sort=createdAt&sourceKind=workspace&cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]!.id).not.toBe(page1.items[0]!.id);
    expect([page1.items[0]!.id, page2.items[0]!.id].sort()).toEqual(
      [alphaChat.config.id, betaChat.config.id].sort(),
    );

    // Mismatched cursor sort returns 400.
    const badSortCursor = await humanResponse(
      `/api/retained-chats?limit=1&sort=deletedAt&cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(badSortCursor.status).toBe(400);
    await badSortCursor.body?.cancel();

    // 3. Source-kind/scope filters and recursive privacy.
    const hostOnly = await human<RetainedPage>("/api/retained-chats?sourceKind=execution_host");
    expect(hostOnly.items.map((item) => item.id)).toEqual([hostChat.config.id]);

    const allPublic = await human<RetainedPage>("/api/retained-chats?scope=all");
    expect(allPublic.items.map((item) => item.id)).not.toContain(privateParent.config.id);
    expect(allPublic.items.map((item) => item.id)).not.toContain(privateChild.config.id);
    expect(allPublic.items.map((item) => item.id)).not.toContain(secretWsChat.config.id);
    expect(allPublic.items.map((item) => item.id)).toContain(alphaChild.config.id);

    const allWithPrivate = await human<RetainedPage>("/api/retained-chats?scope=all&includePrivate=true");
    expect(allWithPrivate.items.map((item) => item.id)).toContain(privateParent.config.id);
    expect(allWithPrivate.items.map((item) => item.id)).toContain(privateChild.config.id);
    expect(allWithPrivate.items.map((item) => item.id)).toContain(secretWsChat.config.id);
    expect(allWithPrivate.items.find((item) => item.id === privateChild.config.id)?.isPrivate).toBe(true);
    expect(allWithPrivate.items.find((item) => item.id === secretWsChat.config.id)?.isPrivate).toBe(true);

    // 4. Detail, child chats, entries, and turns.
    const detail = await human<RetainedDetail>(`/api/retained-chats/${alphaChat.config.id}`);
    expect(detail.id).toBe(alphaChat.config.id);
    expect(detail.childChats.map((child) => child.id)).toEqual([alphaChild.config.id]);

    expect((await humanResponse(`/api/retained-chats/${privateChild.config.id}`)).status).toBe(404);
    const privateDetail = await human<RetainedDetail>(
      `/api/retained-chats/${privateChild.config.id}?includePrivate=true`,
    );
    expect(privateDetail.isPrivate).toBe(true);

    const entriesAsc = await human<RetainedEntriesPage>(
      `/api/retained-chats/${alphaChat.config.id}/entries?limit=1&order=asc`,
    );
    expect(entriesAsc.chatId).toBe(alphaChat.config.id);
    expect(entriesAsc.items).toHaveLength(1);
    expect(entriesAsc.nextCursor).toBeTruthy();
    const entriesAscPage2 = await human<RetainedEntriesPage>(
      `/api/retained-chats/${alphaChat.config.id}/entries?limit=10&order=asc&cursor=${encodeURIComponent(entriesAsc.nextCursor!)}`,
    );
    const allEntries = [...entriesAsc.items, ...entriesAscPage2.items];
    expect(allEntries.some((entry) => entry.role === "user" && entry.content?.includes("invoice_token_alpha_991"))).toBe(true);

    const userOnlyEntries = await human<RetainedEntriesPage>(
      `/api/retained-chats/${alphaChat.config.id}/entries?role=user`,
    );
    expect(userOnlyEntries.items.length).toBeGreaterThanOrEqual(1);
    expect(userOnlyEntries.items.every((entry) => entry.kind === "message" && entry.role === "user")).toBe(true);

    const conflictingKindRole = await human<RetainedEntriesPage>(
      `/api/retained-chats/${alphaChat.config.id}/entries?kind=tool&role=user`,
    );
    expect(conflictingKindRole.items).toEqual([]);

    const secondFloor = new Date(Math.floor(Date.parse(retainedAlpha.deletedAt) / 1000) * 1000)
      .toISOString()
      .replace(".000Z", "Z");
    const fromSecondFloor = await human<RetainedPage>(
      `/api/retained-chats?workspaceId=${alpha.id}&from=${encodeURIComponent(secondFloor)}`,
    );
    expect(fromSecondFloor.items.map((item) => item.id)).toContain(alphaChat.config.id);
    const untilSecondFloor = await human<RetainedPage>(
      `/api/retained-chats?workspaceId=${alpha.id}&until=${encodeURIComponent(secondFloor)}`,
    );
    expect(untilSecondFloor.items.map((item) => item.id)).not.toContain(alphaChat.config.id);

    const badOrderCursor = await humanResponse(
      `/api/retained-chats/${alphaChat.config.id}/entries?order=desc&cursor=${encodeURIComponent(entriesAsc.nextCursor!)}`,
    );
    expect(badOrderCursor.status).toBe(400);
    await badOrderCursor.body?.cancel();

    const badSequenceWindow = await humanResponse(
      `/api/retained-chats/${alphaChat.config.id}/entries?fromSequence=5&toSequence=2`,
    );
    expect(badSequenceWindow.status).toBe(400);
    await badSequenceWindow.body?.cancel();

    const turns = await human<RetainedTurnsPage>(`/api/retained-chats/${alphaChat.config.id}/turns`);
    expect(turns.chatId).toBe(alphaChat.config.id);
    expect(turns.items.length).toBeGreaterThanOrEqual(1);
    expect(turns.items[0]!.outcome).toBe("completed");

    // 5. Search across titles & messages with privacy filtering and snippets.
    const messageSearch = await human<RetainedSearchPage>(
      "/api/retained-chats/search?q=INVOICE_TOKEN_ALPHA_991&in=messages&role=user",
    );
    expect(messageSearch.items).toHaveLength(1);
    expect(messageSearch.items[0]).toMatchObject({
      chatId: alphaChat.config.id,
      matchKind: "message",
      role: "user",
    });
    expect(messageSearch.items[0]!.snippet).toContain("invoice_token_alpha_991");

    const titleSearch = await human<RetainedSearchPage>(
      "/api/retained-chats/search?q=Quarterly+Billing&in=title",
    );
    expect(titleSearch.items).toHaveLength(1);
    expect(titleSearch.items[0]).toMatchObject({
      chatId: alphaChat.config.id,
      matchKind: "title",
      entryId: null,
    });

    const searchFromSecondFloor = await human<RetainedSearchPage>(
      `/api/retained-chats/search?q=Quarterly+Billing&in=title&from=${encodeURIComponent(secondFloor)}`,
    );
    expect(searchFromSecondFloor.items.map((item) => item.chatId)).toEqual([alphaChat.config.id]);
    const searchUntilSecondFloor = await human<RetainedSearchPage>(
      `/api/retained-chats/search?q=Quarterly+Billing&in=title&until=${encodeURIComponent(secondFloor)}`,
    );
    expect(searchUntilSecondFloor.items).toEqual([]);

    const hiddenSecretSearch = await human<RetainedSearchPage>(
      "/api/retained-chats/search?q=child_secret_phrase_777",
    );
    expect(hiddenSecretSearch.items).toEqual([]);

    const visibleSecretSearch = await human<RetainedSearchPage>(
      "/api/retained-chats/search?q=child_secret_phrase_777&includePrivate=true",
    );
    expect(visibleSecretSearch.items.length).toBeGreaterThanOrEqual(1);
    expect(visibleSecretSearch.items.every(
      (item) => item.chatId === privateChild.config.id && item.isPrivate,
    )).toBe(true);

    // 6. Workspace-scoped control grant can only access retained chats in its workspace.
    const wsCredential = await human<{ token: string }>("/api/control/credentials", "POST", {
      name: "Alpha retained reader",
      grant: { level: "workspace", workspaceId: alpha.id },
    }, 201);
    await mcpClient.connect(new StreamableHTTPClientTransport(new URL("/mcp", application.baseUrl), {
      requestInit: { headers: { authorization: `Bearer ${wsCredential.token}` } },
      fetch: (input, options) => fetch(input, { ...options, signal: operationSignal(options?.signal) }),
    }), { timeout: OPERATION_TIMEOUT_MS });

    async function callMcp<T>(name: string, args: Record<string, unknown>): Promise<T> {
      const result = await mcpClient.callTool({ name, arguments: args }, undefined, { timeout: OPERATION_TIMEOUT_MS });
      const content = result.content as Array<{ type: string; text?: string }>;
      const text = content.find((entry) => entry.type === "text")?.text;
      if (!text || result.isError) throw new Error(`MCP ${name} failed: ${text ?? "no text"}`);
      return JSON.parse(text) as T;
    }

    const ops = await callMcp<{ operations: Array<[string, string, string]> }>("clanky_list_operations", {});
    const opIds = ops.operations.map((row) => row[0]);
    expect(opIds).toContain("GET /api/retained-chats");
    expect(opIds).toContain("GET /api/retained-chats/search");
    expect(opIds).toContain("GET /api/retained-chats/:id");

    const wsList = await callMcp<{ data: RetainedPage }>("clanky_execute_operation", {
      operationId: "GET /api/retained-chats",
      parameters: [],
      query: [{ name: "scope", value: "all" }],
      bodyJson: null,
      bodyFile: null,
      headersFile: null,
      responseFile: null,
      confirmationDescription: null,
    });
    expect(wsList.data.items.map((item) => item.id).sort()).toEqual(
      [alphaChat.config.id, alphaChild.config.id].sort(),
    );

    const wsSearch = await callMcp<{ data: RetainedSearchPage }>("clanky_execute_operation", {
      operationId: "GET /api/retained-chats/search",
      parameters: [],
      query: [{ name: "q", value: "legacy_beta_token_404" }],
      bodyJson: null,
      bodyFile: null,
      headersFile: null,
      responseFile: null,
      confirmationDescription: null,
    });
    expect(wsSearch.data.items).toEqual([]);

    const forbiddenBetaDetail = await mcpClient.callTool({
      name: "clanky_execute_operation",
      arguments: {
        operationId: "GET /api/retained-chats/:id",
        parameters: [{ name: "id", value: betaChat.config.id }],
        query: [],
        bodyJson: null,
        bodyFile: null,
        headersFile: null,
        responseFile: null,
        confirmationDescription: null,
      },
    }, undefined, { timeout: OPERATION_TIMEOUT_MS });
    expect(forbiddenBetaDetail.isError).toBe(true);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await mcpClient.close().catch(() => {});
    await application.cleanup();
  }
});
