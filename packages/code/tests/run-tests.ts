import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { sweepStaleDevinternTempDirs } from "../src/lib/utils/temp-cleanup";
import { checkoutHead, headMoveReport } from "./setup/checkout-head";
import { GUARD_FILES } from "./setup/guard-files";
import { mutatingServiceCalls, SERVICE_MANAGER_COMMANDS } from "./setup/service-stubs";
import { normalizeTestArgs, parallelTestFlags } from "./setup/test-args";
import { stripWorkerInjectedEnv } from "./setup/worker-env";

// Test temp dirs are removed on process exit, which a SIGKILLed or timed-out
// run never reaches. Prune what earlier runs abandoned (older than a day) so
// repeated runs cannot fill tmpfs inodes. This uses tmpdir(), so a run inside
// an agent sandbox with its own TMPDIR prunes that directory too.
sweepStaleDevinternTempDirs();

// Give the test child its own TMPDIR so every temp directory a test creates is
// contained in one per-run root. The parent removes that root after the child
// exits (covering crashed/killed runs and leaks), and can inspect it first to
// notice new per-test leaks reliably without racing other processes using the
// host's shared temp directory.
const runTempRoot = mkdtempSync(join(tmpdir(), "devintern-test-run-"));

// Give every bun test child a safe WEBHOOK_QUEUE_DB in its process-start
// environment. The per-file guard (tests/setup/guard-queue-db.ts) re-pins it
// for in-process code, but Bun children spawned WITHOUT an explicit env option
// inherit the environment captured when the test process started, so the pin
// has to exist before that too — otherwise such children could fall back to a
// developer's real .devintern-code/queue.db if their cwd sits inside a
// configured project tree.
//
// DEVINTERN_WORKSPACE_DIR is pinned for the same reason (guard-workspace-dir.ts
// re-pins it per test process): a test-spawned CLI with a stub agent would
// otherwise write harness run logs and other workspace state into the
// developer's real ~/.devintern.
//
// SENTRY_DISABLED is pinned for the same reason (guard-sentry.ts re-pins it in
// each test process): test-spawned CLI subprocesses must never report events
// to the baked-in production Sentry DSN (DEVINTERN-7).
const queueDbTempDir = mkdtempSync(join(tmpdir(), "devintern-test-state-"));
process.on("exit", () => {
  try {
    rmSync(runTempRoot, { recursive: true, force: true });
    rmSync(queueDbTempDir, { recursive: true, force: true });
  } catch {
    // Best effort: leftover temp state under the OS tmpdir is harmless.
  }
});

const existingCeilings = process.env.GIT_CEILING_DIRECTORIES;
// The child's tmpdir() resolves to runTempRoot, so the git ceiling must include
// that path (and the parent tmpdir it lives under).
const gitCeilingDirectories = [resolve(tmpdir()), resolve(runTempRoot), existingCeilings]
  .filter((value): value is string => Boolean(value))
  .join(delimiter);

// Service-manager commands resolve through PATH, so shadow them with stubs
// that never reach the real systemd/launchd. The service unit name is fixed
// (`devintern-worker`), so a test that fakes `homedir` but forgets to inject
// `run` would otherwise `systemctl --user restart` the developer's live worker
// — and, when the suite runs inside a worker task, kill every running task.
// Each stub logs its call and fails; a state-changing call fails the suite.
const serviceStubDir = join(queueDbTempDir, "service-stubs");
const serviceStubLog = join(queueDbTempDir, "service-stub-calls.log");
mkdirSync(serviceStubDir, { recursive: true });
for (const command of SERVICE_MANAGER_COMMANDS) {
  const stub = join(serviceStubDir, command);
  writeFileSync(
    stub,
    `#!/bin/sh\nprintf '%s\\n' "${command} $*" >> ${JSON.stringify(serviceStubLog)}\n` +
      `echo "${command} is stubbed in tests; inject a run function instead" >&2\nexit 1\n`,
  );
  chmodSync(stub, 0o755);
}

// Ambient prompt overrides make prompt-rendering tests non-hermetic: a
// developer's DEVINTERN_PROMPTS_DIR would silently change their results. The same applies to the rest of the
// worker-injected environment when an agent runs the suite from inside a
// worker task subprocess, so strip the whole set from the child environment
// and let the per-file guard handle in-process code.
const childEnv = { ...process.env };
stripWorkerInjectedEnv(childEnv);

// A developer's agent configuration must not leak into the suite either:
// DEVINTERN_HARNESS_CHAIN changes which harness counts as primary (suppressing
// AGENT_MODEL), and *_CLI_PATH / DSH_HOME / the custom-DSH_HOME opt-in can
// point tests at tools and state outside the isolated temp directories. Tests
// that need a harness configure it explicitly.
//
// The two DeepSeek live smokes are explicitly opt-in (DSH_LIVE_TEST=1) and
// document DSH_CLI_PATH/DSH_HOME for a non-PATH dsh install or profile dir, so
// keep exactly those two overrides in that mode.
const liveDsh = childEnv.DSH_LIVE_TEST === "1";
const keepForLiveDsh = new Set(["DSH_CLI_PATH", "DSH_HOME"]);
for (const key of Object.keys(childEnv)) {
  if (keepForLiveDsh.has(key) && liveDsh) {
    continue;
  }
  if (key.endsWith("_CLI_PATH") || key.endsWith("_MODEL")) {
    delete childEnv[key];
  }
}
for (const key of [
  "AGENT_HARNESS",
  "DEVINTERN_HARNESS_CHAIN",
  "AGENT_MODEL",
  "AGENT_EFFORT",
  "DSH_HOME",
  "DEVINTERN_SANDBOX_ALLOW_CUSTOM_DSH_HOME",
]) {
  if (keepForLiveDsh.has(key) && liveDsh) {
    continue;
  }
  delete childEnv[key];
}

// DevIntern's own worker runtime must not leak into the suite. The worker
// marker makes the CLI skip project `.env` loading and makes workspace
// credential lookup return null, while the webhook auto-review variables
// override the startup iteration cap. Both hide real regressions when the
// suite is run from a worker checkout.
for (const key of [
  "DEVINTERN_WORKER_SUBPROCESS",
  "DEVINTERN_WORKER_CHILD",
  "DEVINTERN_WORKSPACE_REPO",
  "DEVINTERN_WORKSPACE_TEAM",
  "DEVINTERN_LINEAR_CREDENTIAL_TEAM",
  "DEVINTERN_WORKSPACE_PIPELINE_REPO",
  "DEVINTERN_MODEL_ROUTING",
  "DEVINTERN_RUN_ORIGIN",
  "DEVINTERN_ERROR_MONITOR_PROVIDER",
  "DEVINTERN_ACTIONED_SOURCE",
  "DEVINTERN_USAGE_LIMIT_FILE",
  "WEBHOOK_AUTO_REVIEW",
  "WEBHOOK_AUTO_REVIEW_MAX_ITERATIONS",
]) {
  delete childEnv[key];
}

// Bun only reads bunfig.toml from the process cwd, and the inner Bun runs with
// cwd=tests/, so packages/code/bunfig.toml (the file that lists the guards) is
// never discovered here. Pass the same guards explicitly, otherwise the guard
// chain is inert in the normal `bun run test` path: the env pins below keep the
// suite safe, but guard-git-state's process.chdir ban and guard-queue-db's
// tamper detection would never load, and dropping a guard from bunfig.toml
// would go unnoticed.
const GUARD_PRELOADS = GUARD_FILES.flatMap((name) => [
  "--preload",
  join(import.meta.dir, "setup", name),
]);

// The inner Bun resolves path arguments against tests/, so a package-relative
// path such as `tests/foo.test.ts` would match nothing. Rewrite paths that
// exist relative to the invoking directory into tests/-relative ones.
const testArgs = normalizeTestArgs(process.argv.slice(2), process.cwd(), import.meta.dir);

// Test files run in parallel worker processes (one per CPU core). Each worker
// starts with the environment below and re-runs the guard preloads for every
// file, which pin a fresh queue DB and workspace dir. DEVINTERN_TEST_SERIAL=1
// runs everything in one process instead.
const parallelFlags = parallelTestFlags(testArgs, process.env);

// Tests must never move the HEAD of the checkout they run in. Git logs every
// command the test child runs to this file, so a move can be told apart from a
// commit someone else makes in the same checkout during the run.
const gitTraceFile = join(queueDbTempDir, "git-trace.jsonl");
const headBefore = checkoutHead(import.meta.dir);

const command = ["bun", "test", "--timeout=30000", ...parallelFlags, ...GUARD_PRELOADS];
const child = Bun.spawn([...command, ...testArgs], {
  cwd: import.meta.dir,
  env: {
    ...childEnv,
    PATH: [serviceStubDir, childEnv.PATH].filter(Boolean).join(delimiter),
    GIT_CEILING_DIRECTORIES: gitCeilingDirectories,
    TMPDIR: runTempRoot,
    WEBHOOK_QUEUE_DB: join(queueDbTempDir, "queue.db"),
    DEVINTERN_WORKSPACE_DIR: join(queueDbTempDir, "workspace"),
    SENTRY_DISABLED: "1",
    GIT_TRACE2_EVENT: gitTraceFile,
    GIT_TRACE2_EVENT_BRIEF: "1",
    // Test dashboards never shell out to the developer's real `tailscale`.
    DASHBOARD_TAILSCALE_AUTODETECT: "0",
    // Code under test never opens the developer's real browser.
    DEVINTERN_NO_BROWSER: "1",
  },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});

const exitCode = await child.exited;
// Long-lived shared temp locations plus tool caches are intentional; anything
// else left in the per-run root is an uncleaned per-test directory/file.
const ALLOWED_TEMP_LEFTOVERS = [
  /^devintern-prompts(?:-\d+)?$/,
  /^devintern-tasks(?:-\d+)?$/,
  /^node-compile-cache$/,
  // Created by the v8-compile-cache package in tools tests spawn (e.g. yarn 1).
  /^v8-compile-cache(?:-\d+)?$/,
  // Lock directory of mise, when a tool that tests spawn (e.g. yarn) is a mise shim.
  /^fslock$/,
];
const tempLeftovers = readdirSync(runTempRoot).sort();
const unexpectedLeftovers = tempLeftovers.filter(
  (name) => !ALLOWED_TEMP_LEFTOVERS.some((pattern) => pattern.test(name)),
);
if (unexpectedLeftovers.length > 0) {
  console.error(
    "\n❌ Tests left temp entries behind in TMPDIR:\n" +
      unexpectedLeftovers.map((name) => `   ${name}`).join("\n") +
      "\nClean them up in the test (or its afterEach/afterAll), even when the test fails.",
  );
}
const calls = existsSync(serviceStubLog) ? readFileSync(serviceStubLog, "utf8") : "";
const mutating = mutatingServiceCalls(calls);
const headMove = await headMoveReport(headBefore, checkoutHead(import.meta.dir), gitTraceFile);
rmSync(runTempRoot, { recursive: true, force: true });
rmSync(queueDbTempDir, { recursive: true, force: true });
if (headMove) console.error(`\n${headMove.message}`);
if (mutating.length > 0) {
  console.error(
    "\n❌ Tests ran state-changing service-manager commands (stubbed, so nothing reached the real " +
      "service). Inject `run` into the service code instead:\n" +
      mutating.map((call) => `   ${call}`).join("\n"),
  );
  process.exit(exitCode === 0 ? 1 : exitCode);
}
const guardFailed = unexpectedLeftovers.length > 0 || headMove?.causedByTests === true;
const finalExitCode = exitCode === 0 && guardFailed ? 1 : exitCode;
process.exit(finalExitCode);
