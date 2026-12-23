/**
 * One host-wide slot for full offline suite runs. `bun test --parallel` starts a
 * worker per CPU core, so several full runs at once overload the host and tests
 * that are fine on their own time out.
 *
 * The slot is an open SQLite `BEGIN EXCLUSIVE` transaction: the kernel releases
 * its file lock when the holder dies, however it dies, and it needs no PID
 * checks (sandboxed agents may live in separate PID namespaces).
 */
import { Database } from "bun:sqlite";
import { availableParallelism, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ensurePrivateDirectory, perUserTempDir } from "@devintern/agent-harness";

export interface SlotOptions {
  /** Directories to try for the lock file, in order. */
  dirs?: string[];
  /** How long to wait for the slot before running anyway. */
  waitMs?: number;
  /** How often to retry. */
  pollMs?: number;
  /** How often to repeat the "still waiting" line. */
  noticeMs?: number;
}

export interface SuiteRun extends SlotOptions {
  /** Command that runs tests; the directory or filters and flags are appended. */
  command: string[];
  /** Extra arguments from the command line. */
  args: string[];
  cwd?: string;
}

const SUITE_DIR = "tests/local";

/** `bun test` flags whose value may be the next argument, so it is not a filter. */
const VALUE_FLAGS = new Set([
  "--timeout",
  "--reporter",
  "--reporter-outfile",
  "--reporter-junit-suites",
  "--seed",
  "--rerun-each",
  "--retry",
  "--max-concurrency",
  "--parallel-delay",
  "--shard",
  "--path-ignore-patterns",
  "--coverage-reporter",
  "--coverage-dir",
  "--preload",
  "-r",
  "--timings",
  "--environment",
  "--globals",
]);

/** Flags that narrow a run to some of the suite. */
const FILTER_FLAGS = /^(-t|--test-name-pattern|--changed|--files-from)(=|$)/;

function hasFileArguments(args: string[]): boolean {
  return args.some((arg, index) => {
    if (arg.startsWith("--files-from")) return true;
    if (arg.startsWith("-")) return false;
    const previous = args[index - 1] ?? "";
    return !VALUE_FLAGS.has(previous) && previous !== "-t" && previous !== "--test-name-pattern";
  });
}

/**
 * `/tmp` first: agents under different sandboxes get different `TMPDIR`s, but
 * can share `/tmp`. The name avoids the `devintern-` prefix, whose stale
 * directories the worker deletes, which would split the lock in two.
 */
function defaultDirs(): string[] {
  const name = basename(perUserTempDir("getdevintern-e2e-slot"));
  const roots = process.platform === "win32" ? [tmpdir()] : ["/tmp", tmpdir()];
  return [...new Set(roots.map((root) => join(root, name)))];
}

/** The held slot, `"busy"` when another run holds it, or `null` when `dirs` are unusable. */
function tryAcquire(dirs: string[]): Database | "busy" | null {
  for (const dir of dirs) {
    let db: Database | undefined;
    try {
      ensurePrivateDirectory(dir);
      db = new Database(join(dir, "slot.sqlite"), { create: true });
      db.run("PRAGMA busy_timeout = 0");
      db.run("BEGIN EXCLUSIVE");
      // A read-only file "succeeds" above without locking anything; only a write
      // shows that. It is never committed.
      db.run("PRAGMA user_version = 1");
      return db;
    } catch (error) {
      db?.close();
      if ((error as { code?: string }).code?.startsWith("SQLITE_BUSY")) return "busy";
    }
  }
  return null;
}

function log(message: string): void {
  console.error(`[e2e] ${message}`);
}

/** Wait for the slot. `"timeout"` after `waitMs`; `null` when there is no usable lock location. */
async function waitForSlot(options: SlotOptions): Promise<Database | "timeout" | null> {
  const { dirs = defaultDirs(), waitMs = 20 * 60_000, pollMs = 1000, noticeMs = 30_000 } = options;
  const start = Date.now();
  let nextNotice = start;
  for (;;) {
    const slot = tryAcquire(dirs);
    if (slot !== "busy") return slot;
    const now = Date.now();
    if (now - start >= waitMs) return "timeout";
    if (now >= nextNotice) {
      log(
        `queued, not hung: another full e2e run holds the host slot; waited ${Math.round((now - start) / 1000)}s of at most ${Math.round(waitMs / 1000)}s`,
      );
      nextNotice = now + noticeMs;
    }
    await Bun.sleep(Math.min(pollMs, start + waitMs - now));
  }
}

async function run(command: string[], cwd: string | undefined): Promise<number> {
  const child = Bun.spawn(command, { cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  // Stay alive, and keep the slot, until the tests have stopped.
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, forward);
  try {
    return await child.exited;
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}

/**
 * Run the offline suite, or the files and filters in `args`. Only full runs
 * outside CI queue for the slot; `DEVINTERN_E2E_SLOT=off` turns it off.
 *
 * @returns The test command's exit code.
 */
export async function runSuite(options: SuiteRun): Promise<number> {
  const { command, args, cwd } = options;
  const named = hasFileArguments(args);
  const filtered = named || args.some((arg) => FILTER_FLAGS.test(arg));
  const { CI, DEVINTERN_E2E_SLOT } = process.env;
  const queue = !filtered && (!CI || CI === "false") && DEVINTERN_E2E_SLOT?.toLowerCase() !== "off";

  const slot = queue ? await waitForSlot(options) : null;
  let parallel = "--parallel";
  if (slot === "timeout") {
    const workers = Math.max(1, Math.floor(availableParallelism() / 4));
    parallel = `--parallel=${workers}`;
    log(
      `warning: the slot is still taken; running anyway with ${workers} workers. Timeouts may come from host load.`,
    );
  } else if (queue && slot === null) {
    log("no usable lock location; running without the host slot");
  }

  try {
    // Named files replace the suite directory: bun ORs patterns, so keeping it
    // would run the whole suite anyway.
    const target = named ? [] : [SUITE_DIR];
    return await run([...command, ...target, parallel, "--timeout=30000", ...args], cwd);
  } finally {
    if (slot instanceof Database) slot.close();
  }
}
