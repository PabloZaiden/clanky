import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  availablePort,
  compiledClankyCommand,
  meshJsonRequest,
  startMeshNode,
  startTlsProxy,
  stopMeshNode,
  stopTlsProxy,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { getMeshTestTls } from "./support/mesh-tls";
import { pollUntil } from "./support/polling";
import { currentEnvironment, waitForExit } from "./support/process";
import { MESH_OPERATION_TIMEOUT_MS } from "./support/timeouts";

interface PairingStatus {
  controllerFingerprint: string;
  relays: Array<{ name: string; connected: boolean; relayFingerprint: string }>;
}

test("an upgraded relay reconnects to its paired controller without the legacy identity file", async () => {
  const directory = join(process.cwd(), ".cache", `relay-persistence-${randomUUID()}`);
  const dataDir = join(directory, "relay-data");
  const legacyFile = join(dataDir, "relay-identity.json");
  const proxy: Pick<ManagedMeshNode, "dataDir" | "meshEndpoint" | "tlsProxy"> = { dataDir };
  let relay: { child: Bun.Subprocess; stderr: Promise<string> } | undefined;
  let controller: ManagedMeshNode | undefined;
  async function stopRelay(): Promise<void> {
    if (!relay) return;
    if (relay.child.exitCode === null) {
      relay.child.kill();
      if (!await waitForExit(relay.child, 3_000)) relay.child.kill("SIGKILL");
    }
    await relay.child.exited;
  }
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
    const port = await availablePort();
    const status = await meshJsonRequest<PairingStatus>(controller, "/api/mesh/relay");
    expect(status.status).toBe(200);
    async function startRelay(includeBootstrapEnv = true): Promise<void> {
      const child = Bun.spawn([...command, "relay"], {
        env: currentEnvironment({
          HOME: relayHome,
          CLANKY_DATA_DIR: dataDir,
          CLANKY_HOST: "127.0.0.1",
          CLANKY_PORT: String(port),
          CLANKY_TRUST_PROXY: "true",
          CLANKY_RELAY_CONTROLLER_FINGERPRINT: includeBootstrapEnv ? status.body.controllerFingerprint : undefined,
          CLANKY_RELAY_IDENTITY_BOOTSTRAP: includeBootstrapEnv ? fingerprint : undefined,
          CLANKY_DATABASE_URL: undefined,
        }),
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      });
      relay = { child, stderr: new Response(child.stderr).text() };
      await pollUntil(async () => {
        if (child.exitCode !== null) throw new Error(`Relay startup failed: ${await relay!.stderr}`);
        const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
          signal: AbortSignal.timeout(1_000),
        }).catch(() => undefined);
        await response?.body?.cancel();
        return response?.ok === true;
      }, Boolean, { description: "relay to listen" });
    }
    await startRelay(true);
    await startTlsProxy(proxy, port);
    const relayUrl = proxy.meshEndpoint!;
    const paired = await meshJsonRequest<PairingStatus>(controller, "/api/mesh/relay", {
      body: { name: "test-relay", relayUrl },
    });
    expect(paired.status, JSON.stringify(paired.body)).toBe(201);
    const migratedRelayFingerprint = paired.body.relays[0]?.relayFingerprint;
    if (!migratedRelayFingerprint) {
      throw new Error(`Missing relay fingerprint after pairing: ${JSON.stringify(paired.body)}`);
    }
    expect(migratedRelayFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(migratedRelayFingerprint).not.toBe(fingerprint);

    const pairedController = controller;
    async function waitForConnection(connected: boolean): Promise<void> {
      await pollUntil(
        () => meshJsonRequest<PairingStatus>(pairedController, "/api/mesh/relay"),
        ({ status, body }) => status === 200 && body.relays.some((entry) =>
          entry.name === "test-relay" && entry.relayFingerprint === migratedRelayFingerprint
          && entry.connected === connected),
        {
          description: `existing relay pairing to be ${connected ? "connected" : "disconnected"}`,
          timeoutMs: MESH_OPERATION_TIMEOUT_MS,
          formatLastObserved: ({ body }) => JSON.stringify(body),
        },
      );
    }
    await waitForConnection(true);
    await stopRelay();
    await waitForConnection(false);
    const backup = join(directory, "relay-identity.backup.json");
    await rename(legacyFile, backup);
    expect(await Bun.file(backup).text() === legacy).toBe(true);

    // After initial pairing is persisted in the relay DB, restarting without the legacy
    // file or bootstrap env vars keeps the migrated P-384 identity and reconnects.
    await startRelay(false);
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
    const relayHealth = await fetch(`http://127.0.0.1:${port}/api/health`).then((res) => res.json()) as {
      ok: boolean;
      cryptoMigration?: {
        relaySigningAlgorithm: string;
        relayLegacyKeyRetained: boolean;
        controllerMigrated: boolean;
        controllerKeyAlgorithm: string | null;
      };
    };
    expect(relayHealth.ok).toBe(true);
    expect(relayHealth.cryptoMigration?.relaySigningAlgorithm).toBe("p384");
    expect(relayHealth.cryptoMigration?.controllerKeyAlgorithm).toBe("p384");
    expect(relayHealth.cryptoMigration?.controllerMigrated).toBe(true);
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
    await stopRelay();
    await waitForConnection(false);
    await startRelay(true);
    await waitForConnection(true);

    // Starting with an unrelated third controller fingerprint fails closed.
    await stopRelay();
    const mismatch = Bun.spawn([...command, "relay"], {
      env: currentEnvironment({
        HOME: relayHome,
        CLANKY_DATA_DIR: dataDir,
        CLANKY_HOST: "127.0.0.1",
        CLANKY_PORT: String(port),
        CLANKY_TRUST_PROXY: "true",
        CLANKY_RELAY_CONTROLLER_FINGERPRINT: `sha256:${"0".repeat(64)}`,
        CLANKY_DATABASE_URL: undefined,
      }),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    const exited = await waitForExit(mismatch, 5_000);
    if (!exited) mismatch.kill("SIGKILL");
    const exitCode = await mismatch.exited;
    expect(exitCode).not.toBe(0);
  } finally {
    await Promise.all([stopTlsProxy(proxy), stopRelay(), controller && stopMeshNode(controller)]);
    await rm(directory, { recursive: true, force: true });
  }
});
