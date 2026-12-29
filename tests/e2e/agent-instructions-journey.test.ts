import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { askAutomationAuthor, discoverAutomation, runAutomation, type AutomationConfig } from "./support/automations";
import { waitForIdleSnapshot, type Snapshot } from "./support/chat-snapshot";
import { createGitFixture, git, gitStatus } from "./support/git";
import {
  compiledClankyCommand,
  meshNodeDiagnostics,
  runMeshCleanup,
  stopMeshNode,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { createMeshWorkspaceChat, startWorkspaceWorker } from "./support/mesh-workspace";
import { pollUntil } from "./support/polling";
import { requireCommand } from "./support/process";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";
import {
  installExternalCodexProvider,
  installExternalNativeClaudeProvider,
  installExternalNativeCopilotProvider,
  installExternalNativeOpenCodeProvider,
} from "./support/provider";

interface Chat {
  config: { id: string };
  state: Snapshot["state"];
}

interface WorkspaceRecord {
  id: string;
  name: string;
  agentInstructions?: string;
  includeUserInstructions?: boolean;
}

interface ExecutionHost {
  ref: { kind: string; nodeId?: string };
  id?: string;
}

function parseReportedInstructions(snapshot: Snapshot, previous?: Snapshot, workspace = true): string | null {
  const prefix = "Agent instructions: ";
  const { messages } = snapshot.transcript;
  const userIndex = messages.findLastIndex((message) => message.role === "user");
  const userMessage = messages[userIndex];
  const assistantMessage = messages.slice(userIndex + 1).findLast((message) => message.role === "assistant");
  if (!userMessage?.id || !assistantMessage?.id || !assistantMessage.content.startsWith(prefix)) {
    throw new Error(`Expected assistant instructions report after the last user message, observed: ${JSON.stringify(messages)}`);
  }
  if (previous) {
    const previousIds = previous.transcript.messages.map((message) => message.id);
    expect(previousIds).not.toContain(userMessage.id);
    expect(previousIds).not.toContain(assistantMessage.id);
  }
  const { instructions, skills } = JSON.parse(assistantMessage.content.slice(prefix.length));
  expect(skills).toEqual(workspace ? ["clanky", "clanky-automations"] : []);
  if (instructions !== null && typeof instructions !== "string") {
    throw new Error(`Unexpected instructions payload: ${assistantMessage.content}`);
  }
  return instructions;
}

async function queryInstructions(
  application: E2EApplication,
  chatId: string,
  description: string,
): Promise<Snapshot> {
  await application.json(`/api/chats/${encodeURIComponent(chatId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ message: "[agent-instructions-check]" }),
  });
  return await waitForIdleSnapshot(application, chatId, description);
}

const providers = [
  { adapter: "copilot", provider: "copilot" },
  { adapter: "codex", provider: "codex", install: installExternalCodexProvider },
  { adapter: "opencode2", provider: "opencode", install: installExternalNativeOpenCodeProvider },
  { adapter: "claude", provider: "claude", install: installExternalNativeClaudeProvider },
] as const;

for (const provider of providers) {
  test(`${provider.adapter} injects workspace and optional user instructions on create and resume`, async () => {
    const application = await E2EApplication.create();
    try {
      if ("install" in provider) await provider.install(application.providerBinDirectory);
      await application.start();

      const userMarker = `USER-INSTR-${provider.adapter}-42`;
      const workspaceMarker = `WS-INSTR-${provider.adapter}-99`;

      const initialPrefs = (await application.json<{ instructions: string }>("/api/preferences/agent-instructions")).data;
      expect(initialPrefs.instructions).toBe("");

      const savedPrefs = (await application.json<{ instructions: string }>("/api/preferences/agent-instructions", {
        method: "PUT",
        body: JSON.stringify({ instructions: userMarker }),
      })).data;
      expect(savedPrefs.instructions).toBe(userMarker);

      const host = (await application.json<ExecutionHost[]>("/api/execution-hosts"))
        .data.find((entry) => entry.ref.kind === "local");
      if (!host) throw new Error("Local execution host unavailable");

      const workspace = (await application.json<WorkspaceRecord>("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({
          name: `Instructions ${provider.adapter}`,
          directory: application.runDirectory,
          executionHost: host.ref,
          workspaceType: "directory",
          allowWorktrees: false,
          allowClankyContext: false,
          agentInstructions: workspaceMarker,
          serverSettings: { agent: { adapter: provider.adapter, provider: provider.provider } },
        }),
      }, 201)).data;

      // includeUserInstructions defaults to false.
      expect(workspace.includeUserInstructions).toBe(false);
      expect(workspace.agentInstructions).toBe(workspaceMarker);

      // Summary list omits agentInstructions, while detail includes it.
      const summary = (await application.json<WorkspaceRecord[]>("/api/workspaces"))
        .data.find((entry) => entry.id === workspace.id);
      expect(summary).toBeDefined();
      expect(summary?.agentInstructions).toBeUndefined();
      expect(summary?.includeUserInstructions).toBe(false);

      const detail = (await application.json<WorkspaceRecord>(`/api/workspaces/${workspace.id}`)).data;
      expect(detail.agentInstructions).toBe(workspaceMarker);
      expect(detail.includeUserInstructions).toBe(false);

      const connected = (await application.json<Array<{
        providerID: string; modelID: string; connected: boolean;
      }>>(`/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected);
      if (!connected) throw new Error(`${provider.adapter} model unavailable`);
      const model = { providerID: connected.providerID, modelID: connected.modelID, variant: "" };

      // Workspace-only instructions when includeUserInstructions is false.
      const workspaceOnlyChat = (await application.json<Chat>("/api/chats", {
        method: "POST",
        body: JSON.stringify({
          name: "Workspace only",
          workspaceId: workspace.id,
          useWorktree: false,
          model,
        }),
      }, 201)).data;
      const workspaceOnlySnapshot = await queryInstructions(
        application,
        workspaceOnlyChat.config.id,
        `${provider.adapter} workspace-only instructions`,
      );
      const workspaceOnlyReported = parseReportedInstructions(workspaceOnlySnapshot);
      expect(workspaceOnlyReported!).toContain(workspaceMarker);
      expect(workspaceOnlyReported!).not.toContain(userMarker);
      expect(workspaceOnlyReported!).not.toContain("Opened from Clanky automation:");

      // Opt in to user instructions on the workspace.
      const updatedWorkspace = (await application.json<WorkspaceRecord>(`/api/workspaces/${workspace.id}`, {
        method: "PUT",
        body: JSON.stringify({ includeUserInstructions: true }),
      })).data;
      expect(updatedWorkspace.includeUserInstructions).toBe(true);
      expect(updatedWorkspace.agentInstructions).toBe(workspaceMarker);

      const automationContext = { folder: "exhibition-reminder" };
      const combinedChat = (await application.json<Chat>("/api/chats", {
        method: "POST",
        body: JSON.stringify({
          name: "Combined instructions",
          workspaceId: workspace.id,
          automationContext,
          useWorktree: false,
          model,
        }),
      }, 201)).data;
      const combinedSnapshot = await queryInstructions(
        application,
        combinedChat.config.id,
        `${provider.adapter} combined user + workspace instructions`,
      );
      const combinedReported = parseReportedInstructions(combinedSnapshot);
      const origin = `Opened from Clanky automation: ${JSON.stringify(automationContext)}`;
      expect(combinedReported!.split("\n")).toContain(origin);
      expect(combinedReported!).toContain(userMarker);
      expect(combinedReported!).toContain(workspaceMarker);
      expect(combinedReported!.indexOf(userMarker)).toBeLessThan(combinedReported!.indexOf(workspaceMarker));

      // Instructions are preserved across server restart + native session resume.
      await application.restart({ env: {
        ...(provider.adapter === "codex" && { CODEX_E2E_OVERLOAD_HISTORY: "1" }),
        ...(provider.adapter === "opencode2" && { OPENCODE_E2E_TRUNCATE_LOG: "1" }),
      } });
      const resumedSnapshot = await queryInstructions(
        application,
        combinedChat.config.id,
        `${provider.adapter} resumed instructions after restart`,
      );
      const resumedReported = parseReportedInstructions(resumedSnapshot, combinedSnapshot);
      expect(resumedReported!.split("\n")).toContain(origin);
      expect(resumedReported!).toContain(userMarker);
      expect(resumedReported!).toContain(workspaceMarker);
    } finally {
      await application.cleanup();
    }
  });
}

test("a worktree chat authors and runs a proof with workspace instructions before merging; direct host chats stay independent", async () => {
  const application = await E2EApplication.create();
  try {
    await application.start();
    const gitFixture = await createGitFixture(application.runDirectory);

    const userMarker = "USER-GLOBAL-WORKTREE-RULE";
    const workspaceMarker = "WORKSPACE-PRIVATE-WORKTREE-RULE";

    // Reject oversized instructions (> 50,000 chars).
    const oversized = "x".repeat(50_001);
    const oversizedPref = await application.request("/api/preferences/agent-instructions", {
      method: "PUT",
      body: JSON.stringify({ instructions: oversized }),
    });
    expect(oversizedPref.status).toBe(400);
    await oversizedPref.body?.cancel().catch(() => {});

    await application.json("/api/preferences/agent-instructions", {
      method: "PUT",
      body: JSON.stringify({ instructions: userMarker }),
    });

    const host = (await application.json<ExecutionHost[]>("/api/execution-hosts"))
      .data.find((entry) => entry.ref.kind === "local");
    if (!host) throw new Error("Local execution host unavailable");

    const workspace = (await application.json<WorkspaceRecord>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Git Workspace",
        directory: gitFixture.repositoryDirectory,
        executionHost: host.ref,
        workspaceType: "git",
        allowWorktrees: true,
        allowClankyContext: false,
        agentInstructions: workspaceMarker,
        includeUserInstructions: true,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;

    const oversizedWs = await application.request(`/api/workspaces/${workspace.id}`, {
      method: "PUT",
      body: JSON.stringify({ agentInstructions: oversized }),
    });
    expect(oversizedWs.status).toBe(400);
    await oversizedWs.body?.cancel().catch(() => {});

    const connected = (await application.json<Array<{
      providerID: string; modelID: string; connected: boolean;
    }>>(`/api/models?workspaceId=${workspace.id}`)).data.find((entry) => entry.connected);
    if (!connected) throw new Error("Copilot model unavailable");
    const model = { providerID: connected.providerID, modelID: connected.modelID, variant: "" };

    // 1. Worktree chat receives custom instructions and leaves both repo and worktree clean.
    const worktreeChat = (await application.json<Chat>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Worktree feature",
        workspaceId: workspace.id,
        useWorktree: true,
        model,
      }),
    }, 201)).data;
    const worktreeSnapshot = await queryInstructions(
      application,
      worktreeChat.config.id,
      "worktree chat custom instructions",
    );
    const worktreeReported = parseReportedInstructions(worktreeSnapshot);
    expect(worktreeReported!).toContain(userMarker);
    expect(worktreeReported!).toContain(workspaceMarker);

    expect(await gitStatus(gitFixture)).toBe("");
    const worktreeDir = worktreeSnapshot.state.worktree?.worktreePath;
    if (!worktreeDir) throw new Error("Missing chat worktree path");
    expect(worktreeDir).not.toBe(gitFixture.repositoryDirectory);
    expect(await git(worktreeDir, ["status", "--short"])).toBe("");

    // 2. Test the uncommitted package in the authoring chat's worktree.
    const chatId = worktreeChat.config.id;
    const base = `/api/workspaces/${workspace.id}/automations`;
    await askAutomationAuthor(application, chatId, "Prepare the example workflow. [author-skill-example]");
    const sample = join(worktreeDir, ".clanky", "automations", "sample");
    const validated = await application.json<{ typescript: string }>(`${base}/validate?types=steps&view=compact`, {
      method: "POST", body: JSON.stringify({ chatId, folder: "sample" }),
    });
    const declarations = Bun.file(join(sample, "automation.d.ts"));
    await Bun.write(declarations, validated.data.typescript + await declarations.text());
    await Bun.write(join(sample, "consumer.ts"), `
      import type { AutomationContext } from "./automation.d.ts";
      export async function report(ctx: AutomationContext, id: string) {
        const chats = await ctx.clanky.call("clanky_list_chats", {
          workspace: null, status: null, name: null, parentChat: null, cursor: null, limit: 1,
        });
        if (!("items" in chats)) throw new Error(chats.completion);
        const title = chats.items[0]?.name ?? "Exhibition";
        const receipt = await ctx.clanky.sendNotification({ title, shortDescription: title, markdownContent: title });
        if (receipt.ok) { const accepted: "accepted" = receipt.status; ctx.stdout.write(accepted); }
        const run = await ctx.clanky.automations.run({
          parameters: { id }, body: { inputs: { title }, requestKey: ctx.run.id },
          confirmationDescription: "Prepare the exhibition proof.",
        });
        if (!run.ok) throw new Error(run.completion);
        if (run.completion === "not_executed") return run.requestId;
        if ("dataAvailable" in run.data) throw new Error(run.data.message);
        // @ts-expect-error An admission does not contain final step outputs.
        run.data.output;
        // @ts-expect-error Clanky tools require all parameters explicitly (no optional fields).
        await ctx.clanky.call("clanky_list_chats", { limit: 1 });
        // @ts-expect-error A notification requires markdown content.
        await ctx.clanky.call("clanky_send_notification", { title, shortDescription: title });
        // @ts-expect-error This operation requires a workspace path parameter.
        await ctx.clanky.execute("GET /api/workspaces/:id/automations/settings", {});
        // @ts-expect-error A restart must identify the original run and the step.
        await ctx.clanky.automations.run({ parameters: { id }, confirmationDescription: title, body: { restart: { step: "proof" } } });
        return run.data.id;
      }
    `);
    await requireCommand([process.execPath, "check", "--strict", "--target=es2022", "proof.ts", "glossary.ts", "consumer.ts"], { cwd: sample });
    await Bun.write(join(sample, "automation.json"), JSON.stringify({
      id: "sample", name: "Sample", prompt: "Translate.", tools: { add: [], allow: [] },
    }));
    await application.json(`${base}/validate`, {
      method: "POST", body: JSON.stringify({ chatId, folder: "sample" }),
    }, 400);
    await rm(sample, { recursive: true });
    await askAutomationAuthor(application, chatId, "Prepare an exhibition proof. [author-exhibition-proof]");
    const source = { chatId, folder: "proof" };
    const catalog = (body: object) => application.json<{ automations: Array<{ config: AutomationConfig }>; issues: string[] }>(
      `${base}/context`, { method: "POST", body: JSON.stringify(body) },
    );
    expect((await catalog({ chatId })).data.automations.map(item => item.config.source.folder)).toEqual(["proof"]);
    const { data: preview } = await application.json<AutomationConfig & { typescript: string }>(`${base}/validate`, {
      method: "POST", body: JSON.stringify(source),
    });
    expect(preview.source).toMatchObject({ kind: "chat", chatId });
    await Bun.write(join(worktreeDir, ".clanky", "automations", "proof", "automation.d.ts"), preview.typescript);
    const upload = `${base}/attachments/upload`;
    const { data: { uploadId } } = await application.json<{ uploadId: string }>(upload, {
      method: "POST", body: JSON.stringify({ filename: "caption.txt", mimeType: "text/plain", size: 3 }),
    }, 201);
    await application.json(`${upload}/chunk?uploadId=${uploadId}&offset=0`, {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new TextEncoder().encode("Art"),
    });
    const { data: { attachment } } = await application.json<{
      attachment: { id: string; blobId: string; filename: string; mimeType: string; size: number };
    }>(`${upload}/complete`, {
      method: "POST", body: JSON.stringify({ uploadId }),
    });
    const trace = await runAutomation(application, `${base}/run`, {
      ...source, inputs: { title: "Spring" }, attachments: [attachment],
    });
    expect(trace.attachments).toEqual([attachment]);
    const copy = trace.steps.find((step) => step.stepId === "copy");
    expect(copy?.output).toEqual({ caption: "Doors open Friday." });
    expect(await Bun.file(join(worktreeDir, "proof.txt")).text()).toBe("Spring: Doors open Friday.");
    if (!copy?.chatId || copy.chatId === chatId) throw new Error("Expected a separate managed caption chat");
    const automationSnapshot = (await application.json<Snapshot>(`/api/chats/${copy.chatId}/snapshot?full=1`)).data;
    const automationReported = parseReportedInstructions(automationSnapshot);
    expect(automationReported!).toContain(userMarker);
    expect(automationReported!).toContain(workspaceMarker);
    const review = (await application.json<Chat>("/api/chats", {
      method: "POST", body: JSON.stringify({
        workspaceId: workspace.id, model, useWorktree: true, automationContext: { runId: trace.runId, step: "copy" },
      }),
    }, 201)).data;
    const calls = [{
      name: "clanky_read_chat", input: { target: "current", workspace: null, range: "latest", limit: 1, cursor: null },
    }, {
      name: "clanky_execute_operation",
      input: {
        operationId: "GET /api/automation-runs/:id/trace", parameters: [{ name: "id", value: trace.runId }],
        query: [], bodyJson: null, bodyFile: null, headersFile: null, responseFile: null, confirmationDescription: null,
      },
    }];
    const question = `Control request: ${JSON.stringify(calls)}`;
    const inspected = await askAutomationAuthor(application, review.config.id, question);
    expect(inspected.transcript.messages.filter(message => message.role === "user").map(message => message.content)).toEqual([question]);
    const answer = inspected.transcript.messages.findLast(message => message.role === "assistant")?.content;
    expect(answer).toContain('"automationContext":{"runId":"' + trace.runId + '","step":"copy"}');
    expect(answer).toContain("Doors open Friday.");
    const linked = await queryInstructions(application, review.config.id, "linked run and step");
    expect(parseReportedInstructions(linked, inspected)).toContain(JSON.stringify({ runId: trace.runId, step: "copy" }));
    expect((await application.json(`/api/automations?workspaceId=${workspace.id}`)).data).toEqual([]);
    const history = await application.json<Array<{ config: AutomationConfig }>>(
      `/api/automations?workspaceId=${workspace.id}&includeChatHistory=1`,
    );
    expect(history.data.map(item => item.config.source.chatId)).toEqual([chatId]);
    await git(worktreeDir, ["add", ".clanky/automations/proof"]);
    await git(worktreeDir, ["commit", "-m", "Add exhibition proof"]);
    const commit = await git(worktreeDir, ["rev-parse", "HEAD"]);
    const branch = await git(worktreeDir, ["symbolic-ref", "HEAD"]);
    const fromBranch = (await catalog({ branch })).data.automations[0]!.config;
    expect(fromBranch.source).toMatchObject({ kind: "branch", commit });
    const branchRun = await runAutomation(application, `${base}/run`, {
      branch, folder: fromBranch.source.folder, expectedRevision: fromBranch.source.revision, inputs: { title: "Summer" },
      attachments: trace.attachments,
    });
    expect(branchRun.attachments).toEqual(trace.attachments);
    expect(branchRun.steps.at(-1)?.output).toEqual({ file: "proof.txt" });
    const saved = await application.json<{ configSnapshot: AutomationConfig }>(`/api/automation-runs/${branchRun.runId}`);
    expect(saved.data.configSnapshot.source).toMatchObject({ kind: "branch", ref: branch, commit });
    expect(await Bun.file(join(worktreeDir, "proof.txt")).text()).toBe("Spring: Doors open Friday.");
    expect((await application.json(`/api/automations?workspaceId=${workspace.id}`)).data).toEqual([]);
    const active = await discoverAutomation(application, workspace.id, preview.definition.id, async () => {
      await git(gitFixture.repositoryDirectory, ["merge", "--ff-only", commit]);
      await git(gitFixture.repositoryDirectory, ["push", "origin", gitFixture.branch]);
    });
    expect(active.source).toMatchObject({ kind: "git", commit });
    expect(active.enabled).toBe(false);
    const unavailable = (await catalog({ branch: "refs/heads/missing" })).data;
    expect(unavailable.automations).toEqual([]);
    expect(unavailable.issues).toHaveLength(1);
    const published = `/api/automations/${active.id}`;
    const restart = { runId: trace.runId, step: "proof" };
    const plan = (await application.json<{ token: string; reuse: string[]; execute: string[]; changed: string[] }>(`${published}/plan`, {
      method: "POST", body: JSON.stringify({ restart, attachments: trace.attachments }),
    })).data;
    expect(plan.reuse).toEqual(["copy"]);
    expect(plan.execute).toEqual(["proof"]);
    expect(plan.changed).toEqual(["copy"]);
    const request = {
      restart: { ...restart, reuseChanged: plan.changed }, attachments: trace.attachments,
      planToken: plan.token, requestKey: crypto.randomUUID(),
    };
    await application.json(`${published}/run`, {
      method: "POST", body: JSON.stringify({ ...request, inputs: { title: "Summer" } }),
    }, 409);
    const rebuilt = await runAutomation(application, `${published}/run`, request);
    expect(rebuilt.steps[0]).toMatchObject({ status: "reused", reusedFrom: trace.runId, output: copy?.output });
    expect(rebuilt.steps[1]).toMatchObject({ status: "completed", output: { file: "proof.txt" } });
    const again = await application.json<{ id: string }>(`${published}/run`, {
      method: "POST", body: JSON.stringify(request),
    }, 202);
    expect(again.data.id).toBe(rebuilt.runId);

    // 3. Direct execution-host chat (outside any workspace) does not receive workspace instructions.
    const hostId = host.ref.nodeId ?? host.id;
    if (!hostId) throw new Error("Local execution host ID unavailable");
    const directChat = (await application.json<Chat>(
      `/api/execution-hosts/${encodeURIComponent(host.ref.kind)}/${encodeURIComponent(hostId)}/chats`,
      {
        method: "POST",
        body: JSON.stringify({
          name: "Direct host chat",
          adapter: "copilot",
          directory: application.runDirectory,
          model,
        }),
      },
      201,
    )).data;
    const directSnapshot = await queryInstructions(
      application,
      directChat.config.id,
      "direct execution host chat instructions",
    );
    const directReported = parseReportedInstructions(directSnapshot, undefined, false);
    expect(directReported ?? "").not.toContain(workspaceMarker);
    expect(directReported ?? "").not.toContain(userMarker);
  } finally {
    await application.cleanup();
  }
});

test("Mesh worker workspaces receive workspace and optional user instructions over Mesh RPC", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "clanky-e2e-mesh-instr-")));
  const home = join(directory, "home");
  const providerBin = join(directory, "provider-bin");
  await mkdir(home, { recursive: true });
  await installExternalNativeCopilotProvider(providerBin);
  const command = await compiledClankyCommand();
  const nodes: ManagedMeshNode[] = [];
  let failure: unknown;
  try {
    const { request, worker, workspaceWorkerEnrollmentId } = await startWorkspaceWorker({
      command, directory, home, providerBin, nodes, reservationName: "Mesh Instructions Worker",
    });

    const userMarker = "MESH-USER-INSTR-77";
    const workspaceMarker = "MESH-WS-INSTR-88";
    await request("/api/preferences/agent-instructions", "PUT", { instructions: userMarker });

    const workspace = await request<WorkspaceRecord>("/api/workspaces", "POST", {
      name: "Mesh Instructions Workspace",
      directory: worker.dataDir,
      workspaceWorkerEnrollmentId,
      workspaceType: "directory",
      agentInstructions: workspaceMarker,
      includeUserInstructions: true,
      serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
    }, 201);

    const chatPath = await createMeshWorkspaceChat(request, workspace.id, "Mesh Instructions Chat");
    await request(`${chatPath}/messages`, "POST", { message: "[agent-instructions-check]" });
    const snapshot = await pollUntil(
      async (signal) => {
        const { state } = await request<Chat>(chatPath, "GET", undefined, 200, signal);
        if (state.status === "failed" || state.status === "stopped") {
          throw new Error(`Mesh instructions turn ${state.status}`);
        }
        if (state.status !== "idle") return null;
        return await request<Snapshot>(`${chatPath}/snapshot?full=1`, "GET", undefined, 200, signal);
      },
      (value): value is Snapshot => value !== null,
      { description: "Mesh worker instructions check", timeoutMs: LIFECYCLE_TIMEOUT_MS },
    );
    const reported = parseReportedInstructions(snapshot);
    expect(reported!).toContain(userMarker);
    expect(reported!).toContain(workspaceMarker);
    expect(reported!.indexOf(userMarker)).toBeLessThan(reported!.indexOf(workspaceMarker));
  } catch (error) {
    failure = error;
    for (const node of nodes) console.error(meshNodeDiagnostics(node));
  } finally {
    await runMeshCleanup([
      ...nodes.reverse().map((node) => () => stopMeshNode(node)),
      () => rm(directory, { recursive: true, force: true }),
    ], failure);
  }
});
