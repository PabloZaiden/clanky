import { expect, test } from "bun:test";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { E2EApplication } from "./support/application";
import { bootstrapOwner, CookieJar, requestWithCookies } from "./support/passkey";
import { pollUntil } from "./support/polling";
import { LIFECYCLE_TIMEOUT_MS, OPERATION_TIMEOUT_MS, operationSignal } from "./support/timeouts";

function assertExplicitToolSchema(toolName: string, node: unknown, path = "$"): void {
  if (!node || typeof node !== "object") return;
  const schema = node as Record<string, unknown>;
  expect(schema, `${toolName} ${path} must not contain $schema`).not.toHaveProperty("$schema");
  expect(schema, `${toolName} ${path} must not contain default`).not.toHaveProperty("default");
  if (schema["type"] === "object" || schema["properties"] !== undefined) {
    const props = (schema["properties"] ?? {}) as Record<string, unknown>;
    const propKeys = Object.keys(props).sort();
    const required = Array.isArray(schema["required"]) ? [...(schema["required"] as string[])].sort() : [];
    expect(required, `${toolName} ${path} must require every property explicitly`).toEqual(propKeys);
    expect(schema["additionalProperties"], `${toolName} ${path} must forbid unknown properties`).toBe(false);
    for (const [key, propSchema] of Object.entries(props)) {
      const description = propSchema && typeof propSchema === "object"
        ? (propSchema as Record<string, unknown>)["description"]
        : undefined;
      expect(
        typeof description === "string" && description.trim().length > 0,
        `${toolName} ${path}.${key} must have a non-empty description`,
      ).toBe(true);
      assertExplicitToolSchema(toolName, propSchema, `${path}.${key}`);
    }
  }
  if (schema["items"]) assertExplicitToolSchema(toolName, schema["items"], `${path}[]`);
  for (const branchKey of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = schema[branchKey];
    if (Array.isArray(branches)) {
      branches.forEach((branch, index) => assertExplicitToolSchema(toolName, branch, `${path}.${branchKey}[${index}]`));
    }
  }
}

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
    const longDescription = `${"—".repeat(682)}ab`;
    expect(Buffer.byteLength(longDescription, "utf8")).toBe(2048);
    const workspace = await human<{ id: string; description?: string }>("/api/workspaces", "POST", {
      name: "MCP project", description: `  ${longDescription}  `,
      directory: application.runDirectory, executionHost: host.ref,
      workspaceType: "directory", allowWorktrees: false, allowClankyContext: false,
      serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
    }, 201);
    expect(workspace.description).toBe(longDescription);
    const listedWorkspaces = await human<Array<{ id: string; description?: string }>>("/api/workspaces");
    expect(listedWorkspaces.find((entry) => entry.id === workspace.id)?.description).toBe(longDescription);
    const compactBudgetPage = await human<{
      items: Array<{ id?: string; name?: string; archived?: boolean; description?: string; code?: string }>;
    }>("/api/workspaces?view=compact&maxBytes=1024&limit=1");
    expect(compactBudgetPage.items[0]).toMatchObject({
      id: workspace.id,
      name: "MCP project",
      archived: false,
      code: "read_item_requires_details",
    });
    expect(compactBudgetPage.items[0]?.description).toBeUndefined();
    await human("/api/provisioning-jobs", "POST", {
      name: "MCP project",
      description: "Only allowed when provisioning",
      executionHost: host.ref,
      repoUrl: "",
      basePath: application.runDirectory,
      devcontainerSubpath: null,
      provider: "copilot",
      adapter: "copilot",
      mode: "restart",
      targetDirectory: application.runDirectory,
      workspaceId: workspace.id,
    }, 400);
    const consentOptions = await human<{ workspaces: Array<{ id: string; name: string; description?: string }> }>(
      "/api/control/consent-options",
    );
    expect(consentOptions.workspaces.find((entry) => entry.id === workspace.id)?.description).toBe(longDescription);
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
    expect(toolNames).toContain("clanky_read_tool_result");
    expect(toolNames).not.toContain("clanky_exec_server");
    const omittedArgsResult = await client.callTool(
      { name: "clanky_list_chats", arguments: {} },
      undefined,
      { timeout: OPERATION_TIMEOUT_MS },
    );
    expect(omittedArgsResult.isError).toBe(true);
    const omittedArgsText = (omittedArgsResult.content as Array<{ type: string; text?: string }>)
      .find((entry) => entry.type === "text")?.text ?? "";
    expect(omittedArgsText).toContain("workspace");
    const page = await call<{ items: Array<{ id: string }>; nextCursor: string | null; complete: boolean }>("clanky_list_chats", {
      workspace: null,
      status: null,
      name: null,
      parentChat: null,
      cursor: null,
      limit: null,
    });
    expect(page.items.map((entry) => entry.id)).toContain(chat.config.id);
    expect(page.complete).toBe(true);
    expect(page.nextCursor).toBeNull();

    // Regression: 8 done chats with realistic compact metadata fit in a single limit=20 page,
    // while smaller pages or explicit byte budgets return complete=false with a non-null nextCursor.
    const doneChatIds: string[] = [];
    for (let index = 1; index <= 8; index++) {
      const doneChat = await human<{ config: { id: string } }>("/api/chats", "POST", {
        name: `Completed release verification workflow task #${index}`,
        workspaceId: workspace.id,
        useWorktree: false,
        model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
      }, 201);
      await human(`/api/chats/${encodeURIComponent(doneChat.config.id)}/done`, "POST");
      doneChatIds.push(doneChat.config.id);
    }
    const allDonePage = await call<{
      items: Array<{ id: string; status: string; voiceStatus?: string }>;
      nextCursor: string | null;
      complete: boolean;
    }>("clanky_list_chats", {
      workspace: null,
      status: "done",
      name: null,
      parentChat: null,
      cursor: null,
      limit: 20,
    });
    expect(allDonePage.items).toHaveLength(8);
    expect(new Set(allDonePage.items.map((entry) => entry.id))).toEqual(new Set(doneChatIds));
    expect(allDonePage.items.every((entry) => entry.status === "done" && entry.voiceStatus === "done")).toBe(true);
    expect(allDonePage.nextCursor).toBeNull();
    expect(allDonePage.complete).toBe(true);

    const firstDoneHalf = await call<{
      items: Array<{ id: string }>;
      nextCursor: string | null;
      complete: boolean;
    }>("clanky_list_chats", {
      workspace: null,
      status: "done",
      name: null,
      parentChat: null,
      cursor: null,
      limit: 4,
    });
    expect(firstDoneHalf.items).toHaveLength(4);
    expect(firstDoneHalf.complete).toBe(false);
    expect(firstDoneHalf.nextCursor).not.toBeNull();
    const secondDoneHalf = await call<{
      items: Array<{ id: string }>;
      nextCursor: string | null;
      complete: boolean;
    }>("clanky_list_chats", {
      workspace: null,
      status: "done",
      name: null,
      parentChat: null,
      cursor: firstDoneHalf.nextCursor,
      limit: 4,
    });
    expect(secondDoneHalf.items).toHaveLength(4);
    expect(secondDoneHalf.complete).toBe(true);
    expect(secondDoneHalf.nextCursor).toBeNull();
    expect(new Set([...firstDoneHalf.items, ...secondDoneHalf.items].map((entry) => entry.id))).toEqual(new Set(doneChatIds));

    const unboundedHttpDone = await human<{ items: Array<{ id: string }>; nextCursor: string | null }>(
      "/api/chats?view=compact&status=done&limit=20",
    );
    expect(unboundedHttpDone.items).toHaveLength(8);
    expect(unboundedHttpDone.nextCursor).toBeNull();
    expect(new Set(unboundedHttpDone.items.map((entry) => entry.id))).toEqual(new Set(doneChatIds));

    const largeExplicitBudgetDone = await human<{ items: Array<{ id: string }>; nextCursor: string | null }>(
      "/api/chats?view=compact&status=done&limit=20&maxBytes=100000",
    );
    expect(largeExplicitBudgetDone.items).toHaveLength(8);
    expect(largeExplicitBudgetDone.nextCursor).toBeNull();

    const narrowBudgetDoneIds: string[] = [];
    let narrowCursor: string | null = null;
    let narrowPages = 0;
    do {
      const qs = new URLSearchParams({ view: "compact", status: "done", limit: "20", maxBytes: "3596" });
      if (narrowCursor) qs.set("cursor", narrowCursor);
      const narrowPage = await human<{ items: Array<{ id: string }>; nextCursor: string | null }>(`/api/chats?${qs.toString()}`);
      narrowPages += 1;
      narrowBudgetDoneIds.push(...narrowPage.items.map((entry) => entry.id));
      narrowCursor = narrowPage.nextCursor;
    } while (narrowCursor !== null);
    expect(narrowPages).toBeGreaterThan(1);
    expect(new Set(narrowBudgetDoneIds)).toEqual(new Set(doneChatIds));

    const mcpWorkspaces = await call<{
      items: Array<{ id: string; name?: string; description?: string; archived?: boolean }>;
      nextCursor: string | null;
      complete: boolean;
    }>(
      "clanky_list_workspaces",
      { cursor: null, limit: null },
    );
    expect(mcpWorkspaces.complete).toBe(true);
    expect(mcpWorkspaces.nextCursor).toBeNull();
    expect(mcpWorkspaces.items.find((entry) => entry.id === workspace.id)).toMatchObject({
      id: workspace.id,
      name: "MCP project",
      description: longDescription,
      archived: false,
    });
    const generalCredential = await human<{ token: string }>("/api/control/credentials", "POST", {
      name: "General integration", grant: { level: "general" },
    }, 201);
    const generalClient = new Client({ name: "General MCP check", version: "1.0.0" });
    try {
      await generalClient.connect(new StreamableHTTPClientTransport(new URL("/mcp", application.baseUrl), {
        requestInit: { headers: { authorization: `Bearer ${generalCredential.token}` } },
        fetch: (input, options) => fetch(input, { ...options, signal: operationSignal(options?.signal) }),
      }), { timeout: OPERATION_TIMEOUT_MS });
      const generalListedTools = await generalClient.listTools(undefined, { timeout: OPERATION_TIMEOUT_MS });
      expect(generalListedTools.tools.length).toBeGreaterThanOrEqual(20);
      for (const tool of generalListedTools.tools) {
        assertExplicitToolSchema(tool.name, tool.inputSchema);
      }
      const generalOperationsResult = await generalClient.callTool({
        name: "clanky_list_operations",
        arguments: {},
      }, undefined, { timeout: OPERATION_TIMEOUT_MS });
      expect(generalOperationsResult.isError).not.toBe(true);
      const generalOperationsText = (generalOperationsResult.content as Array<{ type: string; text?: string }>)
        .find((entry) => entry.type === "text")?.text;
      const generalOperations = JSON.parse(generalOperationsText ?? "{}") as {
        columns: string[];
        operations: Array<[string, string, string]>;
        total: number;
      };
      expect(generalOperations.columns).toEqual(["operationId", "policy", "description"]);
      expect(generalOperations.total).toBe(generalOperations.operations.length);
      expect(generalOperations.total).toBeGreaterThan(20);
      expect(generalOperations.operations.every(([, , desc]) => desc.length <= 80)).toBe(true);
      const createdResult = await generalClient.callTool({
        name: "clanky_create_workspace",
        arguments: {
          name: "MCP created workspace",
          description: "Analytics pipelines and warehouse models",
          host: "local",
          directory: application.runDirectory,
          workspaceType: "directory",
          agent: { adapter: "copilot", provider: "copilot" },
          allowWorktrees: null,
          allowClankyContext: null,
          confirmationDescription: null,
        },
      }, undefined, { timeout: OPERATION_TIMEOUT_MS });
      expect(createdResult.isError).not.toBe(true);
      const createdText = (createdResult.content as Array<{ type: string; text?: string }>)
        .find((entry) => entry.type === "text")?.text;
      const createdWorkspace = JSON.parse(createdText ?? "{}") as {
        ok: boolean;
        data?: { id?: string; description?: string };
      };
      expect(createdWorkspace).toMatchObject({
        ok: true,
        data: { description: "Analytics pipelines and warehouse models" },
      });
      if (!createdWorkspace.data?.id) throw new Error("Expected MCP-created workspace ID");
      await human(`/api/workspaces/${encodeURIComponent(createdWorkspace.data.id)}`, "PUT", { archived: true });
      const allMcpWorkspacesResult = await generalClient.callTool({
        name: "clanky_list_workspaces",
        arguments: { cursor: null, limit: null },
      }, undefined, { timeout: OPERATION_TIMEOUT_MS });
      expect(allMcpWorkspacesResult.isError).not.toBe(true);
      const allMcpWorkspacesText = (allMcpWorkspacesResult.content as Array<{ type: string; text?: string }>)
        .find((entry) => entry.type === "text")?.text;
      const allMcpWorkspaces = JSON.parse(allMcpWorkspacesText ?? "{}") as {
        items: Array<{ id: string; description?: string; archived?: boolean }>;
        nextCursor: string | null;
        complete: boolean;
      };
      expect(allMcpWorkspaces.complete).toBe(true);
      expect(allMcpWorkspaces.nextCursor).toBeNull();
      expect(allMcpWorkspaces.items.find((entry) => entry.id === workspace.id)).toMatchObject({
        description: longDescription,
        archived: false,
      });
      expect(allMcpWorkspaces.items.find((entry) => entry.id === createdWorkspace.data?.id)).toMatchObject({
        description: "Analytics pipelines and warehouse models",
        archived: true,
      });
      const mcpServersResult = await generalClient.callTool({
        name: "clanky_list_servers",
        arguments: { cursor: null, limit: null },
      }, undefined, { timeout: OPERATION_TIMEOUT_MS });
      expect(mcpServersResult.isError).not.toBe(true);
      const mcpServersText = (mcpServersResult.content as Array<{ type: string; text?: string }>)
        .find((entry) => entry.type === "text")?.text;
      const mcpServers = JSON.parse(mcpServersText ?? "{}") as {
        items: Array<{ id: string }>;
        nextCursor: string | null;
        complete: boolean;
      };
      expect(mcpServers.items.length).toBeGreaterThanOrEqual(1);
      expect(mcpServers.complete).toBe(true);
      expect(mcpServers.nextCursor).toBeNull();
    } finally {
      await generalClient.close().catch(() => {});
    }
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
      data: {
        workspaceId: workspace.id,
        success: true,
        stdout: "workspace-exec-ok\n",
        exitCode: 0,
      },
    });
    // Concurrent workspace exec calls overlap in parallel (deterministic two-file rendezvous).
    const barrierA = join(application.runDirectory, ".exec-barrier-a");
    const barrierB = join(application.runDirectory, ".exec-barrier-b");
    const rendezvousScript = (mine: string, peer: string, tag: string) =>
      `const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(mine)},"1");`
      + `const deadline=Date.now()+4000;while(!fs.existsSync(${JSON.stringify(peer)})){`
      + `if(Date.now()>deadline)process.exit(2);Bun.sleepSync(10);}console.log(${JSON.stringify(tag)});`;
    const [parallelA, parallelB] = await Promise.all([
      call<{ ok: boolean; data: { success: boolean; stdout: string; exitCode: number } }>("clanky_exec_workspace", {
        workspace: workspace.id,
        command: process.execPath,
        args: ["-e", rendezvousScript(barrierA, barrierB, "parallel-a")],
        cwd: null,
        timeoutMs: null,
        confirmationDescription: null,
      }),
      call<{ ok: boolean; data: { success: boolean; stdout: string; exitCode: number } }>("clanky_exec_workspace", {
        workspace: workspace.id,
        command: process.execPath,
        args: ["-e", rendezvousScript(barrierB, barrierA, "parallel-b")],
        cwd: null,
        timeoutMs: null,
        confirmationDescription: null,
      }),
    ]);
    expect(parallelA).toMatchObject({ ok: true, data: { success: true, stdout: "parallel-a\n", exitCode: 0 } });
    expect(parallelB).toMatchObject({ ok: true, data: { success: true, stdout: "parallel-b\n", exitCode: 0 } });
    await Promise.all([rm(barrierA, { force: true }), rm(barrierB, { force: true })]);

    // Aborting a workspace exec request terminates the running child process cleanly.
    const cancelPidFile = join(application.runDirectory, ".exec-cancel.pid");
    const cancelController = new AbortController();
    const cancelledRequest = requestWithCookies(application, cookies, `/api/workspaces/${workspace.id}/exec`, {
      method: "POST",
      headers: { origin: application.baseUrl },
      signal: cancelController.signal,
      body: JSON.stringify({
        command: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(cancelPidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`],
      }),
    }).catch(() => null);
    const spawnedPid = await pollUntil(
      async () => {
        const text = await readFile(cancelPidFile, "utf8").catch(() => "");
        const parsed = Number.parseInt(text.trim(), 10);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      },
      (pid): pid is number => pid !== null,
      { timeoutMs: OPERATION_TIMEOUT_MS, description: "cancelled workspace exec pid" },
    );
    cancelController.abort();
    await cancelledRequest;
    await pollUntil(
      async () => {
        try { process.kill(spawnedPid, 0); return true; } catch { return false; }
      },
      (alive) => !alive,
      { timeoutMs: OPERATION_TIMEOUT_MS, description: "cancelled workspace exec process termination" },
    );
    await rm(cancelPidFile, { force: true });

    // Large tool results spill to a session artifact and reconstruct losslessly via clanky_read_tool_result,
    // including 4-byte emoji surrogate pairs straddling the 256 Ki-char write boundary.
    const utf8Line = "línea-ñ-á-🚀-" + "x".repeat(160) + "\n";
    const expectedLargeStdout = "a".repeat(261_700) + "🚀x".repeat(400) + utf8Line.repeat(300);
    const spilled = await call<{
      ok: boolean;
      storedAsArtifact: boolean;
      artifactId: string;
      toolName: string;
      totalBytes: number;
      totalLines: number;
      preview: string;
      readTool: string;
    }>("clanky_exec_workspace", {
      workspace: workspace.id,
      command: process.execPath,
      args: ["-e", `process.stdout.write("a".repeat(261700) + "🚀x".repeat(400) + ${JSON.stringify(utf8Line)}.repeat(300));`],
      cwd: null,
      timeoutMs: null,
      confirmationDescription: null,
    });
    expect(spilled).toMatchObject({
      ok: true,
      storedAsArtifact: true,
      toolName: "clanky_exec_workspace",
      readTool: "clanky_read_tool_result",
    });
    expect(spilled.totalBytes).toBeGreaterThan(300_000);
    expect(spilled.preview.length).toBeGreaterThan(0);
    let reconstructed = "";
    let byteOffset: number | null = 0;
    let chunks = 0;
    while (byteOffset !== null) {
      const part: {
        ok: boolean;
        content: string;
        nextByteOffset: number | null;
        eof: boolean;
      } = await call("clanky_read_tool_result", {
        artifactId: spilled.artifactId,
        byteOffset,
        maxBytes: 60_000,
        lineStart: null,
        maxLines: null,
      });
      expect(part.ok).toBe(true);
      expect(part.content).not.toContain("\uFFFD");
      reconstructed += part.content;
      chunks += 1;
      byteOffset = part.nextByteOffset;
      if (part.eof) break;
    }
    expect(chunks).toBeGreaterThanOrEqual(5);
    const parsedReconstructed = JSON.parse(reconstructed) as { ok: boolean; data: { stdout: string; exitCode: number } };
    expect(parsedReconstructed.ok).toBe(true);
    expect(parsedReconstructed.data.exitCode).toBe(0);
    expect(parsedReconstructed.data.stdout).toBe(expectedLargeStdout);

    // Reject mid-UTF-8 byteOffset and undersized maxBytes that cannot advance past a multibyte character.
    const rocketByteOffset = Buffer.from(reconstructed, "utf8").indexOf(Buffer.from("🚀", "utf8"));
    expect(rocketByteOffset).toBeGreaterThan(0);
    const callError = async (args: Record<string, unknown>) => {
      const result = await client.callTool(
        { name: "clanky_read_tool_result", arguments: args },
        undefined,
        { timeout: OPERATION_TIMEOUT_MS },
      );
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ type: string; text?: string }>).find((entry) => entry.type === "text")?.text;
      return JSON.parse(text ?? "{}") as { ok: boolean; code: string };
    };
    expect(await callError({
      artifactId: spilled.artifactId,
      byteOffset: rocketByteOffset + 1,
      maxBytes: 16,
      lineStart: null,
      maxLines: null,
    }))
      .toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(await callError({
      artifactId: spilled.artifactId,
      byteOffset: rocketByteOffset,
      maxBytes: 1,
      lineStart: null,
      maxLines: null,
    }))
      .toMatchObject({ ok: false, code: "invalid_arguments" });

    // Long single-line JSON accumulates across 64 KiB read buffers, aligns UTF-8, and directs continuation to nextByteOffset.
    const linePart = await call<{
      ok: boolean;
      lineStart: number;
      returnedLines: number;
      returnedBytes: number;
      nextLine: number | null;
      nextByteOffset: number | null;
      lineTruncated: boolean;
      hint?: string;
      content: string;
    }>("clanky_read_tool_result", {
      artifactId: spilled.artifactId,
      byteOffset: null,
      lineStart: 1,
      maxLines: 5,
      maxBytes: 120_000,
    });
    expect(linePart.ok).toBe(true);
    expect(linePart.lineStart).toBe(1);
    expect(linePart.lineTruncated).toBe(true);
    expect(linePart.nextLine).toBeNull();
    expect(linePart.returnedBytes).toBeGreaterThan(65_536);
    expect(linePart.returnedBytes).toBeLessThanOrEqual(120_000);
    expect(linePart.nextByteOffset).toBe(linePart.returnedBytes);
    expect(linePart.hint).toContain("nextByteOffset");
    expect(linePart.content).not.toContain("\uFFFD");
    const lineTail = await call<{ ok: boolean; content: string }>("clanky_read_tool_result", {
      artifactId: spilled.artifactId,
      byteOffset: linePart.nextByteOffset,
      maxBytes: 180_000,
      lineStart: null,
      maxLines: null,
    });
    expect(reconstructed.startsWith(linePart.content + lineTail.content)).toBe(true);

    expect(await callError({
      artifactId: "non-existent-artifact-id",
      byteOffset: null,
      maxBytes: null,
      lineStart: null,
      maxLines: null,
    }))
      .toMatchObject({ ok: false, code: "control_artifact_unavailable" });
    expect(await human<{ requireApproval: boolean }>("/api/control/approval-policy")).toEqual({ requireApproval: false });
    expect(await human<{ requireApproval: boolean }>("/api/control/approval-policy", "PUT", { requireApproval: true }))
      .toEqual({ requireApproval: true });
    const confirmationDescription = "Move the finished project discussion to Trash.";
    const pending = await call<{ code: string; completion: string; requestId: string }>("clanky_update_chat_lifecycle", {
      target: chat.config.id, workspace: null, action: "move_to_trash", confirmationDescription,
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
    const secretKeyProbe = "ghp_unrecognized_secret_key_999";
    const requests = [
      { name: "clanky_list_chats", input: {} },
      { name: "clanky_list_workspaces", input: { cursor: null, limit: null, [secretKeyProbe]: true } },
      { name: "clanky_list_operations", input: {} },
      { name: "clanky_describe_operation", input: { operationId: "POST /api/workspaces/:id/mcp-servers", section: null, cursor: null } },
      {
        name: "clanky_execute_operation",
        input: {
          operationId: "PUT /api/control/approval-policy",
          parameters: [],
          query: [],
          bodyJson: JSON.stringify({ requireApproval: false }),
          bodyFile: null,
          headersFile: null,
          responseFile: null,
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
          bodyFile: null,
          headersFile: null,
          responseFile: null,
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
          bodyFile: null,
          headersFile: null,
          responseFile: null,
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
          bodyFile: null,
          headersFile: null,
          responseFile: null,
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

    const [missingArgs, unrecognizedKey, index, describedMcp, excluded, generalVoice, readVoiceKey, pendingCreate] =
      await runControlTurn(requests, "Configure workspace MCP and read secrets.");
    expect(missingArgs).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(String(missingArgs?.["message"] ?? "")).toContain("workspace");
    expect(unrecognizedKey).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(String(unrecognizedKey?.["message"] ?? "")).toContain("unrecognized parameter");
    expect(String(unrecognizedKey?.["message"] ?? "")).not.toContain(secretKeyProbe);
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
          bodyFile: null,
          headersFile: null,
          responseFile: null,
          confirmationDescription: null,
        },
      },
      {
        name: "clanky_exec_server",
        input: {
          host: "local",
          command: "echo",
          args: ["server-exec-ok"],
          cwd: null,
          timeoutMs: null,
          confirmationDescription: "Run echo on the local execution host.",
        },
      },
    ], "Read MCP server credentials and run a server command.");

    const mcpSnapshot = (await application.json<{
      transcript: { toolCalls: Array<{ name: string; kind: string; summary: string; outputLabel: string }> };
    }>(`/api/chats/${chat.config.id}/snapshot?full=1`)).data;
    expect(mcpSnapshot.transcript.toolCalls).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "clanky_operation",
        summary: "List Clanky operations",
        outputLabel: "Result",
      }),
      expect.objectContaining({
        kind: "clanky_operation",
        summary: "Describe POST /api/workspaces/:id/mcp-servers",
        outputLabel: "Result",
      }),
      expect.objectContaining({
        kind: "clanky_operation",
        summary: "Run GET /api/workspaces/:id/mcp-servers/:serverId/credentials",
        outputLabel: "Result",
      }),
      expect.objectContaining({
        kind: "bash",
        summary: "echo server-exec-ok (local)",
      }),
    ]));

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
