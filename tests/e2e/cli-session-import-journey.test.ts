import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { E2EApplication } from "./support/application";
import {
  compiledClankyCommand,
  enrollMeshWorker,
  meshJsonRequest,
  meshNodeDiagnostics,
  runMeshCleanup,
  startMeshNode,
  stopMeshNode,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { pollUntil } from "./support/polling";
import { currentEnvironment } from "./support/process";
import {
  installExternalCodexProvider,
  installExternalNativeCopilotProvider,
} from "./support/provider";
import { LIFECYCLE_TIMEOUT_MS, MESH_OPERATION_TIMEOUT_MS } from "./support/timeouts";

interface ExecutionHost {
  ref: { kind: "local" | "mesh"; nodeId: string };
  capabilities: { cliSessionImport?: number };
}

interface Workspace {
  id: string;
}

interface ChatSummary {
  config: {
    id: string;
    name: string;
    workspaceId?: string;
    directory?: string;
    source?: {
      kind: "workspace" | "execution_host";
      adapter?: string;
    };
    model: { providerID: string };
  };
  state: {
    status: string;
    harness?: { historyRecovery?: { status: string } };
  };
}

interface ChatSnapshot {
  state: ChatSummary["state"];
  transcript: {
    messages: Array<{ role: string; content: string }>;
    toolCalls: Array<{ name: string; status: string }>;
  };
}

interface CliSessionSummary {
  sessionId: string;
  title: string;
  directory?: string;
}

interface ListCliSessionsResponse {
  sessions: CliSessionSummary[];
  nextCursor: string | null;
}

async function seedCopilotSession(
  homeDirectory: string,
  session: {
    id: string;
    directory: string;
    summary?: string;
    metadata?: Record<string, string>;
    events: Array<Record<string, unknown>>;
  },
): Promise<void> {
  const dir = join(homeDirectory, "copilot-native-sessions");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const payload = {
    id: session.id,
    directory: session.directory,
    model: "e2e-copilot-model",
    tools: [],
    mcpServerKeys: [],
    metadata: {
      ...(session.summary ? { summary: session.summary } : {}),
      ...(session.metadata ?? {}),
    },
    processing: false,
    prompt: "",
    events: session.events,
    usage: {},
  };
  await Bun.write(
    join(dir, `${encodeURIComponent(session.id)}.json`),
    JSON.stringify(payload),
  );
}

async function continueFromHistory(application: E2EApplication, chatId: string, previousAnswer: string) {
  const path = `/api/chats/${chatId}`;
  const question = "Recall the previous answer from the imported conversation.";
  await application.json(`${path}/messages`, {
    method: "POST", body: JSON.stringify({ message: question }),
  });
  const result = await pollUntil(
    async (signal) => (await application.json<ChatSnapshot>(`${path}/snapshot?full=1`, { signal })).data,
    ({ state }) => ["failed", "stopped", "blocked"].includes(state.status)
      || (state.status === "idle" && state.harness?.historyRecovery?.status === "complete"),
    {
      description: "first reply using imported history and recovery cleanup",
      timeoutMs: LIFECYCLE_TIMEOUT_MS,
      formatLastObserved: ({ state, transcript }) => JSON.stringify({
        status: state.status, recovery: state.harness?.historyRecovery?.status,
        count: transcript.messages.length, lastRole: transcript.messages.at(-1)?.role,
      }),
    },
  );
  expect(result.state.status).toBe("idle");
  expect(result.transcript.messages.at(-2)).toMatchObject({ role: "user", content: question });
  expect(result.transcript.messages.at(-1)).toMatchObject({ role: "assistant", content: `Previous answer: ${previousAnswer}` });
}

test.concurrent("discovers external CLI sessions, excludes Clanky sessions, and imports cross-provider into a workspace continuing from history", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();

    const hosts = (await application.json<ExecutionHost[]>("/api/execution-hosts")).data;
    const localHost = hosts.find((entry) => entry.ref.kind === "local");
    expect(localHost).toBeDefined();
    expect(localHost?.capabilities.cliSessionImport).toBe(1);
    const localHostId = encodeURIComponent(localHost!.ref.nodeId);

    const copilotDir = join(application.runDirectory, "copilot-project");
    const codexDir = join(application.runDirectory, "codex-project");
    await Promise.all([
      mkdir(copilotDir, { recursive: true }),
      mkdir(codexDir, { recursive: true }),
    ]);

    const codexWorkspace = (await application.json<Workspace>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Codex Target Workspace",
        directory: codexDir,
        workspaceType: "directory",
        executionHost: localHost!.ref,
        serverSettings: { agent: { adapter: "codex", provider: "codex" } },
      }),
    }, 201)).data;

    const previousAnswer = "Found it: retry backoff resets after a 429 response.";
    // Seed an external Copilot CLI session (not created by Clanky), including a tool call and a subagent event.
    await seedCopilotSession(application.homeDirectory, {
      id: "ext-copilot-session-1",
      directory: copilotDir,
      summary: "Investigate retry backoff",
      events: [
        {
          id: "evt-1",
          timestamp: "2026-04-10T10:00:00.000Z",
          parentId: null,
          type: "session.start",
          data: {},
        },
        {
          id: "evt-2",
          timestamp: "2026-04-10T10:00:01.000Z",
          parentId: null,
          type: "user.message",
          data: { messageId: "u-1", content: "Check why the webhook retries stall." },
        },
        {
          id: "evt-3",
          timestamp: "2026-04-10T10:00:02.000Z",
          parentId: null,
          type: "tool.execution_start",
          data: { toolCallId: "tc-1", toolName: "read_file", arguments: { path: "src/retry.ts" } },
        },
        {
          id: "evt-4",
          timestamp: "2026-04-10T10:00:03.000Z",
          parentId: null,
          type: "tool.execution_complete",
          data: { toolCallId: "tc-1", success: true, result: { contents: "export const maxDelay = 5000;" } },
        },
        {
          id: "evt-sub",
          timestamp: "2026-04-10T10:00:03.500Z",
          parentId: null,
          agentId: "subagent-1",
          type: "assistant.message",
          data: { messageId: "sub-a-1", content: "Internal subagent note should not be imported." },
        },
        {
          id: "evt-5",
          timestamp: "2026-04-10T10:00:04.000Z",
          parentId: null,
          type: "assistant.message",
          data: { messageId: "a-1", content: previousAnswer },
        },
      ],
    });

    // Seed a Clanky-owned Copilot session (has clanky/binding metadata) to verify exclusion.
    await seedCopilotSession(application.homeDirectory, {
      id: "clanky-owned-session-1",
      directory: copilotDir,
      summary: "Clanky owned chat",
      metadata: { "clanky/binding": JSON.stringify({ chatId: "chat-owned-1" }) },
      events: [
        {
          id: "own-1",
          timestamp: "2026-04-10T11:00:00.000Z",
          parentId: null,
          type: "user.message",
          data: { messageId: "own-u-1", content: "Owned by Clanky" },
        },
      ],
    });

    // 1. List CLI sessions on the local execution host: external session appears, Clanky session is excluded.
    const listed = (await application.json<ListCliSessionsResponse>(
      `/api/execution-hosts/local/${localHostId}/cli-sessions?provider=copilot`,
    )).data;
    expect(listed.sessions.map((entry) => entry.sessionId)).toEqual(["ext-copilot-session-1"]);
    expect(listed.sessions[0]?.title).toBe("Investigate retry backoff");
    expect(listed.sessions[0]?.directory).toBe(copilotDir);
    expect(listed.nextCursor).toBeNull();

    // 2. Direct import of a Clanky-owned session is rejected with 409.
    const rejectedOwned = await application.json<{ error: string }>("/api/chats/import-cli-session", {
      method: "POST",
      body: JSON.stringify({
        source: {
          hostKind: "local",
          hostId: localHost!.ref.nodeId,
          provider: "copilot",
          sessionId: "clanky-owned-session-1",
        },
        workspaceId: codexWorkspace.id,
        model: { providerID: "codex", modelID: "e2e-codex-model", variant: "" },
        useWorktree: false,
      }),
    }, 409);
    expect(rejectedOwned.data.error).toBe("cli_session_owned_by_clanky");

    // 3. Import the external Copilot CLI session into a Codex workspace.
    const imported = (await application.json<ChatSummary>("/api/chats/import-cli-session", {
      method: "POST",
      body: JSON.stringify({
        source: {
          hostKind: "local",
          hostId: localHost!.ref.nodeId,
          provider: "copilot",
          sessionId: "ext-copilot-session-1",
        },
        workspaceId: codexWorkspace.id,
        model: { providerID: "codex", modelID: "e2e-codex-model", variant: "" },
        useWorktree: false,
      }),
    }, 201)).data;

    expect(imported.config.workspaceId).toBe(codexWorkspace.id);
    expect(imported.config.name).toBe("Investigate retry backoff");
    expect(imported.config.model.providerID).toBe("codex");
    expect(imported.state.status).toBe("idle");
    expect(imported.state.harness?.historyRecovery?.status).toBe("pending");

    // Verify full hydrated transcript excludes subagent stream and preserves principal messages + tool calls.
    const snapshot = (await application.json<ChatSnapshot>(
      `/api/chats/${imported.config.id}/snapshot?full=1`,
    )).data;
    expect(snapshot.transcript.messages.map((m) => ({ role: m.role, content: m.content }))).toEqual([
      { role: "user", content: "Check why the webhook retries stall." },
      { role: "assistant", content: previousAnswer },
    ]);
    expect(snapshot.transcript.toolCalls).toHaveLength(1);
    expect(snapshot.transcript.toolCalls[0]?.name).toBe("read_file");
    expect(snapshot.transcript.toolCalls[0]?.status).toBe("completed");

    // 4. First follow-up prompt runs Continue-from-history on the target Codex provider and clears pending recovery.
    await continueFromHistory(application, imported.config.id, previousAnswer);

    // 5. Multi-page transcript import (>200 entries) exercises snapshot-cached read pagination end-to-end.
    const entries = Array.from({ length: 210 }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant", content: `Turn entry ${index}`,
    }));
    await seedCopilotSession(application.homeDirectory, {
      id: "ext-copilot-multipage-1",
      directory: copilotDir,
      summary: "Multi-page history import",
      events: entries.map(({ role, content }, index) => ({
        id: `mp-evt-${index}`,
        timestamp: new Date(Date.parse("2026-04-10T12:00:00.000Z") + index * 1000).toISOString(),
        parentId: null,
        type: `${role}.message`,
        data: { messageId: `mp-msg-${index}`, content },
      })),
    });

    const importedMultiPage = (await application.json<ChatSummary>("/api/chats/import-cli-session", {
      method: "POST",
      body: JSON.stringify({
        source: {
          hostKind: "local",
          hostId: localHost!.ref.nodeId,
          provider: "copilot",
          sessionId: "ext-copilot-multipage-1",
        },
        workspaceId: codexWorkspace.id,
        model: { providerID: "codex", modelID: "e2e-codex-model", variant: "" },
        useWorktree: false,
      }),
    }, 201)).data;

    const multiPageSnapshot = (await application.json<ChatSnapshot>(
      `/api/chats/${importedMultiPage.config.id}/snapshot?full=1`,
    )).data;
    expect(multiPageSnapshot.transcript.messages.map(({ role, content }) => ({ role, content }))).toEqual(entries);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("imports an external CLI session directly into a standalone execution host without a workspace and continues from history", async () => {
  const application = await E2EApplication.create();
  try {
    await installExternalCodexProvider(application.providerBinDirectory);
    await application.start();

    const hosts = (await application.json<ExecutionHost[]>("/api/execution-hosts")).data;
    const localHost = hosts.find((entry) => entry.ref.kind === "local");
    expect(localHost).toBeDefined();

    const targetDir = join(application.runDirectory, "standalone-target");
    await mkdir(targetDir, { recursive: true });

    const previousAnswer = "Host has 16 GB RAM with 6 GB available.";
    await seedCopilotSession(application.homeDirectory, {
      id: "ext-standalone-session-1",
      directory: targetDir,
      summary: "Standalone worker CLI session",
      events: [
        {
          id: "s-1",
          timestamp: "2026-04-12T09:00:00.000Z",
          parentId: null,
          type: "user.message",
          data: { messageId: "su-1", content: "Inspect memory usage on this host." },
        },
        {
          id: "s-4",
          timestamp: "2026-04-12T09:00:03.000Z",
          parentId: null,
          type: "assistant.message",
          data: { messageId: "sa-1", content: previousAnswer },
        },
      ],
    });

    // Imports directly into the standalone execution host with zero workspaces configured.
    const imported = (await application.json<ChatSummary>("/api/chats/import-cli-session", {
      method: "POST",
      body: JSON.stringify({
        source: {
          hostKind: "local",
          hostId: localHost!.ref.nodeId,
          provider: "copilot",
          sessionId: "ext-standalone-session-1",
          directory: targetDir,
        },
        executionHost: localHost!.ref,
        adapter: "codex",
        directory: targetDir,
        model: { providerID: "codex", modelID: "e2e-codex-model", variant: "" },
      }),
    }, 201)).data;

    expect(imported.config.workspaceId).toBeUndefined();
    expect(imported.config.source?.kind).toBe("execution_host");
    expect(imported.config.source?.adapter).toBe("codex");
    expect(imported.config.directory).toBe(targetDir);
    expect(imported.config.name).toBe("Standalone worker CLI session");
    expect(imported.state.status).toBe("idle");
    expect(imported.state.harness?.historyRecovery?.status).toBe("pending");

    const snapshot = (await application.json<ChatSnapshot>(
      `/api/chats/${imported.config.id}/snapshot?full=1`,
    )).data;
    expect(snapshot.transcript.messages.map((m) => ({ role: m.role, content: m.content }))).toEqual([
      { role: "user", content: "Inspect memory usage on this host." },
      { role: "assistant", content: previousAnswer },
    ]);
    await continueFromHistory(application, imported.config.id, previousAnswer);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});

test.concurrent("lists external CLI sessions on a Mesh worker and imports cross-host into a local workspace", async () => {
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "clanky-cli-import-mesh-"));
  const controllerBin = join(fixtureDirectory, "controller-bin");
  const workerBin = join(fixtureDirectory, "worker-bin");
  const controllerHome = join(fixtureDirectory, "controller-home");
  const workerHome = join(fixtureDirectory, "worker-home");
  const localProject = join(fixtureDirectory, "local-project");
  const workerProject = join(fixtureDirectory, "worker-project");
  const nodes: ManagedMeshNode[] = [];
  let failure: unknown;
  try {
    await Promise.all([
      installExternalCodexProvider(controllerBin),
      installExternalNativeCopilotProvider(workerBin),
      mkdir(controllerHome, { mode: 0o700 }),
      mkdir(workerHome, { mode: 0o700 }),
      mkdir(localProject, { mode: 0o700 }),
      mkdir(workerProject, { mode: 0o700 }),
    ]);

    // Seed an external Copilot CLI session ONLY on the Mesh worker's HOME.
    await seedCopilotSession(workerHome, {
      id: "mesh-ext-session-1",
      directory: workerProject,
      summary: "Remote worker CLI session",
      events: [
        {
          id: "m-1",
          timestamp: "2026-04-11T08:00:00.000Z",
          parentId: null,
          type: "user.message",
          data: { messageId: "mu-1", content: "Inspect remote build cache." },
        },
        {
          id: "m-2",
          timestamp: "2026-04-11T08:00:05.000Z",
          parentId: null,
          type: "assistant.message",
          data: { messageId: "ma-1", content: "Remote cache directory is 4.2 GB." },
        },
      ],
    });

    const command = await compiledClankyCommand();
    const basePath = currentEnvironment()["PATH"] ?? "";

    const startups = [
      startMeshNode({
        role: "controller",
        command,
        environment: {
          HOME: controllerHome,
          PATH: `${controllerBin}${delimiter}${basePath}`,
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
        instanceName: "cli-session-worker",
        environment: {
          HOME: workerHome,
          PATH: `${workerBin}${delimiter}${basePath}`,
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

    // Wait for Mesh worker execution host to advertise cliSessionImport: 1.
    const hosts = await pollUntil(
      async (signal) => {
        const response = await meshJsonRequest<ExecutionHost[]>(controller, "/api/execution-hosts", { signal });
        expect(response.status).toBe(200);
        return response.body;
      },
      (entries) => entries.some((entry) => entry.ref.kind === "mesh" && entry.capabilities.cliSessionImport === 1),
      {
        timeoutMs: MESH_OPERATION_TIMEOUT_MS, description: "Mesh worker cliSessionImport capability",
        formatLastObserved: (entries) => JSON.stringify(entries.map(({ ref, capabilities }) =>
          [ref.kind, capabilities.cliSessionImport])),
      },
    );
    const localHost = hosts.find((entry) => entry.ref.kind === "local")!;
    const meshHost = hosts.find((entry) => entry.ref.kind === "mesh" && entry.capabilities.cliSessionImport === 1)!;

    // Create a local Codex workspace on the controller.
    const localWorkspaceResponse = await meshJsonRequest<Workspace>(controller, "/api/workspaces", {
      method: "POST",
      body: {
        name: "Local Codex Target",
        directory: localProject,
        workspaceType: "directory",
        executionHost: localHost.ref,
        serverSettings: { agent: { adapter: "codex", provider: "codex" } },
      },
    });
    expect(localWorkspaceResponse.status).toBe(201);
    const localWorkspace = localWorkspaceResponse.body;

    // List external Copilot CLI sessions on the Mesh worker over Mesh RPC.
    const meshHostId = encodeURIComponent(meshHost.ref.nodeId);
    const listedResponse = await pollUntil(
      async (signal) => await meshJsonRequest<ListCliSessionsResponse>(
        controller,
        `/api/execution-hosts/mesh/${meshHostId}/cli-sessions?provider=copilot`,
        { signal },
      ),
      (res) => res.status === 200,
      {
        timeoutMs: MESH_OPERATION_TIMEOUT_MS,
        description: "Mesh worker CLI sessions list",
        formatLastObserved: ({ status }) => `HTTP ${status}`,
      },
    );
    const listed = listedResponse.body;
    expect(listed.sessions.map((entry) => entry.sessionId)).toEqual(["mesh-ext-session-1"]);
    expect(listed.sessions[0]?.title).toBe("Remote worker CLI session");

    // Import from Mesh worker Copilot CLI -> Local controller Codex workspace!
    const importedResponse = await meshJsonRequest<ChatSummary>(controller, "/api/chats/import-cli-session", {
      method: "POST",
      body: {
        source: {
          hostKind: "mesh",
          hostId: meshHost.ref.nodeId,
          provider: "copilot",
          sessionId: "mesh-ext-session-1",
        },
        workspaceId: localWorkspace.id,
        name: "Imported From Mesh",
        model: { providerID: "codex", modelID: "e2e-codex-model", variant: "" },
        useWorktree: false,
      },
    });
    expect(importedResponse.status).toBe(201);
    const imported = importedResponse.body;

    expect(imported.config.name).toBe("Imported From Mesh");
    expect(imported.config.workspaceId).toBe(localWorkspace.id);
    expect(imported.state.harness?.historyRecovery?.status).toBe("pending");

    const snapshot = await meshJsonRequest<ChatSnapshot>(
      controller,
      `/api/chats/${imported.config.id}/snapshot?full=1`,
    );
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.transcript.messages.map((m) => m.content)).toEqual([
      "Inspect remote build cache.",
      "Remote cache directory is 4.2 GB.",
    ]);
  } catch (error) {
    failure = error;
    for (const node of nodes) console.error(meshNodeDiagnostics(node));
  } finally {
    await runMeshCleanup([
      ...nodes.reverse().map((node) => () => stopMeshNode(node)),
      () => rm(fixtureDirectory, { recursive: true, force: true }),
    ], failure);
  }
}, 30_000);
