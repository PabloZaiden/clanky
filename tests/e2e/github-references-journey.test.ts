import { describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { createGitFixture, git } from "./support/git";
import { createLocalChat, createLocalWorkspace } from "./support/local-chat";

interface ChatRepositoryContext {
  isGitRepo: boolean;
  branch: string | null;
  pullRequest: { number: number; url: string; state: string } | null;
  pullRequestLookup: string;
}

interface ResolveChatGitHubReferencesResponse {
  defaultRepository: string | null;
  available: boolean;
  results: Record<string, {
    status: string;
    item?: {
      kind: string;
      repository: string;
      number: number;
      title: string;
      state: string;
      url: string;
    };
  }>;
}

interface MockGitHubState {
  prState: "OPEN" | "MERGED" | "CLOSED";
  prDraft: boolean;
  issueState: "OPEN" | "CLOSED";
  runStatus: string;
  runConclusion: string | null;
  runEtag: string;
  runNotFound?: boolean;
}

interface MockGitHubCall {
  kind: "graphql" | "run" | "other";
  args: string[];
  query?: string;
  ifNoneMatch?: string;
}

async function installStatefulGitHubMock(
  binDirectory: string,
  statePath: string,
  logPath: string,
): Promise<void> {
  const scriptPath = join(binDirectory, "mock-gh.ts");
  const script = `
import { appendFileSync, readFileSync } from "node:fs";

const statePath = ${JSON.stringify(statePath)};
const logPath = ${JSON.stringify(logPath)};
const args = process.argv.slice(2);

if (args[0] === "--version") {
  console.log("gh version 2.99.0 (mock)");
  process.exit(0);
}

const state = JSON.parse(readFileSync(statePath, "utf8"));

if (args[0] === "api" && args[1] === "graphql") {
  const queryIndex = args.findIndex((a) => a.startsWith("query="));
  const query = queryIndex >= 0 ? args[queryIndex].slice("query=".length) : "";
  appendFileSync(logPath, JSON.stringify({ kind: "graphql", args, query }) + "\\n");

  const data: Record<string, unknown> = {};
  const repoRegex = /(r\\d+): repository\\(owner: "([^"]+)", name: "([^"]+)"\\) \\{ nameWithOwner ([\\s\\S]*?)\\}(?=\\s+r\\d+:|\\s*\\}$)/g;
  let repoMatch: RegExpExecArray | null;
  while ((repoMatch = repoRegex.exec(query)) !== null) {
    const [, repoAlias, owner, name, body] = repoMatch;
    const repoObj: Record<string, unknown> = { nameWithOwner: \`\${owner}/\${name}\` };

    const itemRegex = /(n\\d+): issueOrPullRequest\\(number: (\\d+)\\)/g;
    let itemMatch: RegExpExecArray | null;
    while ((itemMatch = itemRegex.exec(body)) !== null) {
      const [, alias, numStr] = itemMatch;
      const num = Number(numStr);
      if (num === 42) {
        repoObj[alias] = {
          __typename: "PullRequest",
          number: 42,
          title: "Unify GitHub status checks",
          url: \`https://github.com/\${owner}/\${name}/pull/42\`,
          state: state.prState,
          isDraft: state.prDraft,
        };
      } else if (num === 7) {
        repoObj[alias] = {
          __typename: "Issue",
          number: 7,
          title: "Cache status across chats",
          url: \`https://github.com/\${owner}/\${name}/issues/7\`,
          state: state.issueState,
          stateReason: state.issueState === "CLOSED" ? "COMPLETED" : null,
        };
      } else {
        repoObj[alias] = null;
      }
    }

    const branchRegex = /(b\\d+[oa]): pullRequests\\(headRefName: "([^"]+)"/g;
    let branchMatch: RegExpExecArray | null;
    while ((branchMatch = branchRegex.exec(body)) !== null) {
      const [, alias, branch] = branchMatch;
      const isOpenOnly = alias.endsWith("o");
      const matches = branch === "feat/unified-status" && (!isOpenOnly || state.prState === "OPEN");
      repoObj[alias] = {
        nodes: matches
          ? [{
            number: 42,
            title: "Unify GitHub status checks",
            url: \`https://github.com/\${owner}/\${name}/pull/42\`,
            state: state.prState,
            isDraft: state.prDraft,
          }]
          : [],
      };
    }

    data[repoAlias] = repoObj;
  }

  console.log(JSON.stringify({ data }));
  process.exit(0);
}

if (args[0] === "api") {
  const endpoint = args.find((a) => a.startsWith("repos/") && a.includes("/actions/runs/"));
  const headerIdx = args.findIndex((a) => a === "-H");
  const headerVal = headerIdx >= 0 ? args[headerIdx + 1] : undefined;
  const ifNoneMatch = headerVal?.startsWith("If-None-Match:")
    ? headerVal.slice("If-None-Match:".length).trim()
    : undefined;

  if (endpoint) {
    appendFileSync(logPath, JSON.stringify({ kind: "run", args, ifNoneMatch }) + "\\n");
    const runId = Number(endpoint.split("/").pop());
    if (state.runNotFound) {
      process.stdout.write("HTTP/2.0 404 Not Found\\r\\nContent-Type: application/json\\r\\n\\r\\n{\\"message\\":\\"Not Found\\"}");
      process.exit(1);
    }
    if (ifNoneMatch && ifNoneMatch === state.runEtag) {
      process.stdout.write(\`HTTP/2.0 304 Not Modified\\r\\nETag: \${state.runEtag}\\r\\n\\r\\n\`);
      process.exit(0);
    }
    const payload = JSON.stringify({
      id: runId,
      name: "CI Build",
      display_title: "Run unit and E2E tests",
      status: state.runStatus,
      conclusion: state.runConclusion,
      html_url: \`https://github.com/acme/demo/actions/runs/\${runId}\`,
    });
    process.stdout.write(\`HTTP/2.0 200 OK\\r\\nETag: \${state.runEtag}\\r\\nContent-Type: application/json\\r\\n\\r\\n\${payload}\`);
    process.exit(0);
  }
}

appendFileSync(logPath, JSON.stringify({ kind: "other", args }) + "\\n");
console.error("Unexpected gh invocation:", args.join(" "));
process.exit(1);
`;
  await writeFile(scriptPath, script, "utf8");
  const wrapperPath = join(binDirectory, "gh");
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(
    wrapperPath,
    `#!/bin/sh\nexec ${[process.execPath, scriptPath].map(quote).join(" ")} "$@"\n`,
    "utf8",
  );
  await chmod(wrapperPath, 0o700);
}

async function readMockCalls(logPath: string): Promise<MockGitHubCall[]> {
  try {
    const raw = await readFile(logPath, "utf8");
    return raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as MockGitHubCall);
  } catch {
    return [];
  }
}

describe("GitHub references unified GraphQL, caching, and Actions runs journey", () => {
  test("unifies branch PR and transcript references, shares cache across workspaces, syncs PR state, and uses ETag for workflow runs", async () => {
    const app = await E2EApplication.create();
    try {
      const statePath = join(app.runDirectory, "gh-state.json");
      const logPath = join(app.runDirectory, "gh-calls.jsonl");
      const writeState = async (state: MockGitHubState) => {
        await writeFile(statePath, JSON.stringify(state), "utf8");
      };
      await writeState({
        prState: "OPEN",
        prDraft: false,
        issueState: "OPEN",
        runStatus: "in_progress",
        runConclusion: null,
        runEtag: '"run-etag-v1"',
      });
      await installStatefulGitHubMock(app.providerBinDirectory, statePath, logPath);

      const gitRoot = join(app.runDirectory, "acme-demo-root");
      await mkdir(gitRoot, { recursive: true });
      const gitFixture = await createGitFixture(gitRoot);
      const repoDir = gitFixture.repositoryDirectory;
      await git(repoDir, ["remote", "set-url", "origin", "https://github.com/acme/demo.git"]);
      await git(repoDir, ["checkout", "-b", "feat/unified-status"]);

      const otherDir = join(app.runDirectory, "other-folder");
      await mkdir(otherDir, { recursive: true });

      await app.start();

      const host = (await app.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
        .data.find((entry) => entry.ref["kind"] === "local");
      if (!host) throw new Error("Local execution host unavailable");

      const gitWorkspace = (await app.json<{ id: string }>("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({
          name: "Acme Demo",
          directory: repoDir,
          executionHost: host.ref,
          workspaceType: "git",
          allowWorktrees: false,
          allowClankyContext: false,
          serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
        }),
      }, 201)).data;

      const { workspace: otherWorkspace, connected: model } = await createLocalWorkspace(app, {
        name: "Other Workspace",
        adapter: "copilot",
        provider: "copilot",
        allowClankyContext: false,
      });

      const gitChat = await createLocalChat(app, gitWorkspace.id, model, "Git Chat");
      const otherChat = await createLocalChat(app, otherWorkspace.id, model, "Other Chat");

      // Fire branch PR lookup + transcript PR/issue references concurrently across both workspaces.
      const [repoCtxRes, gitRefsRes, otherRefsRes] = await Promise.all([
        app.json<ChatRepositoryContext>(`/api/chats/${gitChat.id}/repository-context`),
        app.json<ResolveChatGitHubReferencesResponse>(`/api/chats/${gitChat.id}/github-references`, {
          method: "POST",
          body: JSON.stringify({
            references: [
              { number: 42 },
              { repository: "acme/demo", number: 7 },
            ],
          }),
        }),
        app.json<ResolveChatGitHubReferencesResponse>(`/api/chats/${otherChat.id}/github-references`, {
          method: "POST",
          body: JSON.stringify({
            references: [
              { repository: "acme/demo", number: 42 },
              { repository: "acme/demo", number: 7 },
            ],
          }),
        }),
      ]);

      expect(repoCtxRes.data.pullRequestLookup).toBe("found");
      expect(repoCtxRes.data.pullRequest).toEqual({
        number: 42,
        url: "https://github.com/acme/demo/pull/42",
        state: "open",
      });

      expect(gitRefsRes.data.results["#42"]).toEqual({
        status: "found",
        item: {
          kind: "pr",
          repository: "acme/demo",
          number: 42,
          title: "Unify GitHub status checks",
          state: "open",
          url: "https://github.com/acme/demo/pull/42",
        },
      });
      expect(otherRefsRes.data.results["acme/demo#42"]).toEqual(gitRefsRes.data.results["#42"]);
      expect(otherRefsRes.data.results["acme/demo#7"]).toMatchObject({
        status: "found",
        item: { kind: "issue", number: 7, state: "open" },
      });

      const callsAfterFirstWave = await readMockCalls(logPath);
      expect(callsAfterFirstWave.filter((c) => c.kind === "other")).toHaveLength(0);
      // Coalesced into 1 unified GraphQL call (no `gh pr list`, no duplicate per-workspace call).
      expect(callsAfterFirstWave.filter((c) => c.kind === "graphql")).toHaveLength(1);
      expect(callsAfterFirstWave[0]?.query).toContain("pullRequests(headRefName:");
      expect(callsAfterFirstWave[0]?.query).toContain("issueOrPullRequest(number: 7)");

      // Subsequent lookup from otherChat hits user-wide shared cache (0 new gh calls).
      const cachedRead = await app.json<ResolveChatGitHubReferencesResponse>(
        `/api/chats/${otherChat.id}/github-references`,
        {
          method: "POST",
          body: JSON.stringify({ references: [{ repository: "acme/demo", number: 42 }] }),
        },
      );
      expect(cachedRead.data.results["acme/demo#42"]).toMatchObject({ status: "found", item: { state: "open" } });
      expect((await readMockCalls(logPath)).filter((c) => c.kind === "graphql")).toHaveLength(1);

      // Transition PR #42 to MERGED and force-refresh from otherChat; verify gitChat's cached branch PR syncs to merged!
      await writeState({
        prState: "MERGED",
        prDraft: false,
        issueState: "CLOSED",
        runStatus: "in_progress",
        runConclusion: null,
        runEtag: '"run-etag-v1"',
      });

      const forcedRead = await app.json<ResolveChatGitHubReferencesResponse>(
        `/api/chats/${otherChat.id}/github-references`,
        {
          method: "POST",
          body: JSON.stringify({
            forceRefresh: true,
            references: [
              { repository: "acme/demo", number: 42 },
              { repository: "acme/demo", number: 7 },
            ],
          }),
        },
      );
      expect(forcedRead.data.results["acme/demo#42"]).toMatchObject({ status: "found", item: { state: "merged" } });
      expect(forcedRead.data.results["acme/demo#7"]).toMatchObject({ status: "found", item: { state: "completed" } });

      const chatList = await app.json<Array<{ config: { id: string }; pullRequests?: Array<{ number: number; state: string }> }>>(
        "/api/chats",
      );
      const syncedChat = chatList.data.find((entry) => entry.config.id === gitChat.id);
      expect(syncedChat?.pullRequests).toEqual([
        expect.objectContaining({ number: 42, state: "merged" }),
      ]);

      // Workflow run via REST + ETag 304 Not Modified + transition to success.
      const runFirst = await app.json<ResolveChatGitHubReferencesResponse>(
        `/api/chats/${otherChat.id}/github-references`,
        {
          method: "POST",
          body: JSON.stringify({
            references: [{ kind: "run", repository: "acme/demo", number: 99001 }],
          }),
        },
      );
      expect(runFirst.data.results["acme/demo#run:99001"]).toEqual({
        status: "found",
        item: {
          kind: "run",
          repository: "acme/demo",
          number: 99001,
          title: "CI Build: Run unit and E2E tests",
          state: "in_progress",
          url: "https://github.com/acme/demo/actions/runs/99001",
        },
      });

      // Force-refresh while ETag matches -> sends If-None-Match and handles 304 Not Modified.
      const runNotModified = await app.json<ResolveChatGitHubReferencesResponse>(
        `/api/chats/${otherChat.id}/github-references`,
        {
          method: "POST",
          body: JSON.stringify({
            forceRefresh: true,
            references: [{ kind: "run", repository: "acme/demo", number: 99001 }],
          }),
        },
      );
      expect(runNotModified.data.results["acme/demo#run:99001"]).toEqual(runFirst.data.results["acme/demo#run:99001"]);

      // Complete run with new ETag -> force-refresh picks up state: "success".
      await writeState({
        prState: "MERGED",
        prDraft: false,
        issueState: "CLOSED",
        runStatus: "completed",
        runConclusion: "success",
        runEtag: '"run-etag-v2"',
      });
      const runCompleted = await app.json<ResolveChatGitHubReferencesResponse>(
        `/api/chats/${otherChat.id}/github-references`,
        {
          method: "POST",
          body: JSON.stringify({
            forceRefresh: true,
            references: [{ kind: "run", repository: "acme/demo", number: 99001 }],
          }),
        },
      );
      expect(runCompleted.data.results["acme/demo#run:99001"]).toMatchObject({
        status: "found",
        item: { kind: "run", state: "success" },
      });

      const runCalls = (await readMockCalls(logPath)).filter((c) => c.kind === "run");
      expect(runCalls).toHaveLength(3);
      expect(runCalls[0]?.ifNoneMatch).toBeUndefined();
      expect(runCalls[1]?.ifNoneMatch).toBe('"run-etag-v1"');
      expect(runCalls[2]?.ifNoneMatch).toBe('"run-etag-v1"');

      // Completed action_required run maps to terminal "failure" (not active "queued").
      await writeState({
        prState: "MERGED",
        prDraft: false,
        issueState: "CLOSED",
        runStatus: "completed",
        runConclusion: "action_required",
        runEtag: '"run-etag-v3"',
      });
      const runActionRequired = await app.json<ResolveChatGitHubReferencesResponse>(
        `/api/chats/${otherChat.id}/github-references`,
        {
          method: "POST",
          body: JSON.stringify({
            forceRefresh: true,
            references: [{ kind: "run", repository: "acme/demo", number: 99001 }],
          }),
        },
      );
      expect(runActionRequired.data.results["acme/demo#run:99001"]).toMatchObject({
        status: "found",
        item: { kind: "run", state: "failure" },
      });

      // Deleted run (404 on force-refresh) supersedes the previous positive cache on subsequent normal reads.
      await writeState({
        prState: "MERGED",
        prDraft: false,
        issueState: "CLOSED",
        runStatus: "completed",
        runConclusion: "action_required",
        runEtag: '"run-etag-v3"',
        runNotFound: true,
      });
      const runDeleted = await app.json<ResolveChatGitHubReferencesResponse>(
        `/api/chats/${otherChat.id}/github-references`,
        {
          method: "POST",
          body: JSON.stringify({
            forceRefresh: true,
            references: [{ kind: "run", repository: "acme/demo", number: 99001 }],
          }),
        },
      );
      expect(runDeleted.data.results["acme/demo#run:99001"]).toEqual({ status: "not_found" });

      const runCallsAfterDelete = (await readMockCalls(logPath)).filter((c) => c.kind === "run");
      expect(runCallsAfterDelete).toHaveLength(5);

      const runAfterDeleteNormal = await app.json<ResolveChatGitHubReferencesResponse>(
        `/api/chats/${otherChat.id}/github-references`,
        {
          method: "POST",
          body: JSON.stringify({
            references: [{ kind: "run", repository: "acme/demo", number: 99001 }],
          }),
        },
      );
      expect(runAfterDeleteNormal.data.results["acme/demo#run:99001"]).toEqual({ status: "not_found" });
      expect((await readMockCalls(logPath)).filter((c) => c.kind === "run")).toHaveLength(5);
    } finally {
      await app.cleanup();
    }
  }, 30_000);
});
