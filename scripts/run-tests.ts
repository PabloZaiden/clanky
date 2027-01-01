import { availableParallelism, tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

type TestMode = "all" | "mesh" | "environments" | "ssh-keys";

interface ParsedArguments {
  mode: TestMode;
  files: string[];
  testNamePattern?: string;
}

interface ArchitectureRule {
  description: string;
  pattern: RegExp;
}

interface TestResult {
  file: string;
  exitCode: number;
  output: string;
  elapsedMs: number;
}

const rootDirectory = `${import.meta.dir}/..`;
const activeSetup = new Set<Promise<void>>();
const activeWorkers = new Set<Bun.Subprocess>();
const activeDirectories = new Set<string>();
let interruptingSignal: NodeJS.Signals | null = null;
const TERMINATION_SIGNALS: readonly NodeJS.Signals[] = process.platform === "win32"
  ? ["SIGINT", "SIGTERM"]
  : ["SIGINT", "SIGTERM", "SIGHUP"];
const DEFAULT_MAX_WORKERS = 8;
const HEAVY_TEST_PRIORITY = [
  "tests/e2e/provider-quota-journey.test.ts",
  "tests/e2e/mesh-journey.test.ts",
  "tests/e2e/workspace-mcp-journey.test.ts",
  "tests/e2e/provider-auth-journey.test.ts",
  "tests/e2e/cli-session-import-journey.test.ts",
  "tests/e2e/relay-persistence.test.ts",
  "tests/e2e/multirepo-journey.test.ts",
  "tests/e2e/live-voice-journey.test.ts",
  "tests/e2e/native-provider-journey.test.ts",
] as const;
const E2E_PORT_RANGE_START = 16_000;
const E2E_PORT_RANGE_END = 31_999;
const testFilePattern = "tests/**/*.test.{ts,tsx,js,jsx}";
const e2eTestFilePattern = "tests/e2e/**/*.test.{ts,tsx,js,jsx}";
const e2eSourcePattern = "tests/e2e/**/*.{ts,tsx,js,jsx}";
const meshTestFile = "tests/e2e/mesh-journey.test.ts";
const optionalTests = {
  environments: "tests/e2e/environment-journey.test.ts",
  "ssh-keys": "tests/e2e/ssh-key-access-journey.test.ts",
} as const;

const architectureRules: ArchitectureRule[] = [
  {
    description: "imports production source code",
    pattern: /\b(?:from|import(?:\s*\()?)\s*["'](?:[^"']*\/)?src(?:\/|["'])/,
  },
  {
    description: "uses the production source alias",
    pattern: /\b(?:from|import(?:\s*\()?)\s*["']@\//,
  },
  {
    description: "uses Bun test mocks or spies",
    pattern: /import\s*\{[^}]*\b(?:mock|spyOn)\b[^}]*\}\s*from\s*["']bun:test["']/s,
  },
  {
    description: "uses an in-process module mock or spy",
    pattern: /\b(?:mock\.module|jest\.|vi\.|spyOn)\s*\(/,
  },
  {
    description: "uses the native route-handler harness",
    pattern: /\bserveNativeApiRoutes\b/,
  },
  {
    description: "uses a production testing hook",
    pattern: /\b\w*ForTest(?:ing|s)\b/,
  },
  {
    description: "accesses persistence directly",
    pattern: /\b(?:bun:sqlite|sqliteWebAppStore|clanky\.db)\b/,
  },
  {
    description: "imports legacy test doubles or setup",
    pattern: /(?:from\s+|import\s*\()\s*["'][^"']*(?:\/mocks\/|\/tests\/setup|\/setup)["']/m,
  },
];

async function globFiles(pattern: string): Promise<string[]> {
  const files = await Array.fromAsync(new Bun.Glob(pattern).scan({
    cwd: rootDirectory,
    onlyFiles: true,
  }));
  return files.sort();
}

function isTestMode(value: string): value is TestMode {
  return value === "all" || value === "mesh" || value === "environments" || value === "ssh-keys";
}

function normalizeTestPath(rawPath: string): string {
  const repoRelative = relative(rootDirectory, resolve(process.cwd(), rawPath));
  return repoRelative.split(sep).join("/");
}

function parseArguments(argv: readonly string[]): ParsedArguments {
  let index = 0;
  let mode: TestMode = "all";
  if (argv[0] !== undefined && isTestMode(argv[0])) {
    mode = argv[0];
    index = 1;
  }

  const files: string[] = [];
  let testNamePattern: string | undefined;

  while (index < argv.length) {
    const arg = argv[index]!;
    if (arg === "--") {
      index += 1;
      continue;
    }
    if (arg === "-t" || arg === "--test-name-pattern") {
      const next = argv[index + 1];
      if (next === undefined || next.length === 0) {
        throw new Error(`Missing pattern after ${arg}`);
      }
      testNamePattern = next;
      index += 2;
      continue;
    }
    if (arg.startsWith("-t=")) {
      testNamePattern = arg.slice(3);
      index += 1;
      continue;
    }
    if (arg.startsWith("--test-name-pattern=")) {
      testNamePattern = arg.slice("--test-name-pattern=".length);
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown E2E test runner option: ${arg}`);
    }
    files.push(normalizeTestPath(arg));
    index += 1;
  }

  return { mode, files, testNamePattern };
}

function forceKillActiveWorkers(): void {
  for (const worker of activeWorkers) {
    if (worker.exitCode === null && worker.signalCode === null) {
      try {
        worker.kill("SIGKILL");
      } catch {
        // Worker already exited.
      }
    }
  }
}

function removeActiveDirectoriesSync(): void {
  for (const directory of activeDirectories) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup during process exit.
    }
  }
  activeDirectories.clear();
}

function installRunnerSignalHandlers(): void {
  process.on("exit", () => {
    forceKillActiveWorkers();
    removeActiveDirectoriesSync();
  });
  for (const signal of TERMINATION_SIGNALS) {
    const handler = (): void => {
      if (interruptingSignal !== null) {
        forceKillActiveWorkers();
        removeActiveDirectoriesSync();
        const code = signal === "SIGHUP" ? 1 : signal === "SIGINT" ? 2 : 15;
        process.exit(128 + code);
      }
      interruptingSignal = signal;
      const sendTerm = (workers: readonly Bun.Subprocess[]): void => {
        for (const worker of workers) {
          if (worker.exitCode === null && worker.signalCode === null) {
            try {
              worker.kill("SIGTERM");
            } catch {
              // Worker already exited.
            }
          }
        }
      };
      sendTerm([...activeWorkers]);
      void (async () => {
        if (activeSetup.size > 0) {
          await Promise.allSettled([...activeSetup]);
        }
        const workers = [...activeWorkers];
        sendTerm(workers);
        if (workers.length > 0) {
          await Promise.race([
            Promise.allSettled(workers.map((worker) => worker.exited)),
            Bun.sleep(2_000),
          ]);
          forceKillActiveWorkers();
          await Promise.allSettled(workers.map((worker) => worker.exited));
        }
        await Promise.allSettled(
          [...activeDirectories].map((directory) => rm(directory, { recursive: true, force: true })),
        );
        activeDirectories.clear();
        process.off(signal, handler);
        try {
          process.kill(process.pid, signal);
        } catch {
          const code = signal === "SIGHUP" ? 1 : signal === "SIGINT" ? 2 : 15;
          process.exit(128 + code);
        }
      })();
    };
    process.on(signal, handler);
  }
}

function resolveWorkerCapacity(fileCount: number): number {
  const configured = process.env["CLANKY_TEST_MAX_WORKERS"];
  if (configured !== undefined) {
    const parsed = Number.parseInt(configured, 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error("CLANKY_TEST_MAX_WORKERS must be a positive integer");
    }
    return Math.min(fileCount, parsed);
  }
  return Math.min(fileCount, Math.max(1, Math.min(availableParallelism(), DEFAULT_MAX_WORKERS)));
}

function workerPortRange(workerIndex: number, workerCount: number): string {
  const totalPorts = E2E_PORT_RANGE_END - E2E_PORT_RANGE_START + 1;
  const rangeStart = E2E_PORT_RANGE_START + Math.floor((workerIndex * totalPorts) / workerCount);
  const rangeEnd = E2E_PORT_RANGE_START + Math.floor(((workerIndex + 1) * totalPorts) / workerCount) - 1;
  return `${String(rangeStart)}-${String(rangeEnd)}`;
}

function lineNumberAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

async function discoverTests(): Promise<string[]> {
  const [allTests, e2eTests, e2eSources] = await Promise.all([
    globFiles(testFilePattern),
    globFiles(e2eTestFilePattern),
    globFiles(e2eSourcePattern),
  ]);
  const e2eSet = new Set(e2eTests);
  const violations = allTests
    .filter((file) => !e2eSet.has(file))
    .map((file) => `${file}: automated tests must live under tests/e2e`);

  for (const file of e2eSources) {
    const source = await Bun.file(`${rootDirectory}/${file}`).text();
    for (const rule of architectureRules) {
      const match = rule.pattern.exec(source);
      if (match?.index !== undefined) {
        violations.push(
          `${file}:${String(lineNumberAt(source, match.index))}: ${rule.description}`,
        );
      }
    }
  }

  if (violations.length > 0) {
    throw new Error([
      "E2E architecture guard failed:",
      ...violations.map((violation) => `- ${violation}`),
    ].join("\n"));
  }
  return e2eTests;
}

function resolveFileConcurrency(): number {
  return Math.max(2, Math.min(4, Math.floor(availableParallelism() / 2)));
}

async function runFile(
  file: string,
  portRange: string,
  fileConcurrency: number,
  testNamePattern?: string,
): Promise<TestResult> {
  const startedAt = performance.now();
  const command = [
    process.execPath,
    "--no-env-file",
    "test",
    "--timeout",
    "120000",
    "--isolate",
    "--no-orphans",
    "--max-concurrency",
    String(fileConcurrency),
    ...(testNamePattern !== undefined ? ["-t", testNamePattern] : []),
    file,
  ];
  let directory: string | undefined;
  let processHandle: Bun.Subprocess | undefined;
  try {
    const setup = (async () => {
      directory = await mkdtemp(join(tmpdir(), "clanky-test-environment-"));
      activeDirectories.add(directory);
      if (interruptingSignal !== null) {
        return;
      }
      await mkdir(join(directory, "home"), { mode: 0o700 });
    })();
    activeSetup.add(setup);
    try {
      await setup;
    } finally {
      activeSetup.delete(setup);
    }
    if (interruptingSignal !== null || directory === undefined) {
      return {
        file,
        exitCode: 1,
        output: "",
        elapsedMs: performance.now() - startedAt,
      };
    }
    const home = join(directory, "home");
    const environment: Record<string, string> = {};
    for (const name of ["PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TZ", "SYSTEMROOT", "WINDIR"]) {
      const value = process.env[name];
      if (value !== undefined) environment[name] = value;
    }
    Object.assign(environment, {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      CLANKY_DATA_DIR: join(directory, "data"),
      CLANKY_E2E_PORT_RANGE: portRange,
      CLANKY_LOG_LEVEL: process.env["CLANKY_LOG_LEVEL"] ?? "fatal",
    });
    const spawned = Bun.spawn({
      cmd: command,
      cwd: rootDirectory,
      env: environment,
      stdout: "pipe",
      stderr: "pipe",
    });
    processHandle = spawned;
    activeWorkers.add(spawned);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(spawned.stdout).text(),
      new Response(spawned.stderr).text(),
      spawned.exited,
    ]);
    return {
      file,
      exitCode,
      output: [stdout, stderr].filter(Boolean).join("\n").trim(),
      elapsedMs: performance.now() - startedAt,
    };
  } finally {
    if (processHandle !== undefined) {
      activeWorkers.delete(processHandle);
    }
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
      activeDirectories.delete(directory);
    }
  }
}

async function main(): Promise<void> {
  installRunnerSignalHandlers();
  const { mode, files: requestedFiles, testNamePattern } = parseArguments(process.argv.slice(2));
  const discovered = await discoverTests();
  const discoveredSet = new Set(discovered);
  let selected: string[];
  if (requestedFiles.length > 0) {
    const unknown = requestedFiles.filter((file) => !discoveredSet.has(file));
    if (unknown.length > 0) {
      throw new Error(`Unknown E2E test file(s): ${unknown.join(", ")}`);
    }
    selected = [...new Set(requestedFiles)];
  } else {
    selected = mode === "mesh"
      ? discovered.filter((file) => file === meshTestFile)
      : mode === "all"
        ? discovered.filter((file) => !Object.values<string>(optionalTests).includes(file))
        : discovered.filter((file) => file === optionalTests[mode]);
  }
  const files = [...selected].sort((left, right) => {
    const leftRank = HEAVY_TEST_PRIORITY.indexOf(left as (typeof HEAVY_TEST_PRIORITY)[number]);
    const rightRank = HEAVY_TEST_PRIORITY.indexOf(right as (typeof HEAVY_TEST_PRIORITY)[number]);
    if (leftRank !== -1 || rightRank !== -1) {
      return (leftRank === -1 ? Number.MAX_SAFE_INTEGER : leftRank)
        - (rightRank === -1 ? Number.MAX_SAFE_INTEGER : rightRank);
    }
    return left.localeCompare(right);
  });
  if (files.length === 0) {
    throw new Error(`No E2E tests discovered for mode ${mode}`);
  }

  const workerCapacity = resolveWorkerCapacity(files.length);
  const fileConcurrency = resolveFileConcurrency();
  console.log(
    `Running ${String(files.length)} sanity file(s) with ${String(workerCapacity)} worker(s).`,
  );
  const startedAt = performance.now();
  const results: TestResult[] = [];
  let nextFile = 0;
  async function runWorker(workerIndex: number): Promise<void> {
    const portRange = workerPortRange(workerIndex, workerCapacity);
    while (interruptingSignal === null && nextFile < files.length) {
      const file = files[nextFile++]!;
      const result = await runFile(file, portRange, fileConcurrency, testNamePattern);
      if (interruptingSignal !== null) {
        return;
      }
      results.push(result);
      if (result.exitCode !== 0) console.error(`\n== Failure: ${file} ==\n${result.output}`);
    }
  }
  await Promise.all(Array.from({ length: workerCapacity }, (_, index) => runWorker(index)));
  if (interruptingSignal !== null) {
    return;
  }
  for (const result of results.sort((left, right) => left.file.localeCompare(right.file))) {
    const status = result.exitCode === 0 ? "PASS" : "FAIL";
    console.log(`\n== ${status}: ${result.file} (${(result.elapsedMs / 1000).toFixed(1)}s) ==`);
    if (result.exitCode === 0 && result.output) console.log(result.output);
  }
  if (results.some((result) => result.exitCode !== 0)) {
    process.exitCode = 1;
    return;
  }
  console.log(`\nE2E suite passed in ${((performance.now() - startedAt) / 1000).toFixed(1)}s.`);
}

await main();
