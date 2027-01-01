import { expect, test } from "bun:test";
import { E2EApplication } from "./support/application";
import { waitForIdleSnapshot, type Snapshot } from "./support/chat-snapshot";
import { createLocalChat, createLocalWorkspace } from "./support/local-chat";

interface WorkspaceSecretMetadata {
  id: string;
  name: string;
}

interface SecretFileReport {
  path: string;
  expiresAt: number;
  mode: number;
  sha256: string;
  bytes: number;
}

function sha256(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function lastAssistantMessage(snapshot: Snapshot) {
  const message = snapshot.transcript.messages.findLast((entry) => entry.role === "assistant");
  if (!message?.id) {
    throw new Error(`Expected assistant message, observed: ${JSON.stringify(snapshot.transcript.messages)}`);
  }
  return message;
}

function parseReport<T>(snapshot: Snapshot, prefix: string): T {
  const content = lastAssistantMessage(snapshot).content;
  if (!content.startsWith(prefix)) {
    throw new Error(`Expected "${prefix}...", observed: ${content}`);
  }
  return JSON.parse(content.slice(prefix.length)) as T;
}

test("workspace secrets are listed and resolved to a private file without leaking values", async () => {
  const application = await E2EApplication.create();
  try {
    await application.start();
    const { workspace, connected } = await createLocalWorkspace(application, {
      name: "Secrets Workspace",
      adapter: "copilot",
      provider: "copilot",
      allowClankyContext: false,
    });
    const secretsPath = `/api/workspaces/${encodeURIComponent(workspace.id)}/secrets`;
    const secretValue = "clanky-deploy-token-9911";

    const created = (await application.json<WorkspaceSecretMetadata>(secretsPath, {
      method: "POST",
      body: JSON.stringify({ name: "deploy-token", value: secretValue }),
    }, 201)).data;
    expect(created.name).toBe("deploy-token");
    expect(JSON.stringify(created)).not.toContain(secretValue);

    const listed = (await application.json<{ secrets: WorkspaceSecretMetadata[] }>(secretsPath)).data;
    expect(listed.secrets.map((entry) => entry.name)).toEqual(["deploy-token"]);
    expect(JSON.stringify(listed)).not.toContain(secretValue);

    const chat = await createLocalChat(application, workspace.id, connected, "Secrets Chat");
    const chatPath = `/api/chats/${encodeURIComponent(chat.id)}`;

    await application.json(`${chatPath}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: "List secrets request" }),
    });
    const listSnapshot = await waitForIdleSnapshot(application, chat.id, "interactive list secrets");
    expect(parseReport<{ secrets: string[] }>(listSnapshot, "Secrets listed: ")).toEqual({
      secrets: ["deploy-token"],
    });
    expect(JSON.stringify(listSnapshot)).not.toContain(secretValue);

    await application.json(`${chatPath}/messages`, {
      method: "POST",
      body: JSON.stringify({
        message: `Secret request: ${JSON.stringify({
          identifier: "deploy-token",
          label: "Deploy token",
          reason: "Authenticate deployment CLI.",
        })}`,
      }),
    });
    const resolvedSnapshot = await waitForIdleSnapshot(application, chat.id, "auto-resolve workspace secret");
    const report = parseReport<SecretFileReport>(resolvedSnapshot, "Secret file used: ");
    expect(report.mode).toBe(0o600);
    expect(report.sha256).toBe(sha256(secretValue));
    expect(report.bytes).toBe(Buffer.byteLength(secretValue, "utf8"));
    expect(JSON.stringify(resolvedSnapshot)).not.toContain(secretValue);

    await application.json(`${secretsPath}/${encodeURIComponent(created.id)}`, { method: "DELETE" });
    expect((await application.json<{ secrets: WorkspaceSecretMetadata[] }>(secretsPath)).data.secrets).toEqual([]);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
