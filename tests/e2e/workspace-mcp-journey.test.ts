import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { E2EApplication } from "./support/application";
import { startWithPasskeyOwner } from "./support/passkey";

interface McpServerView {
  id: string;
  hasCredentials: boolean;
  status: string;
  tools: Array<{ name: string; description?: string }>;
}

async function installStdioServer(bin: string, command: string) {
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, command), `#!${process.execPath}
const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const { method, id } = JSON.parse(line);
  const send = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") {
    send({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "stdio", version: "1" } });
  } else if (method === "tools/list") {
    const ready = process.env.STDIO_SECRET === "secret-v1";
    send({ tools: ready ? [{ name: "workspace_ping", description: process.cwd() }] : [] });
  }
});
`, { mode: 0o700 });
}

test("a workspace configures and verifies a stdio MCP server without exposing credentials", async () => {
  const application = await E2EApplication.create();
  try {
    const { json: authedJson } = await startWithPasskeyOwner(application);
    const host = (await authedJson<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");

    const directory = join(application.runDirectory, "mcp-workspace");
    await mkdir(directory);
    const { id: workspaceId } = await authedJson<{ id: string }>("/api/workspaces", "POST", {
      name: "MCP Workspace",
      directory,
      executionHost: host.ref,
      workspaceType: "directory",
      allowWorktrees: false,
      serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
    }, 201);
    const servers = `/api/workspaces/${workspaceId}/mcp-servers`;

    const bin = join(directory, "bin");
    const cwd = join(directory, "tools");
    const command = "clanky-local-mcp";
    await mkdir(cwd);
    await installStdioServer(bin, command);

    const { server: stdio } = await authedJson<{ server: McpServerView }>(servers, "POST", {
      name: "Local Stdio MCP",
      transport: "stdio",
      stdio: { command, cwd, args: [] },
      credentials: {
        env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, STDIO_SECRET: "secret-v1" },
      },
    }, 201);
    expect(stdio.hasCredentials).toBe(true);
    expect(JSON.stringify(stdio)).not.toContain("secret-v1");

    const { server: verified } = await authedJson<{ server: McpServerView }>(`${servers}/${stdio.id}/verify`, "POST");
    expect(verified.status).toBe("connected");
    const ping = verified.tools.find((tool) => tool.name === "workspace_ping");
    if (!ping?.description) throw new Error("Local MCP did not return its tool");
    expect(await realpath(ping.description)).toBe(await realpath(cwd));

    const listed = await authedJson<{ servers: McpServerView[] }>(servers);
    expect(listed.servers.map((server) => server.id)).toEqual([stdio.id]);
    expect(JSON.stringify(listed)).not.toContain("secret-v1");
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
