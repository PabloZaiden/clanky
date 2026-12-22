import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { E2EApplication } from "./support/application";
import { pollUntil } from "./support/polling";
import { LIFECYCLE_TIMEOUT_MS } from "./support/timeouts";

test("a user keeps a published visual after its source is removed and the server restarts", async () => {
  const application = await E2EApplication.create();
  try {
    await application.start();
    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");
    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST", body: JSON.stringify({
        name: "Visual project", directory: application.runDirectory, executionHost: host.ref,
        workspaceType: "directory", allowWorktrees: false, allowClankyContext: false,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;
    const model = (await application.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${workspace.id}`,
    )).data.find((entry) => entry.connected);
    if (!model) throw new Error("Native provider model unavailable");
    const chat = (await application.json<{ config: { id: string } }>("/api/chats", {
      method: "POST", body: JSON.stringify({
        name: "A visual reply", workspaceId: workspace.id, useWorktree: false,
        model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
      }),
    }, 201)).data;
    const htmlPath = join(application.runDirectory, "comparison.html");
    const imagePath = join(application.runDirectory, "comparison.svg");
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><rect width="100" height="40" fill="royalblue"/></svg>';
    await Bun.write(imagePath, svg);
    await Bun.write(htmlPath, '<!doctype html><html><head></head><body><h1>Project comparison</h1><img src="comparison.svg" alt="Comparison"><img src="https://images.example.com/external.png" alt="External"></body></html>');
    await application.json(`/api/chats/${chat.config.id}/messages`, {
      method: "POST", body: JSON.stringify({
        message: `Show the project comparison.\nControl request: ${JSON.stringify([{
          name: "clanky_html_render", input: { path: htmlPath, title: "Project comparison", height: 240 },
        }])}`,
      }),
    });
    const snapshotPath = `/api/chats/${chat.config.id}/snapshot?full=1`;
    type Reference = { chatId: string; id: string; title: string };
    async function readReference(signal?: AbortSignal) {
      const snapshot = (await application.json<{
        transcript: { logs: Array<{ details?: { htmlRender?: Reference } }> };
      }>(snapshotPath, { signal })).data;
      return snapshot.transcript.logs.find((entry) => entry.details?.htmlRender)?.details?.htmlRender;
    }
    const published = await pollUntil(readReference, (value): value is Reference => value !== undefined,
      { description: "published inline comparison", timeoutMs: LIFECYCLE_TIMEOUT_MS });
    await rm(htmlPath);
    await rm(imagePath);
    await application.restart();
    const restored = await readReference();
    if (!restored) throw new Error("Restored artifact reference unavailable");
    expect(restored).toMatchObject({ chatId: chat.config.id, id: published.id, title: "Project comparison" });
    const response = await application.request(`/api/chats/${restored.chatId}/html-renders/${restored.id}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Project comparison");
    expect(html).toContain(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`);
    expect(html).toContain("https://images.example.com/external.png");
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
