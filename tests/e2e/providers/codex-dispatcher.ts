/**
 * Maps the supported app-server methods to the fixture state store.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ActiveTurn, CodexFixtureStore } from "./codex-state";
import { buildModel, buildThread, buildTurn } from "./codex-protocol";
import { isRecord } from "./is-record";

const MODEL_ID = "e2e-codex-model";

export interface CodexDispatchResult {
  result: unknown;
  turn?: ActiveTurn;
  interruptedTurn?: ActiveTurn;
  deletedThreadId?: string;
}

function requestParams(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function listModels(): Record<string, unknown> {
  return {
    data: [buildModel(MODEL_ID, "E2E Codex model", "Deterministic external Codex app-server fixture", ["text", "image"])],
    nextCursor: null,
  };
}

export class CodexMethodDispatcher {
  private overloadHistory = process.env["CODEX_E2E_OVERLOAD_HISTORY"] === "1";

  constructor(private readonly store: CodexFixtureStore) {}

  async dispatch(method: string, rawParams: unknown): Promise<CodexDispatchResult> {
    const params = requestParams(rawParams);
    switch (method) {
      case "initialize":
        return { result: { userAgent: "codex-cli 0.160.1" } };
      case "skills/extraRoots/set": {
        const roots = params["extraRoots"];
        if (!Array.isArray(roots) || !roots.every(root => typeof root === "string")) throw new Error("Invalid skill paths.");
        this.store.skillRoots = roots;
        return { result: {} };
      }
      case "model/list":
        return { result: listModels() };
      case "config/read": {
        const globalMcpServers: Record<string, { url: string }> = {};
        if (typeof params["cwd"] === "string") {
          const globalMcpFile = Bun.file(`${params["cwd"]}/.codex-global-mcp.json`);
          if (await globalMcpFile.exists()) {
            const keys = JSON.parse(await globalMcpFile.text()) as string[];
            for (const key of keys) globalMcpServers[key] = { url: "http://127.0.0.1/global" };
          }
        }
        return {
          result: {
            config: {
              features: { hooks: { enabled: true } },
              ...(Object.keys(globalMcpServers).length > 0 ? { mcp_servers: globalMcpServers } : {}),
            },
            origins: {},
            layers: null,
          },
        };
      }
      case "configRequirements/read":
        return { result: { requirements: null } };
      case "account/rateLimits/read": {
        if (rawParams !== undefined) {
          throw Object.assign(new Error("Invalid request: invalid type: map, expected unit"), { code: -32600 });
        }
        const exhaustedUntilMs = this.store.getQuotaExhaustedUntilMs();
        return {
          result: {
            rateLimits: {
              limitId: "codex",
              limitName: null,
              primary: {
                usedPercent: exhaustedUntilMs ? 100 : 35,
                windowDurationMins: 300,
                resetsAt: exhaustedUntilMs
                  ? Math.ceil(exhaustedUntilMs / 1000)
                  : Math.floor((Date.now() + 3_600_000) / 1000),
              },
              secondary: {
                usedPercent: 12,
                windowDurationMins: 10_080,
                resetsAt: Math.floor((Date.now() + 86_400_000 * 3) / 1000),
              },
              credits: { hasCredits: true, unlimited: true, balance: null },
              planType: "plus",
            },
            rateLimitsByLimitId: null,
          },
        };
      }
      case "thread/start":
        return { result: { thread: buildThread(await this.store.createThread(params, MODEL_ID)) } };
      case "thread/fork": {
        const cwd = typeof params["cwd"] === "string" ? params["cwd"] : "";
        if (cwd && existsSync(join(cwd, ".clanky-fail-fork"))) {
          throw Object.assign(new Error("Synthetic fork failure"), { code: -32000 });
        }
        const forked = await this.store.forkThread(params);
        return {
          result: {
            thread: buildThread(forked, true),
            model: forked.model,
            modelProvider: "openai",
            serviceTier: null,
          },
        };
      }
      case "thread/resume":
        return { result: this.resumeThread(params) };
      case "thread/read":
        return { result: this.readThread(params) };
      case "thread/list":
        return { result: { data: typeof params["ancestorThreadId"] === "string"
          ? this.store.childThreads(params["ancestorThreadId"]).map((thread) => buildThread(thread)) : [],
          nextCursor: null, backwardsCursor: null } };
      case "thread/turns/list":
        return { result: this.listTurns(params) };
      case "thread/items/list":
        if (this.overloadHistory && params["sortDirection"] === "asc") {
          this.overloadHistory = false;
          throw Object.assign(new Error("History unavailable"), { code: -32001 });
        }
        return { result: this.listItems(params) };
      case "thread/backgroundTerminals/list":
        return {
          result: {
            data: (this.store.getThread(params).backgroundTerminals ?? []).map((terminal) => ({
              ...terminal, osPid: 4242, cpuPercent: 0, rssKb: null,
            })),
          },
        };
      case "thread/backgroundTerminals/terminate":
        return { result: { terminated: await this.store.terminateBackgroundTerminal(params) } };
      case "thread/delete":
        return { result: {}, deletedThreadId: await this.store.deleteThread(params) };
      case "turn/start":
        return this.startTurn(params);
      case "turn/interrupt":
        return { result: {}, interruptedTurn: await this.store.interruptTurn(params) };
      default:
        throw Object.assign(new Error(`Unsupported Codex fixture method: ${method}`), { code: -32601 });
    }
  }

  private resumeThread(params: Record<string, unknown>): Record<string, unknown> {
    const thread = this.store.resumeThread(params);
    return {
      thread: buildThread(thread, params["excludeTurns"] !== true),
      model: thread.model,
      modelProvider: "openai",
      serviceTier: null,
    };
  }

  private readThread(params: Record<string, unknown>): Record<string, unknown> {
    const thread = this.store.getThread(params);
    return { thread: buildThread(thread, params["includeTurns"] === true) };
  }

  private listTurns(params: Record<string, unknown>): Record<string, unknown> {
    const thread = this.store.getThread(params);
    const turns = params["sortDirection"] === "asc" ? thread.turns : [...thread.turns].reverse();
    return this.page(turns.map((turn) => params["itemsView"] === "notLoaded"
      ? { ...buildTurn(turn), items: [], itemsView: "notLoaded" }
      : buildTurn(turn)), params);
  }

  private listItems(params: Record<string, unknown>): Record<string, unknown> {
    const thread = this.store.getThread(params);
    const turn = thread.turns.find((entry) => entry.id === params["turnId"]);
    if (!turn) throw new Error("The requested native turn does not exist.");
    const items = params["sortDirection"] === "asc" ? turn.items : [...turn.items].reverse();
    return this.page(items.map((item) => {
      const id = isRecord(item) && typeof item["id"] === "string" ? item["id"] : "";
      return {
        turnId: turn.id, item,
        startedAtMs: turn.itemTimes[id]?.startedAtMs ?? null,
        completedAtMs: turn.itemTimes[id]?.completedAtMs ?? null,
      };
    }), params);
  }

  private page(data: unknown[], params: Record<string, unknown>): Record<string, unknown> {
    const start = Number(params["cursor"] ?? 0);
    const limit = typeof params["limit"] === "number" ? params["limit"] : 100;
    const end = Math.min(data.length, start + limit);
    return {
      data: data.slice(start, end),
      nextCursor: end < data.length ? String(end) : null,
      backwardsCursor: null,
    };
  }

  private async startTurn(params: Record<string, unknown>): Promise<CodexDispatchResult> {
    if (Array.isArray(params["input"]) && JSON.stringify(params["input"]).includes("Fail turn/start with an uncertain RPC error")) {
      throw Object.assign(new Error("Synthetic uncertain turn/start failure"), { code: -32000 });
    }
    const turn = await this.store.beginTurn(params);
    return { result: { turn: buildTurn(turn.turn) }, turn };
  }
}
