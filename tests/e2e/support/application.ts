/**
 * Compiled-binary application harness for black-box E2E scenarios.
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import {
  currentEnvironment,
  findFreeLoopbackPort,
  readProcessDiagnostics,
  startManagedProcess,
  stopManagedProcess,
  waitForHttp,
  type ManagedProcess,
} from "./process";
import { operationSignal } from "./timeouts";
import {
  installExternalNativeCopilotProvider,
  installExternalGitHubProvider,
} from "./provider";

const ROOT_DIR = resolve(import.meta.dir, "../../..");
const BINARY_PATH = resolve(ROOT_DIR, "dist", "clanky");

interface ApplicationRequestOptions extends RequestInit {
  apiKey?: string;
  includeOrigin?: boolean;
}

interface JsonResponse<T> {
  status: number;
  headers: Headers;
  data: T;
}

export class E2EApplication {
  readonly runDirectory: string;
  readonly dataDirectory: string;
  readonly homeDirectory: string;
  readonly providerBinDirectory: string;
  readonly logsDirectory: string;
  private server: ManagedProcess | null = null;
  private disablePasskey = true;
  private requestHostname = "127.0.0.1";
  private port = 0;
  private startCount = 0;

  private constructor(runDirectory: string) {
    this.runDirectory = runDirectory;
    this.dataDirectory = join(runDirectory, "data");
    this.homeDirectory = join(runDirectory, "home");
    this.providerBinDirectory = join(runDirectory, "bin");
    this.logsDirectory = join(runDirectory, "logs");
  }

  static async create(): Promise<E2EApplication> {
    const runDirectory = await mkdtemp(join(tmpdir(), "clanky-e2e-"));
    const application = new E2EApplication(runDirectory);
    const setup = await Promise.allSettled([
      mkdir(application.dataDirectory, { recursive: true, mode: 0o700 }),
      mkdir(application.homeDirectory, { recursive: true, mode: 0o700 }),
      mkdir(application.logsDirectory, { recursive: true, mode: 0o700 }),
      installExternalNativeCopilotProvider(application.providerBinDirectory),
      installExternalGitHubProvider(application.providerBinDirectory),
    ]);
    const failed = setup.find((result) => result.status === "rejected");
    if (failed) {
      await application.cleanup().catch((error) => console.error("Application setup cleanup failed", error));
      throw failed.reason;
    }
    return application;
  }

  get baseUrl(): string {
    if (this.port === 0) {
      throw new Error("Application has not been started");
    }
    return `http://${this.requestHostname}:${String(this.port)}`;
  }

  async start(options: {
    disablePasskey?: boolean;
    env?: Record<string, string>;
    requestHostname?: string;
    port?: number;
  } = {}): Promise<void> {
    if (this.server !== null) {
      throw new Error("Application is already started");
    }
    this.disablePasskey = options.disablePasskey ?? true;
    this.requestHostname = options.requestHostname ?? this.requestHostname;
    this.port = options.port ?? await findFreeLoopbackPort();
    const logPrefix = join(this.logsDirectory, `server-${++this.startCount}-${this.port}`);
    const environment = currentEnvironment({
      CLANKY_DATA_DIR: this.dataDirectory,
      CLANKY_DISABLE_PASSKEY: this.disablePasskey ? "true" : undefined,
      CLANKY_HOST: "127.0.0.1",
      CLANKY_PORT: String(this.port),
      CLANKY_LOG_LEVEL: process.env["CLANKY_LOG_LEVEL"] ?? "warn",
      HOME: this.homeDirectory,
      NODE_ENV: "production",
      PATH: `${this.providerBinDirectory}${delimiter}${process.env["PATH"] ?? ""}`,
      ...options.env,
    });
    this.server = startManagedProcess(
      [BINARY_PATH, "serve"],
      {
        cwd: ROOT_DIR,
        env: environment,
        stdoutPath: `${logPrefix}.stdout.log`,
        stderrPath: `${logPrefix}.stderr.log`,
      },
    );
    try {
      await waitForHttp(`${this.baseUrl}/api/health`, this.server);
    } catch (error) {
      await this.stop().catch((stopError) => console.error("Application startup cleanup failed", stopError));
      throw error;
    }
  }

  async restart(options: { env?: Record<string, string>; port?: number } = {}): Promise<void> {
    await this.stop();
    await this.start({ disablePasskey: this.disablePasskey, ...options });
  }

  private async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server !== null) {
      await stopManagedProcess(server);
    }
  }

  async cleanup(): Promise<void> {
    const errors: unknown[] = [];
    await this.stop().catch((error) => errors.push(error));
    await rm(this.runDirectory, { recursive: true, force: true }).catch((error) => errors.push(error));
    if (errors.length) throw new AggregateError(errors, "Application cleanup failed");
  }

  async diagnostics(): Promise<string> {
    const entries = await Array.fromAsync(new Bun.Glob("server-*.{stdout,stderr}.log").scan(this.logsDirectory));
    const sections: string[] = this.server === null ? [] : [await readProcessDiagnostics(this.server)];
    for (const entry of entries.sort()) {
      const path = join(this.logsDirectory, entry);
      if (path === this.server?.stdoutPath || path === this.server?.stderrPath) continue;
      const contents = (await Bun.file(path).text()).trim();
      if (contents.length > 0) {
        sections.push(`${entry}:\n${contents}`);
      }
    }
    return sections.join("\n");
  }

  async request(path: string, options: ApplicationRequestOptions = {}): Promise<Response> {
    const headers = new Headers(options.headers);
    const method = options.method?.toUpperCase() ?? "GET";
    if (typeof options.body === "string" && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    if (options.apiKey !== undefined) {
      headers.set("authorization", `Bearer ${options.apiKey}`);
    }
    if (options.includeOrigin !== false && method !== "GET" && method !== "HEAD") {
      headers.set("origin", this.baseUrl);
    }
    const { apiKey: _apiKey, includeOrigin: _includeOrigin, ...requestOptions } = options;
    try {
      return await fetch(`${this.baseUrl}${path}`, {
        ...requestOptions,
        headers,
        signal: operationSignal(requestOptions.signal),
      });
    } catch (error) {
      throw new Error(`${method} ${new URL(path, this.baseUrl).pathname} failed`, { cause: error });
    }
  }

  async json<T>(
    path: string,
    options: ApplicationRequestOptions = {},
    expectedStatus = 200,
  ): Promise<JsonResponse<T>> {
    const response = await this.request(path, options);
    const label = `${options.method?.toUpperCase() ?? "GET"} ${new URL(path, this.baseUrl).pathname}`;
    if (response.status !== expectedStatus) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `${label} returned HTTP ${response.status}, expected ${expectedStatus}`,
      );
    }
    let data: T;
    try {
      data = await response.json() as T;
    } catch (error) {
      throw new Error(`${label} HTTP ${response.status} failed to read JSON`, { cause: error });
    }
    return { status: response.status, headers: response.headers, data };
  }
}
