import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { E2E_IMAGE_DATA, IMAGE_RECEIPT } from "./providers/image-input";
import { E2EApplication } from "./support/application";
import { pollUntil } from "./support/polling";

interface SnapshotMessage {
  id: string;
  role: string;
  content: string;
  attachments?: Array<{
    id: string;
    filename: string;
    mimeType: string;
    size: number;
    resourceUrl?: string;
    data?: string;
    blobId?: string;
  }>;
}

interface ChatSnapshot {
  state: { status: string };
  transcript: {
    messages: SnapshotMessage[];
  };
}

async function findFilesByName(root: string, targetName: string): Promise<string[]> {
  const matches: string[] = [];
  async function walk(directory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name === targetName) {
        matches.push(fullPath);
      }
    }
  }
  await walk(root);
  return matches;
}

async function uploadAttachmentInChunks(
  application: E2EApplication,
  chatId: string,
  filename: string,
  mimeType: string,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<{
  id: string;
  blobId: string;
  filename: string;
  mimeType: string;
  size: number;
}> {
  const basePath = `/api/chats/${encodeURIComponent(chatId)}/attachments/upload`;
  const created = (await application.json<{
    uploadId: string;
    chunkSize: number;
    receivedBytes: number;
    size: number;
  }>(basePath, {
    method: "POST",
    body: JSON.stringify({
      filename,
      mimeType,
      size: bytes.byteLength,
    }),
  }, 201)).data;

  expect(created.receivedBytes).toBe(0);
  expect(created.size).toBe(bytes.byteLength);

  let offset = 0;
  let replayedFirstChunk = false;
  while (offset < bytes.byteLength) {
    const end = Math.min(bytes.byteLength, offset + created.chunkSize);
    const slice = bytes.subarray(offset, end);
    const chunkRes = (await application.json<{
      uploadId: string;
      bytesWritten: number;
      receivedBytes: number;
      nextOffset: number;
    }>(`${basePath}/chunk?uploadId=${encodeURIComponent(created.uploadId)}&offset=${offset}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: slice,
    })).data;
    expect(chunkRes.bytesWritten).toBe(slice.byteLength);
    expect(chunkRes.nextOffset).toBe(end);
    // Simulate a lost HTTP response by replaying the first committed chunk identically.
    if (!replayedFirstChunk) {
      replayedFirstChunk = true;
      const replayRes = (await application.json<{
        uploadId: string;
        bytesWritten: number;
        receivedBytes: number;
        nextOffset: number;
      }>(`${basePath}/chunk?uploadId=${encodeURIComponent(created.uploadId)}&offset=${offset}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: slice,
      })).data;
      expect(replayRes.bytesWritten).toBe(slice.byteLength);
      expect(replayRes.nextOffset).toBe(end);
    }
    offset = chunkRes.nextOffset;
  }

  const completed = (await application.json<{
    attachment: {
      id: string;
      blobId: string;
      filename: string;
      mimeType: string;
      size: number;
    };
  }>(`${basePath}/complete`, {
    method: "POST",
    body: JSON.stringify({ uploadId: created.uploadId }),
  })).data;

  return completed.attachment;
}

test("a user uploads a >20 MiB video and image in binary chunks, downloads them across restarts, and cleans up on permanent deletion", async () => {
  const application = await E2EApplication.create();
  try {
    await application.start();

    const host = (await application.json<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .data.find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");

    const workspace = (await application.json<{ id: string }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({
        name: "Large attachments project",
        directory: application.runDirectory,
        executionHost: host.ref,
        workspaceType: "directory",
        allowWorktrees: false,
        allowClankyContext: false,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }),
    }, 201)).data;

    const model = (await application.json<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${workspace.id}`,
    )).data.find((entry) => entry.connected);
    if (!model) throw new Error("Native provider model unavailable");

    const chat = (await application.json<{ config: { id: string } }>("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        name: "Video upload chat",
        workspaceId: workspace.id,
        useWorktree: false,
        model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
      }),
    }, 201)).data;
    const chatId = chat.config.id;

    // 1. Cancelled upload cannot be completed.
    const cancelBase = `/api/chats/${encodeURIComponent(chatId)}/attachments/upload`;
    const cancelledSession = (await application.json<{ uploadId: string }>(cancelBase, {
      method: "POST",
      body: JSON.stringify({ filename: "aborted.mp4", mimeType: "video/mp4", size: 1024 }),
    }, 201)).data;
    await application.json(`${cancelBase}/cancel`, {
      method: "POST",
      body: JSON.stringify({ uploadId: cancelledSession.uploadId }),
    });
    const completeCancelled = await application.request(`${cancelBase}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uploadId: cancelledSession.uploadId }),
    });
    expect(completeCancelled.status).toBe(404);

    // 2. Upload a 25 MiB synthetic video (> old 20 MiB cap) and a PNG image via chunked upload.
    const videoSize = 25 * 1024 * 1024;
    const videoBytes = new Uint8Array(videoSize);
    for (let i = 0; i < videoSize; i += 4096) {
      videoBytes[i] = (i / 4096) & 0xff;
      videoBytes[i + 1] = ((i / 4096) >> 8) & 0xff;
    }
    const expectedVideoSha256 = createHash("sha256").update(videoBytes).digest("hex");
    const pngBytes = new Uint8Array(Buffer.from(E2E_IMAGE_DATA, "base64"));

    const videoAttachment = await uploadAttachmentInChunks(
      application,
      chatId,
      "demo-video.mp4",
      "video/mp4",
      videoBytes,
    );
    const imageAttachment = await uploadAttachmentInChunks(
      application,
      chatId,
      "frame.png",
      "image/png",
      pngBytes,
    );

    expect(videoAttachment.size).toBe(videoSize);
    expect(imageAttachment.size).toBe(pngBytes.byteLength);

    // 3. Send message referencing both uploaded blob attachments.
    await application.json(`/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        message: "Analyze this large video and thumbnail.",
        attachments: [videoAttachment, imageAttachment],
      }),
    });

    const snapshotPath = `/api/chats/${encodeURIComponent(chatId)}/snapshot?full=1`;
    const completedSnapshot = await pollUntil(
      async () => (await application.json<ChatSnapshot>(snapshotPath)).data,
      (snapshot) => snapshot.state.status === "idle"
        && snapshot.transcript.messages.some((message) => message.role === "assistant"),
      { description: "chat completion with >20 MiB attachment", timeoutMs: 20_000 },
    );

    const assistantMessage = completedSnapshot.transcript.messages.find((m) => m.role === "assistant");
    expect(assistantMessage?.content).toContain(IMAGE_RECEIPT);

    const userMessage = completedSnapshot.transcript.messages.find((m) => m.role === "user");
    expect(userMessage?.attachments?.length).toBe(2);
    const projectedVideo = userMessage!.attachments!.find((a) => a.filename === "demo-video.mp4");
    const projectedImage = userMessage!.attachments!.find((a) => a.filename === "frame.png");
    expect(projectedVideo?.resourceUrl).toBeTruthy();
    expect(projectedVideo?.data).toBeUndefined();
    expect(projectedVideo?.blobId).toBeUndefined();
    expect(projectedImage?.resourceUrl).toBeTruthy();
    expect(projectedImage?.blobId).toBeUndefined();

    // 4. Verify the 25 MiB video was materialized byte-for-byte on the execution host.
    const materializedFiles = await findFilesByName(
      join(application.runDirectory, ".clanky-attachments"),
      "demo-video.mp4",
    );
    expect(materializedFiles.length).toBe(1);
    const materializedBytes = await readFile(materializedFiles[0]!);
    expect(materializedBytes.byteLength).toBe(videoSize);
    expect(createHash("sha256").update(materializedBytes).digest("hex")).toBe(expectedVideoSha256);

    // 5. Verify legacy inline Base64 attachment submission still works.
    await application.json(`/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        message: "Legacy inline image turn.",
        attachments: [{
          id: "legacy-inline-1",
          filename: "legacy.png",
          mimeType: "image/png",
          size: pngBytes.byteLength,
          data: E2E_IMAGE_DATA,
        }],
      }),
    });
    await pollUntil(
      async () => (await application.json<ChatSnapshot>(snapshotPath)).data,
      (snapshot) => snapshot.state.status === "idle"
        && snapshot.transcript.messages.filter((message) => message.role === "assistant").length >= 2,
      { description: "legacy inline attachment turn completion", timeoutMs: 15_000 },
    );

    // 6. Restart server and verify streaming download of the 25 MiB video + image ETag 304.
    await application.restart();

    const videoDownload = await application.request(projectedVideo!.resourceUrl!);
    expect(videoDownload.status).toBe(200);
    expect(videoDownload.headers.get("x-clanky-download-size")).toBe(String(videoSize));
    const downloadedHash = createHash("sha256");
    let downloadedBytes = 0;
    const reader = videoDownload.body!.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      downloadedBytes += value.byteLength;
      downloadedHash.update(value);
    }
    expect(downloadedBytes).toBe(videoSize);
    expect(downloadedHash.digest("hex")).toBe(expectedVideoSha256);

    const imageDownload = await application.request(projectedImage!.resourceUrl!);
    expect(imageDownload.status).toBe(200);
    const imageEtag = imageDownload.headers.get("etag");
    expect(imageEtag).toBeTruthy();
    const imageNotModified = await application.request(projectedImage!.resourceUrl!, {
      headers: { "If-None-Match": imageEtag! },
    });
    expect(imageNotModified.status).toBe(304);

    // 7. Trash and permanently delete the chat, verifying materialized files and downloads are gone.
    await application.json(`/api/chats/${encodeURIComponent(chatId)}`, { method: "DELETE" });
    await application.json(`/api/trash/${encodeURIComponent(chatId)}`, { method: "DELETE" });

    const remainingFiles = await findFilesByName(
      join(application.runDirectory, ".clanky-attachments"),
      "demo-video.mp4",
    );
    expect(remainingFiles.length).toBe(0);

    const deletedDownload = await application.request(projectedVideo!.resourceUrl!);
    expect(deletedDownload.status).toBe(404);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
}, 60_000);
