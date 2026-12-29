import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { pollUntil } from "./support/polling";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";

interface ChatSummary {
  config: {
    id: string;
    scope?: string;
    parentChatId?: string;
  };
  state: {
    status: string;
  };
}

interface SubagentListResponse {
  childChats?: Array<{
    id: string;
    workspaceName?: string;
    executionHostName?: string;
  }>;
}

test("parent-linked subagent chats stay out of standalone listings, appear in parent Activity, and couple lifecycle to the parent and target workspace", async () => {
  const application = await E2EApplication.create();
  try {
    await application.start();

    const host = (await application.json<Array<{ nodeId?: string; ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");
    const hostKind = host.ref["kind"]!;
    const hostId = host.ref["nodeId"] ?? host.nodeId ?? host.ref["id"]!;

    const dirA = join(application.runDirectory, "workspace-a");
    const dirB = join(application.runDirectory, "workspace-b");
    const dirHost = join(application.runDirectory, "direct-host");
    await Promise.all([
      mkdir(dirA, { recursive: true }),
      mkdir(dirB, { recursive: true }),
      mkdir(dirHost, { recursive: true }),
    ]);

    const createWorkspace = async (name: string, directory: string, allowClankyContext: boolean) =>
      (await application.json<{ id: string; name: string }>("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({
          name, directory, executionHost: host.ref, workspaceType: "directory",
          allowWorktrees: false, allowClankyContext,
          serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
        }),
      }, 201)).data;
    const workspaceA = await createWorkspace("Parent Workspace", dirA, true);
    const workspaceB = await createWorkspace("Delegated Workspace", dirB, false);

    const model = (await application.json<Array<{ connected: boolean; providerID: string; modelID: string }>>(
      `/api/models?workspaceId=${workspaceA.id}`,
    )).data.find((entry) => entry.connected && entry.providerID === "copilot");
    if (!model) throw new Error("Deterministic Copilot model unavailable");
    const modelConfig = { providerID: model.providerID, modelID: model.modelID, variant: "" };

    // Missing parent chat is rejected with 404.
    const invalidParentResponse = await application.request("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Orphan child",
        workspaceId: workspaceA.id,
        parentChatId: "00000000-0000-0000-0000-000000000000",
        useWorktree: false,
        model: modelConfig,
      }),
    });
    expect(invalidParentResponse.status).toBe(404);
    await invalidParentResponse.body?.cancel().catch(() => {});

    const createChat = async (name: string, workspaceId: string, parentChatId?: string) =>
      (await application.json<ChatSummary>("/api/chats", {
        method: "POST",
        body: JSON.stringify({ name, workspaceId, parentChatId, useWorktree: false, model: modelConfig }),
      }, 201)).data;
    const parent = await createChat("Release coordinator", workspaceA.id);

    // Spawn a cross-workspace child chat via REST API and a direct-host child chat via execution-hosts API.
    const childB = await createChat("Build helper in B", workspaceB.id, parent.config.id);
    expect(childB.config.scope).toBe("subagent");
    expect(childB.config.parentChatId).toBe(parent.config.id);

    const directHostChild = (await application.json<ChatSummary>(
      `/api/execution-hosts/${encodeURIComponent(hostKind)}/${encodeURIComponent(hostId)}/chats`,
      {
        method: "POST",
        body: JSON.stringify({
          name: "Host helper",
          adapter: "copilot",
          directory: dirHost,
          parentChatId: parent.config.id,
          model: modelConfig,
        }),
      },
      201,
    )).data;
    expect(directHostChild.config.scope).toBe("subagent");
    expect(directHostChild.config.parentChatId).toBe(parent.config.id);

    // Spawn a same-workspace child via native clanky_create_chat (parentChat: "current"),
    // reject open: true with parentChat, and list children via clanky_list_chats (parentChat: "current").
    const controlBatch = [
      {
        name: "clanky_create_chat",
        input: {
          name: "Invalid open child",
          workspace: workspaceA.id,
          host: null,
          parentChat: "current",
          adapter: null,
          directory: null,
          model: null,
          useWorktree: null,
          baseBranch: null,
          repositoryBases: null,
          agentConfig: null,
          startWithPlan: false,
          initialMessage: null,
          open: true,
          confirmationDescription: null,
          afterCreationDescription: null,
        },
      },
      {
        name: "clanky_create_chat",
        input: {
          name: "Local helper in A",
          workspace: workspaceA.id,
          host: null,
          parentChat: "current",
          adapter: null,
          directory: null,
          model: null,
          useWorktree: false,
          baseBranch: null,
          repositoryBases: null,
          agentConfig: null,
          startWithPlan: false,
          initialMessage: null,
          open: false,
          confirmationDescription: null,
          afterCreationDescription: null,
        },
      },
      {
        name: "clanky_list_chats",
        input: {
          workspace: null,
          status: null,
          name: null,
          parentChat: "current",
          cursor: null,
          limit: null,
        },
      },
      {
        name: "clanky_list_chats",
        input: {
          workspace: null,
          status: null,
          name: null,
          parentChat: null,
          cursor: null,
          limit: null,
        },
      },
      {
        name: "clanky_read_chat",
        input: {
          target: childB.config.id,
          workspace: null,
          range: "latest",
          cursor: null,
          limit: null,
        },
      },
      {
        name: "clanky_list_workspaces",
        input: { cursor: null, limit: null },
      },
      {
        name: "clanky_list_servers",
        input: { cursor: null, limit: null },
      },
    ];
    await application.json(`/api/chats/${parent.config.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        message: `Spawn subagent chat\nControl request: ${JSON.stringify(controlBatch)}`,
      }),
    });
    type Reply = { id: string; role: string; content: string };
    type ToolCallSummaryItem = { id: string; name: string; kind: string; summary: string; outputLabel: string };
    const controlTurn = await pollUntil(
      async (signal) => {
        const current = (await application.json<ChatSummary>(`/api/chats/${parent.config.id}`, { signal })).data;
        if (current.state.status === "failed" || current.state.status === "stopped") {
          throw new Error(`Parent control turn ${current.state.status}`);
        }
        if (current.state.status !== "idle") return { status: current.state.status };
        const snap = (await application.json<{ transcript: { messages: Reply[]; toolCalls: ToolCallSummaryItem[] } }>(
          `/api/chats/${parent.config.id}/snapshot?full=1`,
          { signal },
        )).data;
        return {
          status: current.state.status,
          reply: snap.transcript.messages.findLast((message) => message.role === "assistant"),
          toolCalls: snap.transcript.toolCalls,
        };
      },
      (value) => value.reply !== undefined,
      { description: "parent control turn", timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: (v) => v.status },
    );
    expect(controlTurn.reply?.content.startsWith("Control results: ")).toBe(true);
    const rawControlResults = JSON.parse(
      controlTurn.reply!.content.slice("Control results: ".length),
    ) as Array<string | Record<string, unknown>>;
    const [openRejected, createdViaTool, listedChildren] = rawControlResults.map((entry) => {
      if (typeof entry === "string") return JSON.parse(entry) as Record<string, unknown>;
      if (typeof entry["textResultForLlm"] === "string") return JSON.parse(entry["textResultForLlm"]) as Record<string, unknown>;
      return entry;
    });
    expect(openRejected).toMatchObject({ ok: false });
    expect(createdViaTool).toMatchObject({ ok: true });
    const childAId = (createdViaTool?.["data"] as { id?: string } | undefined)?.id;
    expect(typeof childAId).toBe("string");
    const toolListedIds = ((listedChildren?.["items"] as Array<{ id: string }>) ?? []).map((item) => item.id);
    expect(toolListedIds).toEqual(expect.arrayContaining([childB.config.id, directHostChild.config.id, childAId!]));

    // Known Clanky tools receive semantic kinds and human-readable, UUID-free summaries.
    const toolCallSummaries = controlTurn.toolCalls ?? [];
    expect(toolCallSummaries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "subagent",
        summary: "Subagent: Local helper in A",
      }),
      expect.objectContaining({
        kind: "subagent",
        summary: "List subagent chats",
      }),
      expect.objectContaining({
        kind: "clanky_chat",
        summary: "List chats",
        outputLabel: "Result",
      }),
      expect.objectContaining({
        kind: "clanky_chat",
        summary: 'Read chat "Build helper in B"',
        outputLabel: "Result",
      }),
      expect.objectContaining({
        kind: "clanky_workspace",
        summary: "List workspaces",
        outputLabel: "Result",
      }),
      expect.objectContaining({
        kind: "clanky_server",
        summary: "List hosts",
        outputLabel: "Result",
      }),
    ]));
    for (const summaryItem of toolCallSummaries) {
      expect(summaryItem.summary).not.toContain(childB.config.id);
      expect(summaryItem.summary).not.toContain(workspaceA.id);
    }

    // Default chat listings and compact reads exclude all subagent chats.
    const defaultChats = (await application.json<ChatSummary[]>("/api/chats")).data;
    expect(defaultChats.map((chat) => chat.config.id)).toEqual([parent.config.id]);

    const workspaceBChats = (await application.json<ChatSummary[]>(`/api/chats?workspaceId=${workspaceB.id}`)).data;
    expect(workspaceBChats).toEqual([]);

    const compactDefault = (await application.json<{ items: Array<{ id: string }> }>("/api/chats?view=compact")).data;
    expect(compactDefault.items.map((item) => item.id)).toEqual([parent.config.id]);

    // Explicit parentChatId queries return the dependent children.
    const explicitChildren = (await application.json<ChatSummary[]>(`/api/chats?parentChatId=${parent.config.id}`)).data;
    expect(explicitChildren.map((chat) => chat.config.id)).toEqual(
      expect.arrayContaining([childB.config.id, directHostChild.config.id, childAId!]),
    );
    const compactChildren = (await application.json<{ items: Array<{ id: string; parentChatId?: string }> }>(
      `/api/chats?view=compact&parentChatId=${parent.config.id}`,
    )).data;
    expect(compactChildren.items.map((item) => item.id)).toEqual(
      expect.arrayContaining([childB.config.id, directHostChild.config.id, childAId!]),
    );
    expect(compactChildren.items.every((item) => item.parentChatId === parent.config.id)).toBe(true);

    // Parent Activity endpoint exposes childChats enriched with workspace/host names.
    const subagentsBefore = (await application.json<SubagentListResponse>(
      `/api/chats/${parent.config.id}/subagents`,
    )).data;
    expect(subagentsBefore.childChats?.map((child) => ({ id: child.id, workspaceName: child.workspaceName }))).toEqual(
      expect.arrayContaining([
        { id: childB.config.id, workspaceName: "Delegated Workspace" },
        { id: childAId!, workspaceName: "Parent Workspace" },
      ]),
    );
    expect(subagentsBefore.childChats?.some((child) => child.id === directHostChild.config.id && Boolean(child.executionHostName))).toBe(true);

    const expectChatMissing = async (id: string) => {
      const response = await application.request(`/api/chats/${id}`);
      expect(response.status, id).toBe(404);
      await response.body?.cancel();
    };

    // Deleting Workspace B cleans up and deletes its child chat without affecting the parent.
    await application.json(`/api/workspaces/${workspaceB.id}`, { method: "DELETE" });
    await expectChatMissing(childB.config.id);

    const subagentsAfterWorkspaceDelete = (await application.json<SubagentListResponse>(
      `/api/chats/${parent.config.id}/subagents`,
    )).data;
    expect(subagentsAfterWorkspaceDelete.childChats?.map((child) => child.id)).not.toContain(childB.config.id);
    expect(subagentsAfterWorkspaceDelete.childChats?.map((child) => child.id)).toEqual(
      expect.arrayContaining([childAId!, directHostChild.config.id]),
    );

    const holdFile = join(application.runDirectory, "never-created-release.txt");
    const holdTurn = async (id: string, label: string) => {
      await application.json(`/api/chats/${id}/messages`, {
        method: "POST",
        body: JSON.stringify({ message: `${label} [wait-for-file:${holdFile}]` }),
      });
      await pollUntil(
        async (signal) => (await application.json<ChatSummary>(`/api/chats/${id}`, { signal })).data.state.status,
        (status) => status === "streaming" || status === "waiting",
        { description: `active turn in ${id}`, timeoutMs: LIFECYCLE_TIMEOUT_MS },
      );
    };
    await holdTurn(childAId!, "Hold work");
    await holdTurn(parent.config.id, "Hold work");

    // Interrupting the parent alone does NOT stop childA.
    const interrupted = await application.json<ChatSummary>(`/api/chats/${parent.config.id}/interrupt`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(["idle", "stopped"]).toContain(interrupted.data.state.status);
    const childAStillActive = (await application.json<ChatSummary>(`/api/chats/${childAId!}`)).data;
    expect(["streaming", "waiting"]).toContain(childAStillActive.state.status);

    // Marking the parent done interrupts active child chats.
    await application.json(`/api/chats/${parent.config.id}/done`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    await pollUntil(
      async (signal) => (await application.json<ChatSummary>(`/api/chats/${childAId!}`, { signal })).data.state.status,
      (status) => status === "idle" || status === "stopped",
      { description: "childA stopped after parent marked done", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );

    // Moving the parent to Trash cascades to descendants without creating independent Trash items.
    await application.json(`/api/chats/${parent.config.id}`, { method: "DELETE" });
    await expectChatMissing(childAId!);

    const trashPage = (await application.json<{ items: Array<{ id: string }> }>("/api/trash")).data;
    expect(trashPage.items.map((item) => item.id)).toEqual([parent.config.id]);

    // Trashed standalone chats expose a read-only Trash snapshot while staying unavailable via ordinary chat reads.
    const trashedSnapshotRes = await application.request(`/api/trash/${parent.config.id}/snapshot`);
    expect(trashedSnapshotRes.status).toBe(200);
    const trashedEtag = trashedSnapshotRes.headers.get("ETag");
    expect(trashedEtag).toBeTruthy();
    const trashedSnapshot = await trashedSnapshotRes.json() as {
      config: { id: string; name: string };
      origin: string;
      deletedAt: string;
      expiresAt: string;
      transcript: { messages: Array<{ id: string }> };
    };
    expect(trashedSnapshot.config.id).toBe(parent.config.id);
    expect(trashedSnapshot.origin).toBeTruthy();
    expect(trashedSnapshot.deletedAt).toBeTruthy();
    expect(trashedSnapshot.expiresAt).toBeTruthy();
    expect(Array.isArray(trashedSnapshot.transcript.messages)).toBe(true);
    const trashedNotModified = await application.request(`/api/trash/${parent.config.id}/snapshot`, {
      headers: { "If-None-Match": trashedEtag! },
    });
    expect(trashedNotModified.status).toBe(304);
    await trashedNotModified.body?.cancel().catch(() => {});
    const ordinarySnapshotWhileTrashed = await application.request(`/api/chats/${parent.config.id}/snapshot`);
    expect(ordinarySnapshotWhileTrashed.status).toBe(404);
    await ordinarySnapshotWhileTrashed.body?.cancel().catch(() => {});
    const trashedChildSnapshot = await application.request(`/api/trash/${childAId!}/snapshot`);
    expect(trashedChildSnapshot.status).toBe(404);
    await trashedChildSnapshot.body?.cancel().catch(() => {});

    // Creating a subagent chat under a trashed parent is rejected.
    const trashedParentSpawn = await application.request("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        workspaceId: workspaceA.id,
        name: "Should Not Publish Under Trashed Parent",
        parentChatId: parent.config.id,
        model: modelConfig,
        useWorktree: false,
      }),
    });
    expect(trashedParentSpawn.status).toBe(404);
    await trashedParentSpawn.body?.cancel().catch(() => {});

    // Restoring the parent from Trash restores its descendants too.
    await application.json(`/api/trash/${parent.config.id}/restore`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const trashedSnapshotAfterRestore = await application.request(`/api/trash/${parent.config.id}/snapshot`);
    expect(trashedSnapshotAfterRestore.status).toBe(404);
    await trashedSnapshotAfterRestore.body?.cancel().catch(() => {});
    const restoredChild = (await application.json<ChatSummary>(`/api/chats/${childAId!}`)).data;
    expect(restoredChild.config.parentChatId).toBe(parent.config.id);
    const restoredSubagents = (await application.json<SubagentListResponse>(
      `/api/chats/${parent.config.id}/subagents`,
    )).data;
    expect(restoredSubagents.childChats?.map((child) => child.id)).toEqual(
      expect.arrayContaining([childAId!, directHostChild.config.id]),
    );

    // Direct DELETE on a subagent chat permanently removes it without adding it to Trash.
    await application.json(`/api/chats/${directHostChild.config.id}`, { method: "DELETE" });
    await expectChatMissing(directHostChild.config.id);
    const trashAfterChildDelete = (await application.json<{ items: Array<{ id: string }> }>("/api/trash")).data;
    expect(trashAfterChildDelete.items).toEqual([]);

    // Moving parent to Trash and purging permanently deletes both parent and remaining descendants.
    await application.json(`/api/chats/${parent.config.id}`, { method: "DELETE" });
    await application.json(`/api/trash/${parent.config.id}`, { method: "DELETE" });
    await expectChatMissing(childAId!);
    expect((await application.json<{ items: Array<{ id: string }> }>("/api/trash")).data.items).toEqual([]);

    // Deleting a parent's workspace cleans up active cross-workspace child chats too.
    const workspaceC = await createWorkspace("Transient Parent Workspace", dirB, false);
    const parentInC = await createChat("Parent In Transient Workspace", workspaceC.id);
    const crossWorkspaceChild = await createChat("Cross Workspace Active Child", workspaceA.id, parentInC.config.id);
    await holdTurn(crossWorkspaceChild.config.id, "Hold cross-workspace work");
    await application.json(`/api/workspaces/${workspaceC.id}`, { method: "DELETE" });
    await expectChatMissing(crossWorkspaceChild.config.id);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
