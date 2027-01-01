import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import {
  compiledClankyCommand,
  meshJsonRequest,
  restartMeshNode,
  runMeshCleanup,
  startMeshNode,
  startTlsProxy,
  stopMeshNode,
  stopTlsProxy,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { getMeshTestTls } from "./support/mesh-tls";
import { pollUntil } from "./support/polling";
import { currentEnvironment, findFreeLoopbackPort, waitForExit } from "./support/process";
import { MESH_OPERATION_TIMEOUT_MS } from "./support/timeouts";

interface PairingStatus {
  controllerFingerprint: string;
  relays: Array<{ name: string; connected: boolean; relayFingerprint: string }>;
}

interface RelayProcess {
  child: Bun.Subprocess;
  stderr: Promise<string>;
}

function spawnRelay(
  { command, relayHome, dataDir, port }: { command: string[]; relayHome: string; dataDir: string; port: number },
  bootstrap: { CLANKY_RELAY_CONTROLLER_FINGERPRINT: string | undefined; CLANKY_RELAY_IDENTITY_BOOTSTRAP?: string | undefined },
): RelayProcess {
  const child = Bun.spawn([...command, "relay"], {
    env: currentEnvironment({
      HOME: relayHome,
      CLANKY_DATA_DIR: dataDir,
      CLANKY_HOST: "127.0.0.1",
      CLANKY_PORT: String(port),
      CLANKY_TRUST_PROXY: "true",
      ...bootstrap,
      CLANKY_DATABASE_URL: undefined,
    }),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  return { child, stderr: new Response(child.stderr).text() };
}

async function waitForRelay({ child, stderr }: RelayProcess, port: number): Promise<void> {
  await pollUntil(async () => {
    if (child.exitCode !== null) throw new Error(`Relay startup failed: ${await stderr}`);
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1_000),
    }).catch(() => undefined);
    await response?.body?.cancel();
    return response?.ok === true;
  }, Boolean, { description: "relay to listen" });
}

async function stopRelay(relay: RelayProcess | undefined): Promise<void> {
  if (!relay) return;
  if (relay.child.exitCode === null) {
    relay.child.kill();
    if (!await waitForExit(relay.child, 3_000)) relay.child.kill("SIGKILL");
  }
  await Promise.all([relay.child.exited, relay.stderr]);
}

test("an upgraded relay reconnects to its paired controller without the legacy identity file", async () => {
  const directory = join(process.cwd(), ".cache", `relay-persistence-${randomUUID()}`);
  const dataDir = join(directory, "relay-data");
  const legacyFile = join(dataDir, "relay-identity.json");
  const proxy: Pick<ManagedMeshNode, "dataDir" | "meshEndpoint" | "tlsProxy"> = { dataDir };
  let relay: RelayProcess | undefined;
  let controller: ManagedMeshNode | undefined;
  let failure: unknown;
  try {
    const relayHome = join(directory, "relay-home");
    const controllerHome = join(directory, "controller-home");
    await Promise.all([dataDir, relayHome, controllerHome].map(
      (path) => mkdir(path, { recursive: true, mode: 0o700 }),
    ));
    const keys = generateKeyPairSync("ed25519");
    const publicKey = keys.publicKey.export({ format: "pem", type: "spki" });
    const der = keys.publicKey.export({ format: "der", type: "spki" });
    const fingerprint = `sha256:${createHash("sha256").update(der).digest("hex")}`;
    const legacy = JSON.stringify({
      version: 1,
      publicKey,
      privateKey: keys.privateKey.export({ format: "pem", type: "pkcs8" }),
      fingerprint,
      createdAt: new Date().toISOString(),
    });
    await writeFile(legacyFile, legacy, { mode: 0o600 });

    const command = await compiledClankyCommand();
    controller = await startMeshNode({
      role: "controller",
      command,
      environment: { HOME: controllerHome, CLANKY_DATABASE_URL: undefined },
    });
    const port = await findFreeLoopbackPort();
    const status = await meshJsonRequest<PairingStatus>(controller, "/api/mesh/relay");
    expect(status.status).toBe(200);
    const relayOptions = { command, relayHome, dataDir, port };
    const bootstrap = {
      CLANKY_RELAY_CONTROLLER_FINGERPRINT: status.body.controllerFingerprint,
      CLANKY_RELAY_IDENTITY_BOOTSTRAP: fingerprint,
    };
    relay = spawnRelay(relayOptions, bootstrap);
    await waitForRelay(relay, port);
    await startTlsProxy(proxy, port);
    const relayUrl = proxy.meshEndpoint!;
    const paired = await meshJsonRequest<PairingStatus>(controller, "/api/mesh/relay", {
      body: { name: "test-relay", relayUrl },
    });
    expect(paired.status).toBe(201);
    const migratedRelayFingerprint = paired.body.relays[0]?.relayFingerprint;
    if (!migratedRelayFingerprint) {
      throw new Error("Missing relay fingerprint after pairing");
    }
    expect(migratedRelayFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(migratedRelayFingerprint).not.toBe(fingerprint);

    const pairedController = controller;
    async function waitForConnection(connected: boolean): Promise<void> {
      await pollUntil(
        (signal) => meshJsonRequest<PairingStatus>(pairedController, "/api/mesh/relay", { signal }),
        ({ status, body }) => status === 200 && body.relays.some((entry) =>
          entry.name === "test-relay" && entry.relayFingerprint === migratedRelayFingerprint
          && entry.connected === connected),
        {
          description: `existing relay pairing to be ${connected ? "connected" : "disconnected"}`,
          timeoutMs: MESH_OPERATION_TIMEOUT_MS,
          formatLastObserved: ({ status, body }) => `HTTP ${status}, connected: ${body.relays?.map((entry) => entry.connected).join(", ")}`,
        },
      );
    }
    await waitForConnection(true);
    await stopRelay(relay);
    await waitForConnection(false);
    const backup = join(directory, "relay-identity.backup.json");
    await rename(legacyFile, backup);
    expect(await Bun.file(backup).text() === legacy).toBe(true);

    // After initial pairing is persisted in the relay DB, restarting without the legacy
    // file or bootstrap env vars keeps the migrated P-384 identity and reconnects.
    relay = spawnRelay(relayOptions, {
      CLANKY_RELAY_CONTROLLER_FINGERPRINT: undefined,
      CLANKY_RELAY_IDENTITY_BOOTSTRAP: undefined,
    });
    await waitForRelay(relay, port);
    const tls = await getMeshTestTls();
    const descriptor = await meshJsonRequest<{
      fingerprint: string;
      signingKeyMigration?: { previousFingerprint: string; nextFingerprint: string };
    }>(
      { baseUrl: relayUrl, dataDir, tlsCertificate: tls.certificate }, "/.well-known/clanky-mesh",
    );
    expect(descriptor.status).toBe(200);
    expect(descriptor.body.fingerprint).toBe(migratedRelayFingerprint);
    expect(descriptor.body.signingKeyMigration?.previousFingerprint).toBe(fingerprint);
    expect(descriptor.body.signingKeyMigration?.nextFingerprint).toBe(migratedRelayFingerprint);
    const relayHealth = await meshJsonRequest<{
      ok: boolean;
      cryptoMigration?: {
        relaySigningAlgorithm: string;
        controllerMigrated: boolean;
        controllerKeyAlgorithm: string | null;
      };
    }>({ baseUrl: `http://127.0.0.1:${port}`, dataDir }, "/api/health");
    expect(relayHealth.status).toBe(200);
    expect(relayHealth.body.ok).toBe(true);
    expect(relayHealth.body.cryptoMigration?.relaySigningAlgorithm).toBe("p384");
    expect(relayHealth.body.cryptoMigration?.controllerKeyAlgorithm).toBe("p384");
    expect(relayHealth.body.cryptoMigration?.controllerMigrated).toBe(true);
    await waitForConnection(true);

    // A v8 worker discovering the upgraded relay must see generation 8 advertised
    // for both the relay and the connected v9 controller.
    const v8Descriptor = await meshJsonRequest<{
      protocolVersion: number;
      negotiatedProtocolVersion: number | null;
      supportedProtocolVersions: number[];
      controllerSupportedProtocolVersions?: number[];
    }>(
      { baseUrl: relayUrl, dataDir, tlsCertificate: tls.certificate },
      "/.well-known/clanky-mesh",
      { headers: { "x-clanky-mesh-protocol-versions": "8" } },
    );
    expect(v8Descriptor.status).toBe(200);
    expect(v8Descriptor.body.protocolVersion).toBe(8);
    expect(v8Descriptor.body.negotiatedProtocolVersion).toBe(8);
    expect(v8Descriptor.body.supportedProtocolVersions).toEqual([9, 8]);
    expect(v8Descriptor.body.controllerSupportedProtocolVersions).toEqual([9, 8]);

    // Restarting with the original pre-migration bootstrap env vars still set also succeeds.
    await stopRelay(relay);
    await waitForConnection(false);
    relay = spawnRelay(relayOptions, bootstrap);
    await waitForRelay(relay, port);
    await waitForConnection(true);

    // Starting with an unrelated third controller fingerprint fails closed.
    await stopRelay(relay);
    const { child: mismatch, stderr } = spawnRelay(relayOptions, {
      CLANKY_RELAY_CONTROLLER_FINGERPRINT: `sha256:${"0".repeat(64)}`,
    });
    try {
      expect(await waitForExit(mismatch, 5_000), "Relay must reject an unrelated controller on its own").toBe(true);
      expect(mismatch.signalCode).toBeNull();
      expect(await mismatch.exited).not.toBe(0);
    } finally {
      if (mismatch.exitCode === null && mismatch.signalCode === null) mismatch.kill("SIGKILL");
      await Promise.all([mismatch.exited, stderr]);
    }
  } catch (error) {
    failure = error;
  } finally {
    await runMeshCleanup([
      () => stopTlsProxy(proxy), () => stopRelay(relay), () => controller && stopMeshNode(controller),
      () => rm(directory, { recursive: true, force: true }),
    ], failure);
  }
});

test("relay preserves migrated P-384 worker across stale Ed25519 authorization snapshots while enforcing revocation and rotation", async () => {
  const directory = join(process.cwd(), ".cache", `relay-migration-auth-${randomUUID()}`);
  const dataDir = join(directory, "relay-data");
  const relayHome = join(directory, "relay-home");
  let relay: RelayProcess | undefined;
  const sockets: WebSocket[] = [];
  let failure: unknown;

  function makeSigningKey(algorithm: "ed25519" | "p384") {
    const pair = algorithm === "ed25519"
      ? generateKeyPairSync("ed25519")
      : generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const publicKey = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
    const der = pair.publicKey.export({ format: "der", type: "spki" });
    const fingerprint = `sha256:${createHash("sha256").update(der).digest("hex")}`;
    return {
      publicKey,
      fingerprint,
      signPayload(payload: string): string {
        const data = Buffer.from(payload, "utf8");
        const signature = algorithm === "ed25519"
          ? sign(null, data, pair.privateKey)
          : sign("sha384", data, { key: pair.privateKey, dsaEncoding: "ieee-p1363" });
        return signature.toString("base64url");
      },
    };
  }

  function createMigrationProof(
    nodeId: string,
    previous: ReturnType<typeof makeSigningKey>,
    next: ReturnType<typeof makeSigningKey>,
  ) {
    const issuedAt = Date.now();
    const payload = JSON.stringify([
      "clanky-signing-key-migration-v1",
      "mesh-node",
      nodeId,
      previous.fingerprint,
      next.fingerprint,
      issuedAt,
    ]);
    return {
      version: 1 as const,
      scope: "mesh-node" as const,
      nodeId,
      previousPublicKey: previous.publicKey,
      previousFingerprint: previous.fingerprint,
      nextPublicKey: next.publicKey,
      nextFingerprint: next.fingerprint,
      issuedAt,
      previousSignature: previous.signPayload(payload),
      nextSignature: next.signPayload(payload),
    };
  }

  interface RelayControlFrame {
    type?: string;
    challengeId?: string;
    nonce?: string;
    relayFingerprint?: string;
    expiresAt?: string;
    path?: string;
    transactionId?: string;
    workerCount?: number;
    clientCount?: number;
    requestId?: string;
    streamId?: string;
  }

  interface ControlPeer {
    ws: WebSocket;
    nextFrame(timeoutMs?: number): Promise<RelayControlFrame>;
    waitForClose(timeoutMs?: number): Promise<{ code: number; reason: string }>;
  }

  function openControl(port: number): ControlPeer {
    const BunWebSocket = WebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const ws = new BunWebSocket(
      `ws://127.0.0.1:${port}/api/mesh/relay/control?protocolVersion=9`,
      { headers: { "x-forwarded-proto": "https" } },
    );
    sockets.push(ws);
    const queue: RelayControlFrame[] = [];
    const waiters: Array<{ resolve: (frame: RelayControlFrame) => void; reject: (error: Error) => void }> = [];
    let closedEvent: { code: number; reason: string } | undefined;
    const closeWaiters: Array<(event: { code: number; reason: string }) => void> = [];
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as RelayControlFrame;
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(frame);
      else queue.push(frame);
    });
    ws.addEventListener("close", (event) => {
      closedEvent = { code: event.code, reason: event.reason };
      while (waiters.length > 0) {
        waiters.shift()!.reject(new Error(`Relay socket closed (${event.code}: ${event.reason})`));
      }
      while (closeWaiters.length > 0) closeWaiters.shift()!(closedEvent);
    });
    return {
      ws,
      nextFrame(timeoutMs = 5_000) {
        if (queue.length > 0) return Promise.resolve(queue.shift()!);
        if (closedEvent) {
          return Promise.reject(new Error(`Relay socket already closed (${closedEvent.code}: ${closedEvent.reason})`));
        }
        return new Promise((resolve, reject) => {
          const waiter = {
            resolve(frame: RelayControlFrame) {
              clearTimeout(timer);
              resolve(frame);
            },
            reject(error: Error) {
              clearTimeout(timer);
              reject(error);
            },
          };
          const timer = setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error("Timed out waiting for relay frame"));
          }, timeoutMs);
          waiters.push(waiter);
        });
      },
      waitForClose(timeoutMs = 5_000) {
        if (closedEvent) return Promise.resolve(closedEvent);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Timed out waiting for relay close")), timeoutMs);
          closeWaiters.push((event) => {
            clearTimeout(timer);
            resolve(event);
          });
        });
      },
    };
  }

  async function authenticatePeer(
    peer: ControlPeer,
    role: "controller" | "worker",
    nodeId: string,
    key: ReturnType<typeof makeSigningKey>,
    signingKeyMigration?: ReturnType<typeof createMigrationProof>,
  ): Promise<void> {
    const challenge = await peer.nextFrame();
    expect(challenge.type).toBe("challenge");
    const unsigned = {
      protocolVersion: 9 as const,
      type: "auth" as const,
      role,
      nodeId,
      publicKey: key.publicKey,
      fingerprint: key.fingerprint,
      challengeId: String(challenge.challengeId),
      nonce: String(challenge.nonce),
      relayFingerprint: String(challenge.relayFingerprint),
      expiresAt: String(challenge.expiresAt),
      ...(signingKeyMigration ? { signingKeyMigration } : {}),
    };
    const payload = JSON.stringify([
      "clanky-mesh-relay-auth-v9",
      9,
      role,
      nodeId,
      key.publicKey,
      key.fingerprint,
      unsigned.challengeId,
      unsigned.nonce,
      unsigned.relayFingerprint,
      unsigned.expiresAt,
      null,
    ]);
    peer.ws.send(JSON.stringify({
      ...unsigned,
      signature: key.signPayload(payload),
    }));
    const ack = await peer.nextFrame();
    expect(ack.type).toBe("auth.ok");
  }

  async function replaceAuthorization(
    controllerPeer: ControlPeer,
    workers: Array<{ nodeId: string; publicKey: string; fingerprint: string }>,
  ): Promise<void> {
    const transactionId = randomUUID();
    const identityBytes = workers.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry), "utf8"), 0);
    controllerPeer.ws.send(JSON.stringify({
      protocolVersion: 9,
      type: "authorization.begin",
      transactionId,
      workerCount: workers.length,
      clientCount: 0,
      identityBytes,
    }));
    if (workers.length > 0) {
      controllerPeer.ws.send(JSON.stringify({
        protocolVersion: 9,
        type: "authorization.chunk",
        transactionId,
        workers,
      }));
    }
    controllerPeer.ws.send(JSON.stringify({
      protocolVersion: 9,
      type: "authorization.commit",
      transactionId,
    }));
    const ack = await controllerPeer.nextFrame();
    expect(ack.type).toBe("authorization.ack");
    expect(ack.transactionId).toBe(transactionId);
    expect(ack.workerCount).toBe(workers.length);
    expect(ack.clientCount).toBe(0);
  }

  try {
    await Promise.all([dataDir, relayHome].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
    const controllerKey = makeSigningKey("p384");
    const controllerNodeId = randomUUID();
    const worker1NodeId = randomUUID();
    const worker2NodeId = randomUUID();
    const worker1Old = makeSigningKey("ed25519");
    const worker1New = makeSigningKey("p384");
    const worker1Other = makeSigningKey("p384");
    const worker2Old = makeSigningKey("ed25519");
    const worker2New = makeSigningKey("p384");

    const port = await findFreeLoopbackPort();
    const command = await compiledClankyCommand();
    relay = spawnRelay({ command, relayHome, dataDir, port }, {
      CLANKY_RELAY_CONTROLLER_FINGERPRINT: controllerKey.fingerprint,
      CLANKY_RELAY_IDENTITY_BOOTSTRAP: "new",
    });
    await waitForRelay(relay, port);

    const controllerPeer = openControl(port);
    await authenticatePeer(controllerPeer, "controller", controllerNodeId, controllerKey);
    const originalWorkers = [
      { nodeId: worker1NodeId, publicKey: worker1Old.publicKey, fingerprint: worker1Old.fingerprint },
      { nodeId: worker2NodeId, publicKey: worker2Old.publicKey, fingerprint: worker2Old.fingerprint },
    ];
    await replaceAuthorization(controllerPeer, originalWorkers);

    const worker1Peer = openControl(port);
    await authenticatePeer(
      worker1Peer,
      "worker",
      worker1NodeId,
      worker1New,
      createMigrationProof(worker1NodeId, worker1Old, worker1New),
    );
    const worker2Peer = openControl(port);
    await authenticatePeer(
      worker2Peer,
      "worker",
      worker2NodeId,
      worker2New,
      createMigrationProof(worker2NodeId, worker2Old, worker2New),
    );

    // Controller pushes a stale Ed25519 snapshot before finishing worker key discovery.
    // Both migrated P-384 workers must stay connected and routable.
    await replaceAuthorization(controllerPeer, originalWorkers);
    for (const [targetNodeId, peer] of [[worker1NodeId, worker1Peer], [worker2NodeId, worker2Peer]] as const) {
      const requestId = randomUUID();
      controllerPeer.ws.send(JSON.stringify({
        protocolVersion: 9,
        type: "stream.request",
        requestId,
        targetNodeId,
        kind: "http",
        method: "GET",
        path: "/api/mesh/internal/protocol",
        headers: {},
      }));
      const offer = await peer.nextFrame();
      expect(offer.type).toBe("stream.offer");
      expect(offer.requestId).toBe(requestId);
      expect(offer.streamId).toBeTruthy();
      expect(offer.path).toBe("/api/mesh/internal/protocol");
      const ticket = await controllerPeer.nextFrame();
      expect(ticket.type).toBe("stream.ticket");
      expect(ticket.requestId).toBe(requestId);
      expect(ticket.streamId).toBe(offer.streamId);
    }

    // Revoking worker2 while still sending stale Ed25519 for worker1 disconnects worker2 only.
    const worker2Close = worker2Peer.waitForClose();
    await replaceAuthorization(controllerPeer, [
      { nodeId: worker1NodeId, publicKey: worker1Old.publicKey, fingerprint: worker1Old.fingerprint },
    ]);
    expect(await worker2Close).toEqual({ code: 4401, reason: "Worker authorization revoked" });

    // Controller catches up to worker1's P-384 key; worker1 remains open.
    await replaceAuthorization(controllerPeer, [
      { nodeId: worker1NodeId, publicKey: worker1New.publicKey, fingerprint: worker1New.fingerprint },
    ]);
    expect(worker1Peer.ws.readyState).toBe(WebSocket.OPEN);

    // Rotating worker1 to an unrelated key still disconnects it with 4401.
    const worker1Close = worker1Peer.waitForClose();
    await replaceAuthorization(controllerPeer, [
      { nodeId: worker1NodeId, publicKey: worker1Other.publicKey, fingerprint: worker1Other.fingerprint },
    ]);
    expect(await worker1Close).toEqual({ code: 4401, reason: "Worker identity changed" });
  } catch (error) {
    failure = error;
  } finally {
    await runMeshCleanup([
      ...sockets.map((socket) => () => socket.close()),
      () => stopRelay(relay),
      () => rm(directory, { recursive: true, force: true }),
    ], failure);
  }
});

test("relay cancels a pending stream ticket immediately when the receiver sends stream.cancel", async () => {
  const directory = join(process.cwd(), ".cache", `relay-receiver-cancel-${randomUUID()}`);
  const dataDir = join(directory, "relay-data");
  const relayHome = join(directory, "relay-home");
  let relay: RelayProcess | undefined;
  const sockets: WebSocket[] = [];
  let failure: unknown;

  function makeP384Key() {
    const pair = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const publicKey = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
    const der = pair.publicKey.export({ format: "der", type: "spki" });
    const fingerprint = `sha256:${createHash("sha256").update(der).digest("hex")}`;
    return {
      publicKey,
      fingerprint,
      signPayload(payload: string): string {
        return sign("sha384", Buffer.from(payload, "utf8"), {
          key: pair.privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64url");
      },
    };
  }

  interface ControlFrame {
    type?: string;
    challengeId?: string;
    nonce?: string;
    relayFingerprint?: string;
    expiresAt?: string;
    requestId?: string;
    streamId?: string;
    ticket?: string;
    credential?: string;
    transactionId?: string;
  }

  function openControl(port: number) {
    const BunWebSocket = WebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const ws = new BunWebSocket(
      `ws://127.0.0.1:${port}/api/mesh/relay/control?protocolVersion=9`,
      { headers: { "x-forwarded-proto": "https" } },
    );
    sockets.push(ws);
    const queue: ControlFrame[] = [];
    const waiters: Array<{ resolve: (frame: ControlFrame) => void; reject: (error: Error) => void }> = [];
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as ControlFrame;
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(frame);
      else queue.push(frame);
    });
    ws.addEventListener("close", (event) => {
      while (waiters.length > 0) {
        waiters.shift()!.reject(new Error(`Relay socket closed (${event.code}: ${event.reason})`));
      }
    });
    return {
      ws,
      nextFrame(timeoutMs = 5_000): Promise<ControlFrame> {
        if (queue.length > 0) return Promise.resolve(queue.shift()!);
        return new Promise((resolve, reject) => {
          const waiter = {
            resolve(frame: ControlFrame) {
              clearTimeout(timer);
              resolve(frame);
            },
            reject(error: Error) {
              clearTimeout(timer);
              reject(error);
            },
          };
          const timer = setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error("Timed out waiting for relay control frame"));
          }, timeoutMs);
          waiters.push(waiter);
        });
      },
    };
  }

  async function auth(
    peer: ReturnType<typeof openControl>,
    role: "controller" | "worker",
    nodeId: string,
    key: ReturnType<typeof makeP384Key>,
  ) {
    const challenge = await peer.nextFrame();
    expect(challenge.type).toBe("challenge");
    const unsigned = {
      protocolVersion: 9 as const,
      type: "auth" as const,
      role,
      nodeId,
      publicKey: key.publicKey,
      fingerprint: key.fingerprint,
      challengeId: String(challenge.challengeId),
      nonce: String(challenge.nonce),
      relayFingerprint: String(challenge.relayFingerprint),
      expiresAt: String(challenge.expiresAt),
    };
    const payload = JSON.stringify([
      "clanky-mesh-relay-auth-v9", 9, role, nodeId, key.publicKey, key.fingerprint,
      unsigned.challengeId, unsigned.nonce, unsigned.relayFingerprint, unsigned.expiresAt, null,
    ]);
    peer.ws.send(JSON.stringify({ ...unsigned, signature: key.signPayload(payload) }));
    expect((await peer.nextFrame()).type).toBe("auth.ok");
  }

  try {
    await Promise.all([dataDir, relayHome].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
    const controllerKey = makeP384Key();
    const workerKey = makeP384Key();
    const controllerNodeId = randomUUID();
    const workerNodeId = randomUUID();

    const port = await findFreeLoopbackPort();
    const command = await compiledClankyCommand();
    relay = spawnRelay({ command, relayHome, dataDir, port }, {
      CLANKY_RELAY_CONTROLLER_FINGERPRINT: controllerKey.fingerprint,
      CLANKY_RELAY_IDENTITY_BOOTSTRAP: "new",
    });
    await waitForRelay(relay, port);

    const controllerPeer = openControl(port);
    await auth(controllerPeer, "controller", controllerNodeId, controllerKey);
    const txId = randomUUID();
    const workerRecord = { nodeId: workerNodeId, publicKey: workerKey.publicKey, fingerprint: workerKey.fingerprint };
    controllerPeer.ws.send(JSON.stringify({
      protocolVersion: 9,
      type: "authorization.begin",
      transactionId: txId,
      workerCount: 1,
      clientCount: 0,
      identityBytes: Buffer.byteLength(JSON.stringify(workerRecord), "utf8"),
    }));
    controllerPeer.ws.send(JSON.stringify({
      protocolVersion: 9,
      type: "authorization.chunk",
      transactionId: txId,
      workers: [workerRecord],
    }));
    controllerPeer.ws.send(JSON.stringify({ protocolVersion: 9, type: "authorization.commit", transactionId: txId }));
    expect((await controllerPeer.nextFrame()).type).toBe("authorization.ack");

    const workerPeer = openControl(port);
    await auth(workerPeer, "worker", workerNodeId, workerKey);

    const requestId = randomUUID();
    controllerPeer.ws.send(JSON.stringify({
      protocolVersion: 9,
      type: "stream.request",
      requestId,
      targetNodeId: workerNodeId,
      kind: "http",
      method: "GET",
      path: "/api/mesh/internal/protocol",
      headers: {},
    }));
    const [ticket, offer] = await Promise.all([controllerPeer.nextFrame(), workerPeer.nextFrame()]);
    expect(ticket.type).toBe("stream.ticket");
    expect(offer.type).toBe("stream.offer");
    expect(offer.requestId).toBe(requestId);

    // Controller opens its data socket and waits for stream.ready.
    const BunWebSocket = WebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const dataUrl = `ws://127.0.0.1:${port}/api/mesh/relay/stream?ticket=${encodeURIComponent(String(ticket.ticket))}&credential=${encodeURIComponent(String(ticket.credential))}`;
    const dataSocket = new BunWebSocket(dataUrl, {
      headers: {
        "x-forwarded-proto": "https",
      },
    });
    sockets.push(dataSocket);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out opening initiator data socket")), 3_000);
      dataSocket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      dataSocket.addEventListener("close", (event) => {
        clearTimeout(timer);
        reject(new Error(`Initiator data socket closed before open (${event.code}: ${event.reason})`));
      }, { once: true });
    });

    // Receiver fails to dial its data socket and sends stream.cancel instead.
    const closed = new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Relay did not cancel initiator data socket promptly")), 3_000);
      dataSocket.addEventListener("close", (event) => {
        clearTimeout(timer);
        resolve({ code: event.code, reason: event.reason });
      }, { once: true });
    });
    const startedAt = performance.now();
    workerPeer.ws.send(JSON.stringify({
      protocolVersion: 9,
      type: "stream.cancel",
      requestId,
    }));
    const closeEvent = await closed;
    expect(closeEvent.code).toBe(4408);
    expect(performance.now() - startedAt).toBeLessThan(3_000);
  } catch (error) {
    failure = error;
  } finally {
    await runMeshCleanup([
      ...sockets.map((socket) => () => socket.close()),
      () => stopRelay(relay),
      () => rm(directory, { recursive: true, force: true }),
    ], failure);
  }
});

test("controller retries transient relay data-stream failures and reports unreachable instead of invalid response", async () => {
  const directory = join(process.cwd(), ".cache", `relay-retry-${randomUUID()}`);
  const dataDir = join(directory, "relay-data");
  const relayHome = join(directory, "relay-home");
  const controllerHome = join(directory, "controller-home");
  const workerHome = join(directory, "worker-home");
  const workspaceDir = join(directory, "worker-workspace");
  let relay: RelayProcess | undefined;
  let controller: ManagedMeshNode | undefined;
  let worker: ManagedMeshNode | undefined;
  let faultProxy: TlsServer | undefined;
  const proxyClients = new Set<import("node:net").Socket>();
  let failure: unknown;

  let dropRemainingStreams = 0;
  let droppedStreams = 0;

  try {
    await Promise.all([dataDir, relayHome, controllerHome, workerHome, workspaceDir].map(
      (path) => mkdir(path, { recursive: true, mode: 0o700 }),
    ));
    const command = await compiledClankyCommand();
    controller = await startMeshNode({
      role: "controller",
      command,
      environment: { HOME: controllerHome, CLANKY_DATABASE_URL: undefined },
    });
    const relayPort = await findFreeLoopbackPort();
    const proxyPort = await findFreeLoopbackPort();
    const status = await meshJsonRequest<PairingStatus>(controller, "/api/mesh/relay");
    expect(status.status).toBe(200);
    relay = spawnRelay({ command, relayHome, dataDir, port: relayPort }, {
      CLANKY_RELAY_CONTROLLER_FINGERPRINT: status.body.controllerFingerprint,
      CLANKY_RELAY_IDENTITY_BOOTSTRAP: "new",
    });
    await waitForRelay(relay, relayPort);

    const tls = await getMeshTestTls();
    faultProxy = createTlsServer({
      cert: tls.certificate,
      key: await Bun.file(tls.privateKeyPath).text(),
    }, (client) => {
      proxyClients.add(client);
      let header = Buffer.alloc(0);
      let upstream: ReturnType<typeof connect> | undefined;
      client.on("error", () => upstream?.destroy());
      client.on("close", () => {
        proxyClients.delete(client);
        upstream?.destroy();
      });
      const readHeader = (data: Buffer): void => {
        header = Buffer.concat([header, data]);
        const end = header.indexOf("\r\n\r\n");
        if (end === -1) return;
        client.pause();
        client.off("data", readHeader);
        const lines = header.subarray(0, end).toString("latin1").split("\r\n");
        const requestLine = lines[0] ?? "";
        if (requestLine.includes("/api/mesh/relay/stream") && dropRemainingStreams > 0) {
          dropRemainingStreams -= 1;
          droppedStreams += 1;
          client.destroy();
          return;
        }
        upstream = connect({ host: "127.0.0.1", port: relayPort });
        upstream.on("error", () => client.destroy());
        upstream.on("close", () => client.destroy());
        const upgrade = lines.some((line) => /^upgrade:\s*websocket\s*$/i.test(line));
        const sanitized = lines.filter((line) =>
          !/^(forwarded|x-forwarded-[^:]+):/i.test(line)
          && (upgrade || !/^connection:/i.test(line)));
        sanitized.push("X-Forwarded-Proto: https");
        if (!upgrade) sanitized.push("Connection: close");
        upstream.write(`${sanitized.join("\r\n")}\r\n\r\n`, "latin1");
        upstream.write(header.subarray(end + 4));
        header = Buffer.alloc(0);
        client.pipe(upstream);
        upstream.pipe(client);
        client.resume();
      };
      client.on("data", readHeader);
    });
    await new Promise<void>((resolve, reject) => {
      faultProxy!.once("error", reject);
      faultProxy!.listen(proxyPort, "127.0.0.1", () => resolve());
    });
    const relayUrl = `https://127.0.0.1:${proxyPort}`;

    const paired = await meshJsonRequest<PairingStatus>(controller, "/api/mesh/relay", {
      body: { name: "fault-relay", relayUrl },
    });
    expect(paired.status).toBe(201);
    const activeController = controller;
    await pollUntil(
      (signal) => meshJsonRequest<PairingStatus>(activeController, "/api/mesh/relay", { signal }),
      ({ status: s, body }) => s === 200 && body.relays.some((entry) => entry.name === "fault-relay" && entry.connected),
      { description: "fault-relay to connect", timeoutMs: MESH_OPERATION_TIMEOUT_MS },
    );

    worker = await startMeshNode({
      role: "worker",
      command,
      outboundOnly: true,
      instanceName: "relay-retry-worker",
      environment: { HOME: workerHome, CLANKY_DATABASE_URL: undefined },
    });
    const created = await meshJsonRequest<{
      token: string;
      enrollment: { controllerFingerprint: string };
    }>(controller, "/api/mesh/enrollment-tokens", {
      method: "POST",
      body: { name: "relay-retry-worker", ttlSeconds: 900, route: "relay", relayName: "fault-relay" },
    });
    expect(created.status).toBe(201);
    const joinProc = Bun.spawn([
      ...worker.command,
      "worker",
      "join",
      relayUrl,
      "--token",
      created.body.token,
      "--fingerprint",
      created.body.enrollment.controllerFingerprint,
    ], { env: worker.environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [joinExitCode, joinStderr] = await Promise.all([
      joinProc.exited,
      new Response(joinProc.stderr).text(),
    ]);
    expect(joinExitCode, joinStderr).toBe(0);

    const meshStatus = await pollUntil(
      (signal) => meshJsonRequest<{
        workers: Array<{ workerNodeId: string; relayConnected?: boolean }>;
      }>(activeController, "/api/mesh/status", { signal }),
      ({ status: s, body }) => s === 200 && body.workers.length === 1,
      { description: "relayed worker to enroll", timeoutMs: MESH_OPERATION_TIMEOUT_MS },
    );
    const workerNodeId = meshStatus.body.workers[0]!.workerNodeId;

    // Wait for the worker's outbound relay control connection to be ready before creating the workspace.
    await pollUntil(
      (signal) => meshJsonRequest<{
        status?: { workers?: Array<{ workerNodeId: string; connectionStatus: string | null }> };
      }>(activeController, "/api/mesh/health", { method: "POST", signal }),
      ({ status: s, body }) => s === 200
        && body.status?.workers?.some((entry) =>
          entry.workerNodeId === workerNodeId && entry.connectionStatus === "connected") === true,
      {
        description: "relayed worker to become connected",
        timeoutMs: MESH_OPERATION_TIMEOUT_MS,
        formatLastObserved: ({ status: s, body }) => `HTTP ${s}, body=${JSON.stringify(body)}`,
      },
    );

    const workspace = await meshJsonRequest<{ id: string }>(controller, "/api/workspaces", {
      method: "POST",
      body: {
        name: "relay-retry-ws",
        directory: workspaceDir,
        executionHost: { kind: "mesh", nodeId: workerNodeId },
        allowClankyContext: false,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      },
    });
    expect(workspace.status, workspace.request).toBe(201);

    // Drop the first two relay data-stream dials: both session setup and pre-dispatch RPC
    // retries must recover automatically so the command still succeeds.
    dropRemainingStreams = 2;
    droppedStreams = 0;
    const recovered = await meshJsonRequest<{ success: boolean; stdout: string; exitCode: number }>(
      controller,
      `/api/workspaces/${encodeURIComponent(workspace.body.id)}/exec`,
      { method: "POST", body: { command: "echo", args: ["relay-retry-ok"] } },
    );
    expect(droppedStreams).toBe(2);
    expect(recovered.status, recovered.request).toBe(200);
    expect(recovered.body.success).toBe(true);
    expect(recovered.body.stdout).toBe("relay-retry-ok\n");

    // When every relay data-stream attempt fails persistently, the error must be reported as
    // unreachable rather than misclassified as an invalid execution response.
    dropRemainingStreams = 20;
    const failed = await meshJsonRequest<{ error?: string; code?: string; message?: string }>(
      controller,
      `/api/workspaces/${encodeURIComponent(workspace.body.id)}/exec`,
      { method: "POST", body: { command: "echo", args: ["should-fail"] } },
    );
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const serialized = JSON.stringify(failed.body);
    expect(serialized).not.toContain("mesh_execution_response_invalid");
    expect(serialized).not.toContain("response is invalid");
  } catch (error) {
    failure = error;
  } finally {
    await runMeshCleanup([
      () => worker && stopMeshNode(worker),
      () => controller && stopMeshNode(controller),
      () => stopRelay(relay),
      () => faultProxy && new Promise<void>((resolve) => {
        for (const client of proxyClients) client.destroy();
        faultProxy!.close(() => resolve());
      }),
      () => rm(directory, { recursive: true, force: true }),
    ], failure);
  }
});

test("steady-state health checks reuse negotiated generation and unpairing a relay discards undeliverable offline revocations", async () => {
  const directory = join(process.cwd(), ".cache", `relay-health-revocation-${randomUUID()}`);
  const relayDataDir = join(directory, "relay-data");
  const relayHome = join(directory, "relay-home");
  const controllerHome = join(directory, "controller-home");
  const relayedWorkerHome = join(directory, "relayed-worker-home");
  let relay: RelayProcess | undefined;
  let controller: ManagedMeshNode | undefined;
  let relayedWorker: ManagedMeshNode | undefined;
  let inspectProxy: TlsServer | undefined;
  let failure: unknown;
  let observedStreamOpens = 0;
  const proxySockets = new Set<import("node:net").Socket>();

  try {
    await Promise.all([relayDataDir, relayHome, controllerHome, relayedWorkerHome].map(
      (path) => mkdir(path, { recursive: true, mode: 0o700 }),
    ));

    const command = await compiledClankyCommand();
    const relayPort = await findFreeLoopbackPort();
    const proxyPort = await findFreeLoopbackPort();
    const tls = await getMeshTestTls();
    const tlsPrivateKey = await readFile(tls.privateKeyPath, "utf8");

    controller = await startMeshNode({
      role: "controller",
      command,
      instanceName: "health-dedup-controller",
      environment: {
        HOME: controllerHome,
        CLANKY_DATABASE_URL: undefined,
        NODE_EXTRA_CA_CERTS: tls.certificatePath,
      },
    });
    const activeController = controller;

    const statusRes = await meshJsonRequest<{ node: { fingerprint: string } }>(controller, "/api/mesh/status");
    expect(statusRes.status).toBe(200);
    relay = spawnRelay(
      { command, relayHome, dataDir: relayDataDir, port: relayPort },
      {
        CLANKY_RELAY_CONTROLLER_FINGERPRINT: statusRes.body.node.fingerprint,
        CLANKY_RELAY_IDENTITY_BOOTSTRAP: "new",
      },
    );
    await waitForRelay(relay, relayPort);

    inspectProxy = createTlsServer(
      { cert: tls.certificate, key: tlsPrivateKey },
      (client) => {
        proxySockets.add(client);
        let header = Buffer.alloc(0);
        let upstream: ReturnType<typeof connect> | undefined;
        client.on("error", () => upstream?.destroy());
        client.on("close", () => {
          proxySockets.delete(client);
          upstream?.destroy();
        });
        const readHeader = (data: Buffer): void => {
          header = Buffer.concat([header, data]);
          const end = header.indexOf("\r\n\r\n");
          if (end === -1) return;
          client.pause();
          client.off("data", readHeader);
          const lines = header.subarray(0, end).toString("latin1").split("\r\n");
          const requestLine = lines[0] ?? "";
          if (requestLine.includes("/api/mesh/relay/stream")) {
            observedStreamOpens += 1;
          }
          upstream = connect({ host: "127.0.0.1", port: relayPort });
          upstream.on("error", () => client.destroy());
          upstream.on("close", () => client.destroy());
          const upgrade = lines.some((line) => /^upgrade:\s*websocket\s*$/i.test(line));
          const sanitized = lines.filter((line) =>
            !/^(forwarded|x-forwarded-[^:]+):/i.test(line)
            && (upgrade || !/^connection:/i.test(line)));
          sanitized.push("X-Forwarded-Proto: https");
          if (!upgrade) sanitized.push("Connection: close");
          upstream.write(`${sanitized.join("\r\n")}\r\n\r\n`, "latin1");
          upstream.write(header.subarray(end + 4));
          header = Buffer.alloc(0);
          client.pipe(upstream);
          upstream.pipe(client);
          client.resume();
        };
        client.on("data", readHeader);
      },
    );
    await new Promise<void>((resolve, reject) => {
      inspectProxy!.once("error", reject);
      inspectProxy!.listen(proxyPort, "127.0.0.1", () => resolve());
    });
    const relayUrl = `https://127.0.0.1:${String(proxyPort)}`;

    const pairRes = await meshJsonRequest<PairingStatus>(controller, "/api/mesh/relay", {
      body: { name: "cleanup-relay", relayUrl },
    });
    expect(pairRes.status).toBe(201);
    await pollUntil(
      (signal) => meshJsonRequest<PairingStatus>(activeController, "/api/mesh/relay", { signal }),
      ({ status: s, body }) => s === 200 && body.relays.some((entry) => entry.name === "cleanup-relay" && entry.connected),
      { description: "cleanup-relay to connect", timeoutMs: MESH_OPERATION_TIMEOUT_MS },
    );

    relayedWorker = await startMeshNode({
      role: "worker",
      command,
      outboundOnly: true,
      instanceName: "offline-revoke-worker",
      environment: {
        HOME: relayedWorkerHome,
        CLANKY_DATABASE_URL: undefined,
        NODE_EXTRA_CA_CERTS: tls.certificatePath,
      },
    });
    const relayToken = await meshJsonRequest<{
      token: string;
      enrollment: { controllerFingerprint: string };
    }>(controller, "/api/mesh/enrollment-tokens", {
      method: "POST",
      body: { name: "offline-revoke-worker", ttlSeconds: 900, route: "relay", relayName: "cleanup-relay" },
    });
    expect(relayToken.status).toBe(201);
    const relayJoin = Bun.spawn([
      ...relayedWorker.command,
      "worker",
      "join",
      relayUrl,
      "--token",
      relayToken.body.token,
      "--fingerprint",
      relayToken.body.enrollment.controllerFingerprint,
    ], { env: relayedWorker.environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [relayJoinCode, relayJoinErr] = await Promise.all([
      relayJoin.exited,
      new Response(relayJoin.stderr).text(),
    ]);
    expect(relayJoinCode, relayJoinErr).toBe(0);

    // 1. Wait for the worker to complete its first connected health probe.
    const firstHealth = await pollUntil(
      (signal) => meshJsonRequest<{
        status?: {
          workers?: Array<{
            workerNodeId: string;
            workerInstanceName: string | null;
            connectionStatus: string | null;
            lastSeenAt: string | null;
          }>;
        };
      }>(activeController, "/api/mesh/health", { method: "POST", signal }),
      ({ status: s, body }) => s === 200
        && body.status?.workers?.some((entry) =>
          entry.workerInstanceName === "offline-revoke-worker" && entry.connectionStatus === "connected") === true,
      { description: "relayed worker to become connected", timeoutMs: MESH_OPERATION_TIMEOUT_MS },
    );
    const connectedEntry = firstHealth.body.status!.workers!.find(
      (entry) => entry.workerInstanceName === "offline-revoke-worker",
    )!;
    const relayedWorkerNodeId = connectedEntry.workerNodeId;
    expect(connectedEntry.lastSeenAt).toBeTruthy();

    // Two subsequent steady-state health checks must reuse the negotiated generation
    // (1 RPC = 2 relay half-streams each -> 4 total instead of 8 if protocol discovery ran)
    // while still advancing lastSeenAt in status responses.
    observedStreamOpens = 0;
    await Bun.sleep(25);
    const secondHealth = await meshJsonRequest<{
      status: { workers: Array<{ workerNodeId: string; connectionStatus: string | null; lastSeenAt: string | null }> };
    }>(controller, "/api/mesh/health", { method: "POST" });
    expect(secondHealth.status).toBe(200);
    await Bun.sleep(25);
    const thirdHealth = await meshJsonRequest<{
      status: { workers: Array<{ workerNodeId: string; connectionStatus: string | null; lastSeenAt: string | null }> };
    }>(controller, "/api/mesh/health", { method: "POST" });
    expect(thirdHealth.status).toBe(200);
    const refreshed = thirdHealth.body.status.workers.find(
      (entry) => entry.workerNodeId === relayedWorkerNodeId,
    )!;
    expect(refreshed.connectionStatus).toBe("connected");
    expect(refreshed.lastSeenAt).toBeTruthy();
    expect(Date.parse(refreshed.lastSeenAt!)).toBeGreaterThan(Date.parse(connectedEntry.lastSeenAt!));
    expect(observedStreamOpens).toBe(4);

    // 2. Take the worker offline permanently before revoking it, then unpair its relay.
    await stopMeshNode(relayedWorker);
    relayedWorker = undefined;

    const revokeRes = await meshJsonRequest(
      controller,
      "/api/mesh/workers/revoke",
      { method: "POST", body: { workerNodeId: relayedWorkerNodeId } },
    );
    expect(revokeRes.status).toBe(200);

    const migrationBefore = await meshJsonRequest<{ peers: { pendingRevocations: number } }>(
      controller,
      "/api/mesh/crypto-migration",
    );
    expect(migrationBefore.status).toBe(200);
    expect(migrationBefore.body.peers.pendingRevocations).toBe(1);

    const unpairRes = await meshJsonRequest(controller, "/api/mesh/relay/cleanup-relay", { method: "DELETE" });
    expect(unpairRes.status).toBe(200);

    // Restarting the controller runs startup reconciliation immediately and discards it.
    await restartMeshNode(controller);
    await pollUntil(
      (signal) => meshJsonRequest<{ peers: { pendingRevocations: number } }>(
        activeController,
        "/api/mesh/crypto-migration",
        { signal },
      ),
      ({ status: s, body }) => s === 200 && body.peers.pendingRevocations === 0,
      { description: "undeliverable revocation to be discarded on reconciliation", timeoutMs: MESH_OPERATION_TIMEOUT_MS },
    );
  } catch (error) {
    failure = error;
  } finally {
    await runMeshCleanup([
      () => relayedWorker && stopMeshNode(relayedWorker),
      () => controller && stopMeshNode(controller),
      () => stopRelay(relay),
      () => inspectProxy && new Promise<void>((resolve) => {
        for (const socket of proxySockets) socket.destroy();
        inspectProxy!.close(() => resolve());
      }),
      () => rm(directory, { recursive: true, force: true }),
    ], failure);
  }
});
