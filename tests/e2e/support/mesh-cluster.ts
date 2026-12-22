/**
 * Portable process harness for public-boundary Mesh tests.
 */

import { X509Certificate } from "node:crypto";
import { connect } from "node:tls";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pollUntil } from "./polling";
import { currentEnvironment, findFreeLoopbackPort, waitForExit } from "./process";
import { getMeshTestTls } from "./mesh-tls";
import {
  MESH_OPERATION_TIMEOUT_MS,
  MESH_STARTUP_TIMEOUT_MS,
  operationSignal,
} from "./timeouts";

const rootDirectory = resolve(import.meta.dir, "../../..");
const MAX_CAPTURED_PROCESS_OUTPUT = 64 * 1024;

export interface MeshHttpNode {
  baseUrl: string;
  meshEndpoint?: string;
  dataDir: string;
  apiKey?: string;
  tlsCertificate?: string;
}

interface CapturedProcessOutput {
  stdout: Promise<string>;
  stderr: Promise<string>;
  snapshot(): string;
}

interface MeshProcess {
  child: ReturnType<typeof Bun.spawn>;
  output: CapturedProcessOutput;
}

export interface ManagedMeshNode extends MeshHttpNode, MeshProcess {
  role: "controller" | "worker";
  command: string[];
  environment: Record<string, string | undefined>;
  serveArguments: string[];
  previousDiagnostics?: string;
  tlsProxy?: MeshProcess;
}

export interface MeshJsonResponse<T> {
  request: string;
  status: number;
  headers: Headers;
  body: T;
}

export interface MeshEnrollmentResult {
  token: string;
  enrollment: {
    controllerFingerprint: string;
  };
}

export async function availablePort(): Promise<number> {
  return await findFreeLoopbackPort();
}

export async function compiledClankyCommand(): Promise<string[]> {
  const binary = resolve(rootDirectory, "dist", "clanky");
  if (await Bun.file(binary).exists()) return [binary];
  throw new Error(
    `Compiled Clanky binary not found: ${binary}. Run bun run build first.`,
  );
}

interface CapturedStream {
  completed: Promise<string>;
  snapshot(): string;
}

function captureStream(stream: ReadableStream<Uint8Array> | number | undefined): CapturedStream {
  let output = "";
  const append = (chunk: string): void => {
    output = `${output}${chunk}`.slice(-MAX_CAPTURED_PROCESS_OUTPUT);
  };
  const completed = stream instanceof ReadableStream
    ? (async (): Promise<string> => {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              append(decoder.decode());
              return output;
            }
            append(decoder.decode(value, { stream: true }));
          }
        } finally {
          reader.releaseLock();
        }
      })()
    : Promise.resolve("");
  return {
    completed,
    snapshot: () => output,
  };
}

function capturedOutput(child: ReturnType<typeof Bun.spawn>): CapturedProcessOutput {
  const stdout = captureStream(child.stdout);
  const stderr = captureStream(child.stderr);
  return {
    stdout: stdout.completed,
    stderr: stderr.completed,
    snapshot: () => [stdout.snapshot().trim(), stderr.snapshot().trim()]
      .filter((value) => value.length > 0)
      .join("\n"),
  };
}

function spawnNodeServer(node: Pick<
  ManagedMeshNode,
  "command" | "environment" | "serveArguments"
>): MeshProcess {
  const child = Bun.spawn([...node.command, ...node.serveArguments], {
    cwd: rootDirectory,
    env: node.environment,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    child,
    output: capturedOutput(child),
  };
}

const MAX_MESH_DIAGNOSTICS_CHARS = 16_384;

function processDiagnostics(node: MeshProcess, label: string): string {
  const raw = node.output.snapshot();
  const body = raw.length > MAX_MESH_DIAGNOSTICS_CHARS
    ? `[... truncated ${raw.length - MAX_MESH_DIAGNOSTICS_CHARS} chars ...]\n${raw.slice(-MAX_MESH_DIAGNOSTICS_CHARS)}`
    : raw;
  return [
    `Mesh ${label}: pid=${node.child.pid} exitCode=${String(node.child.exitCode)} signalCode=${String(node.child.signalCode)}`,
    body,
  ].join("\n");
}

export function meshNodeDiagnostics(node: ManagedMeshNode): string {
  return [
    node.previousDiagnostics,
    processDiagnostics(node, node.role),
    node.tlsProxy && processDiagnostics(node.tlsProxy, "TLS proxy"),
  ].filter(Boolean).join("\n");
}

export async function runMeshCleanup(actions: Array<() => void | Promise<void>>, failure?: unknown): Promise<void> {
  const errors: unknown[] = [];
  for (const action of actions) {
    try { await action(); } catch (error) { errors.push(error); }
  }
  if (errors.length) {
    if (failure !== undefined) errors.unshift(failure);
    throw new AggregateError(errors, "Mesh fixture cleanup failed");
  }
  if (failure !== undefined) throw failure;
}

async function stopMeshProcess({ child, output }: MeshProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    if (!await waitForExit(child, 3_000)) child.kill("SIGKILL");
  }
  await Promise.all([child.exited, output.stdout, output.stderr]);
}

export async function stopTlsProxy(node: Pick<ManagedMeshNode, "tlsProxy">): Promise<void> {
  if (node.tlsProxy) await stopMeshProcess(node.tlsProxy);
}

export async function startTlsProxy(
  node: Pick<ManagedMeshNode, "dataDir" | "meshEndpoint" | "tlsProxy">, upstreamPort: number,
): Promise<void> {
  const tls = await getMeshTestTls();
  const port = await availablePort();
  node.meshEndpoint = `https://127.0.0.1:${String(port)}`;
  const child = Bun.spawn([
    process.execPath, "--no-env-file", join(import.meta.dir, "mesh-tls-proxy.ts"),
    String(port), String(upstreamPort), tls.certificatePath, tls.privateKeyPath,
  ], { stdout: "pipe", stderr: "pipe" });
  node.tlsProxy = { child, output: capturedOutput(child) };
  await waitForNodeHealth({
    baseUrl: node.meshEndpoint, dataDir: node.dataDir, tlsCertificate: tls.certificate,
  }, node.tlsProxy, "TLS proxy", MESH_STARTUP_TIMEOUT_MS);
}

async function waitForNodeHealth(
  node: MeshHttpNode,
  server: MeshProcess,
  label: string,
  timeoutMs: number,
): Promise<void> {
  await pollUntil(
    async (signal) => {
      if (server.child.exitCode !== null || server.child.signalCode !== null) {
        await Promise.all([server.output.stdout, server.output.stderr]);
        throw new Error(`Exited before GET /api/health succeeded\n${processDiagnostics(server, label)}`);
      }
      try {
        const response = await fetch(`${node.baseUrl}/api/health`, {
          signal: operationSignal(signal, MESH_OPERATION_TIMEOUT_MS),
          tls: node.tlsCertificate ? { ca: node.tlsCertificate } : undefined,
        });
        await response.body?.cancel();
        return response.status;
      } catch (error) {
        return String(error);
      }
    },
    (status) => status === 200,
    {
      description: `Mesh ${label} GET /api/health`, timeoutMs,
      formatLastObserved: (value) => `${typeof value === "number" ? `HTTP ${value}` : value}\n${processDiagnostics(server, label)}`,
    },
  );
}

function parseBootstrapApiKey(stdout: string): string {
  const lastLine = stdout.trim().split(/\r?\n/).at(-1);
  if (!lastLine) {
    throw new Error("Worker bootstrap did not return a JSON result");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(lastLine);
  } catch (error) {
    throw new Error("Worker bootstrap returned invalid JSON", { cause: error });
  }
  if (
    !parsed
    || typeof parsed !== "object"
    || typeof (parsed as Record<string, unknown>)["apiKey"] !== "string"
  ) {
    throw new Error("Worker bootstrap did not return an API key");
  }
  return (parsed as Record<string, string>)["apiKey"]!;
}

async function readWorkerTlsCertificate(port: number, timeoutMs: number): Promise<string> {
  const certificate = await pollUntil(
    (signal) => new Promise<string | undefined>((resolveCertificate, reject) => {
      const socket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false });
      const abort = () => socket.destroy(new Error("Worker TLS certificate read cancelled"));
      signal.addEventListener("abort", abort, { once: true });
      socket.once("close", () => signal.removeEventListener("abort", abort));
      socket.setTimeout(MESH_OPERATION_TIMEOUT_MS, () => {
        socket.destroy(new Error("Timed out reading the disposable worker's TLS certificate."));
      });
      socket.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNREFUSED") resolveCertificate(undefined);
        else reject(error);
      });
      socket.once("secureConnect", () => {
        try {
          resolveCertificate(new X509Certificate(socket.getPeerCertificate().raw).toString());
        } catch (error) {
          reject(error);
        } finally {
          socket.destroy();
        }
      });
    }),
    (value) => value !== undefined,
    { description: "worker to present its TLS certificate", timeoutMs },
  );
  if (!certificate) throw new Error("Worker did not present a TLS certificate.");
  return certificate;
}

export async function startMeshNode(options: {
  role: "controller" | "worker";
  command: string[];
  outboundOnly?: boolean;
  instanceName?: string;
  timeoutMs?: number;
  environment?: Record<string, string | undefined>;
}): Promise<ManagedMeshNode> {
  const { role, command } = options;
  const dataDir = await mkdtemp(join(tmpdir(), `clanky-mesh-${role}-`));
  let node: ManagedMeshNode | undefined;

  try {
    const port = await availablePort();
    const tls = await getMeshTestTls();
    const outboundOnly = role === "worker" && options.outboundOnly === true;
    const baseUrl = `${role === "worker" && !outboundOnly ? "https" : "http"}://127.0.0.1:${String(port)}`;
    const environment: Record<string, string | undefined> = currentEnvironment({
      ...options.environment,
      CLANKY_DATA_DIR: dataDir,
      CLANKY_HOST: "127.0.0.1",
      CLANKY_PORT: String(port),
      CLANKY_PUBLIC_BASE_URL: baseUrl,
      NODE_EXTRA_CA_CERTS: tls.certificatePath,
      CLANKY_TRUST_PROXY: "true",
      CLANKY_TRUST_PROXY_HEADERS: "proto,host",
      CLANKY_LOG_LEVEL: options.environment?.["CLANKY_LOG_LEVEL"] ?? process.env["CLANKY_LOG_LEVEL"] ?? "fatal",
    });
    let apiKey: string | undefined;

    if (role === "controller") {
      environment["CLANKY_DISABLE_PASSKEY"] = "true";
    } else {
      delete environment["CLANKY_DISABLE_PASSKEY"];
      const bootstrapStartedAt = performance.now();
      const bootstrap = Bun.spawnSync([
        ...command,
        "worker",
        "bootstrap",
        ...(outboundOnly ? ["--outbound-only"] : [
          "--host", "127.0.0.1", "--port", String(port), "--mesh-endpoint", baseUrl,
        ]),
        "--worker-directory",
        dataDir,
        "--instance-name",
        options.instanceName ?? "worker-1",
      ], {
        cwd: rootDirectory,
        env: environment,
        stdout: "pipe",
        stderr: "pipe",
        timeout: MESH_OPERATION_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      if (bootstrap.exitCode !== 0) {
        const output = [
          bootstrap.stdout.toString().trim(),
          bootstrap.stderr.toString().trim(),
        ].filter((value) => value.length > 0).join("\n");
        throw new Error(`Worker bootstrap failed (pid=${String(bootstrap.pid)}, exitCode=${String(bootstrap.exitCode)}, signalCode=${String(bootstrap.signalCode)}, timedOut=${String(bootstrap.exitedDueToTimeout)}, maxBuffer=${String(bootstrap.exitedDueToMaxBuffer)}, elapsedMs=${String(Math.round(performance.now() - bootstrapStartedAt))}): ${output}`);
      }
      apiKey = parseBootstrapApiKey(bootstrap.stdout.toString());
    }

    const serveArguments = [
      "serve",
      ...(role === "worker"
        ? [
            "--mesh-worker",
            "true",
            "--worker-directory",
            dataDir,
          ]
        : []),
    ];
    const started = spawnNodeServer({
      command,
      environment,
      serveArguments,
    });
    node = {
      role,
      command: [...command],
      baseUrl,
      dataDir,
      apiKey,
      environment,
      serveArguments,
      child: started.child,
      output: started.output,
    };

    if (role === "worker" && !outboundOnly) {
      node.tlsCertificate = await readWorkerTlsCertificate(port, options.timeoutMs ?? MESH_STARTUP_TIMEOUT_MS);
    }
    await waitForNodeHealth(node, node, role, options.timeoutMs ?? MESH_STARTUP_TIMEOUT_MS);
    if (role === "controller") {
      await startTlsProxy(node, port);
      const endpoint = await meshJsonRequest(node, "/api/mesh/endpoint", {
        method: "POST", body: { meshEndpoint: node.meshEndpoint },
      });
      if (endpoint.status !== 200) {
        throw new Error(`POST /api/mesh/endpoint returned HTTP ${endpoint.status}`);
      }
    }
    return node;
  } catch (error) {
    const failure = new Error(`Failed to start ${role} Mesh node${node ? `\n${meshNodeDiagnostics(node)}` : ""}`, { cause: error });
    try {
      if (node) await stopMeshNode(node);
      else await rm(dataDir, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError([failure, cleanupError], `Failed to start and clean up ${role} Mesh node`);
    }
    throw failure;
  }
}

export async function stopMeshNode(node: ManagedMeshNode): Promise<void> {
  await runMeshCleanup([
    () => stopTlsProxy(node),
    () => stopMeshProcess(node),
    () => rm(node.dataDir, { recursive: true, force: true }),
  ]);
}

export async function restartMeshNode(node: ManagedMeshNode): Promise<void> {
  await stopMeshProcess(node);
  node.previousDiagnostics = [node.previousDiagnostics, processDiagnostics(node, `previous ${node.role}`)].filter(Boolean).join("\n");
  const started = spawnNodeServer(node);
  node.child = started.child;
  node.output = started.output;
  await waitForNodeHealth(node, node, `restarted ${node.role}`, MESH_STARTUP_TIMEOUT_MS);
}

export async function meshJsonRequest<T>(
  node: MeshHttpNode,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<MeshJsonResponse<T>> {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  const request = `${method} ${new URL(path, node.baseUrl).pathname}`;
  let response: Response | undefined;
  try {
    response = await fetch(`${node.baseUrl}${path}`, {
      method,
      headers: {
        ...(node.apiKey ? { authorization: `Bearer ${node.apiKey}` } : {}),
        ...(method === "GET" ? {} : { origin: node.baseUrl }),
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        ...options.headers,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: operationSignal(options.signal, options.timeoutMs ?? MESH_OPERATION_TIMEOUT_MS),
      tls: node.tlsCertificate ? { ca: node.tlsCertificate } : undefined,
    });
    return { request, status: response.status, headers: response.headers, body: await response.json() as T };
  } catch (error) {
    const status = response ? ` (HTTP ${response.status})` : "";
    throw new Error(`Mesh request ${request} failed${status}`, { cause: error });
  }
}

export async function enrollMeshWorker(
  controller: MeshHttpNode,
  worker: Pick<ManagedMeshNode, "command" | "environment">,
): Promise<MeshEnrollmentResult> {
  const created = await meshJsonRequest<MeshEnrollmentResult>(
    controller,
    "/api/mesh/enrollment-tokens",
    {
      method: "POST",
      body: { name: "e2e-worker", ttlSeconds: 900, route: "direct" },
    },
  );
  if (created.status !== 201) {
    throw new Error(
      `POST /api/mesh/enrollment-tokens returned HTTP ${created.status}`,
    );
  }
  const fingerprint = created.body.enrollment?.controllerFingerprint;
  if (
    typeof created.body.token !== "string"
    || typeof fingerprint !== "string"
  ) {
    throw new Error("Mesh enrollment token response is incomplete");
  }

  const joinStartedAt = performance.now();
  const joinResult = Bun.spawnSync([
    ...worker.command,
    "worker",
    "join",
    controller.meshEndpoint ?? controller.baseUrl,
    "--token",
    created.body.token,
    "--fingerprint",
    fingerprint,
  ], {
    cwd: rootDirectory,
    env: worker.environment,
    stdout: "pipe",
    stderr: "pipe",
    timeout: MESH_OPERATION_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (joinResult.exitCode !== 0) {
    const output = [
      joinResult.stdout.toString().trim(),
      joinResult.stderr.toString().trim(),
    ].filter((value) => value.length > 0).join("\n");
    throw new Error(`Worker enrollment failed (pid=${String(joinResult.pid)}, exitCode=${String(joinResult.exitCode)}, signalCode=${String(joinResult.signalCode)}, timedOut=${String(joinResult.exitedDueToTimeout)}, maxBuffer=${String(joinResult.exitedDueToMaxBuffer)}, elapsedMs=${String(Math.round(performance.now() - joinStartedAt))}): ${output}`);
  }
  return created.body;
}
