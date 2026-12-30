import { Database } from "bun:sqlite";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { createHash } from "crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { AutomationStateStore } from "../src/lib/automation/state";
import type { AutomationConfig } from "../src/lib/automation/config";
import { loadWorkspaceAutomationActions } from "../src/lib/automation/workspace-dashboard";
import {
  DashboardData,
  handleAgentPrs,
  handleAutomations,
  handleLogs,
  handleRunArtifacts,
  handleRunDetail,
  handleRunHarnessLog,
  handleRunHarnessLogs,
  handleRuns,
  handleStats,
  handleWorkerStatus,
} from "../src/lib/observability/dashboard-api";
import type { ApiResponse } from "../src/lib/observability/dashboard-api";
import { handleOverview } from "../src/lib/observability/dashboard-overview";
import { handleAdvisor } from "../src/lib/observability/dashboard-advisor";
import { DashboardPlans } from "../src/lib/observability/dashboard-plans";
import { harnessLogFileName, harnessLogsDir } from "../src/lib/observability/harness-logs";
import { handleQueuedWork } from "../src/lib/observability/queued-work";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { PlanStore } from "../src/lib/state/plans";
import { RunStore } from "../src/lib/state/run-recorder";
import { ScheduledRetryStore } from "../src/lib/state/run-retry";
import { WorkerState } from "../src/lib/state/worker-state";
import { flagNamedMessage, runWorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import { renderLogs, renderStats } from "../src/lib/worker/dashboard-read-render";
import type { WorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import { workspaceDbPath, workspaceStateDir } from "../src/lib/workspace/paths";

setDefaultTimeout(30_000);

const CLI_PATH = join(__dirname, "..", "src", "index.ts");

const WORKSPACE_TOML = `
[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[[automations]]
id = "execution-retro"
enabled = true
cron = "0 3 * * *"
repo = "web"
prompt = "Review yesterday's runs."
`;

interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

function run(command: WorkerReadCommand, args: string[]): Captured {
  let stdout = "";
  let stderr = "";
  const code = runWorkerReadCommand(command, args, {
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
  });
  return { code, stdout, stderr };
}

/** The response body as it travels over HTTP (`undefined` fields dropped). */
function wire(response: ApiResponse): unknown {
  expect(response.status).toBe(200);
  return JSON.parse(JSON.stringify(response.body));
}

/**
 * Drop busy time accrued by the in-progress `local` fixture run: it counts up
 * to "now", so the CLI subprocess and the in-process handler see different
 * values milliseconds apart. Everything else in the body must match exactly.
 */
function withoutLiveBusyTime(body: unknown): unknown {
  const activity = (
    body as { stats?: { activity?: { cells?: { origin: string; busyMs?: number }[] } } }
  )?.stats?.activity;
  for (const cell of activity?.cells ?? []) {
    if (cell.origin === "local") delete cell.busyMs;
  }
  return body;
}

/** Hash every file in the state dir so any write (DB, WAL, new file) shows up. */
function snapshotStateDir(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    result[name] = createHash("sha256")
      .update(readFileSync(join(dir, name)))
      .digest("hex");
  }
  return result;
}

describe("devintern worker read-only dashboard commands", () => {
  let workspaceDir: string;
  let dbPath: string;
  let runIds: { retro: number; failed: number };
  let logName: string;
  let savedWorkspaceEnv: string | undefined;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "worker-read-cli-"));
    savedWorkspaceEnv = process.env.DEVINTERN_WORKSPACE_DIR;
    process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
    writeFileSync(join(workspaceDir, "workspace.toml"), WORKSPACE_TOML);
    dbPath = workspaceDbPath(workspaceDir);
    mkdirSync(workspaceStateDir(workspaceDir), { recursive: true });

    const runs = new RunStore(dbPath);
    const retro = runs.createRun({
      origin: "scheduled",
      automationId: "execution-retro",
      taskKey: "execution-retro-2026-11-17",
      repo: "web",
      harness: "claude-code",
    });
    runs.addStage(retro, "implementation", "succeeded", "agent ran", JSON.stringify({ turns: 3 }));
    runs.finishRun(retro, "succeeded");
    const failed = runs.createRun({ origin: "task", taskKey: "PROJ-1", repo: "web" });
    runs.finishRun(failed, "failed", "tests failed");
    runs.createRun({ origin: "local", taskKey: "local-active", repo: "web" });
    runs.close();
    runIds = { retro, failed };

    const state = new WorkerState(dbPath);
    state.recordAgentPr({
      repo: "acme/web",
      prNumber: 7,
      branch: "feature/proj-1",
      taskKey: "PROJ-1",
    });
    state.recordAgentPr({ repo: "acme/web", prNumber: 6, taskKey: "PROJ-0" });
    state.markAgentPrClosed("acme/web", 6, "merged");
    state.setCursor("markdown", "cursor-1");
    state.close();

    const injected = new InjectedTaskStore(dbPath);
    injected.enqueue({
      taskKey: "local-queued",
      repo: "web",
      title: "Queued work",
      body: "Do the thing",
      taskFile: join(workspaceDir, "local-queued.md"),
    });
    injected.close();
    const retries = new ScheduledRetryStore(dbPath);
    retries.schedule({ taskKey: "PROJ-1", runId: failed, repo: "web", actor: "tester" });
    retries.close();
    const schedules = new AutomationStateStore(dbPath);
    schedules.register(
      { id: "execution-retro", cron: "0 3 * * *" } as AutomationConfig,
      1_800_000_000_000,
    );
    schedules.close();

    logName = harnessLogFileName({
      startedAt: new Date(),
      origin: "scheduled",
      runId: retro,
      taskKey: "execution-retro-2026-11-17",
      label: "implementation",
    });
    mkdirSync(harnessLogsDir(workspaceDir), { recursive: true });
    writeFileSync(
      join(harnessLogsDir(workspaceDir), logName),
      "=== devintern harness run ===\nhello\n",
    );
    writeFileSync(
      join(workspaceDir, "worker.stdout.log"),
      "2026-11-17T07:00:00.000Z 🔄 Processing PROJ-1\n2026-11-17T07:00:01.000Z ✅ done\n",
    );
  });

  afterEach(() => {
    if (savedWorkspaceEnv === undefined) delete process.env.DEVINTERN_WORKSPACE_DIR;
    else process.env.DEVINTERN_WORKSPACE_DIR = savedWorkspaceEnv;
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  /** The data source the worker-embedded dashboard serves for this workspace. */
  function embeddedDashboardData(): DashboardData {
    return new DashboardData({
      dbPath,
      queueDbPath: dbPath,
      workingDir: workspaceDir,
      workspaceDir,
      retryMode: "schedule",
      automationActions: loadWorkspaceAutomationActions(workspaceDir),
    });
  }

  test("--json prints exactly the dashboard handler body for every command", () => {
    // Freeze the clock: the in-progress fixture run's busy time counts up to
    // `now`, so CLI and handler output would otherwise differ by a millisecond.
    setSystemTime(new Date());
    const data = embeddedDashboardData();
    try {
      const cases: [WorkerReadCommand, string[], () => ApiResponse][] = [
        ["runs", [], () => handleRuns(data, new URLSearchParams())],
        [
          "runs",
          ["--automation", "execution-retro", "--status", "succeeded", "--limit", "5"],
          () =>
            handleRuns(
              data,
              new URLSearchParams({
                automationId: "execution-retro",
                status: "succeeded",
                limit: "5",
              }),
            ),
        ],
        [
          "runs",
          ["--origin", "task", "--task-key", "PROJ-1", "--offset", "0"],
          () =>
            handleRuns(
              data,
              new URLSearchParams({ origin: "task", taskKey: "PROJ-1", offset: "0" }),
            ),
        ],
        [
          "runs",
          ["--search", "proj", "--status", "failed"],
          () => handleRuns(data, new URLSearchParams({ search: "proj", status: "failed" })),
        ],
        [
          "runs",
          ["show", String(runIds.failed)],
          () => handleRunDetail(data, String(runIds.failed)),
        ],
        ["runs", ["show", String(runIds.retro)], () => handleRunDetail(data, String(runIds.retro))],
        [
          "runs",
          ["logs", String(runIds.retro)],
          () => handleRunHarnessLogs(data, String(runIds.retro)),
        ],
        [
          "runs",
          ["logs", String(runIds.retro), logName],
          () => handleRunHarnessLog(data, String(runIds.retro), logName),
        ],
        [
          "runs",
          ["artifacts", String(runIds.retro)],
          () => handleRunArtifacts(data, String(runIds.retro)),
        ],
        ["stats", [], () => handleStats(data, new URLSearchParams())],
        [
          "stats",
          ["--window", "7d"],
          () => handleStats(data, new URLSearchParams({ window: "7d" })),
        ],
        ["advise", [], () => handleAdvisor(data, new URLSearchParams())],
        ["automations", [], () => handleAutomations(data)],
        ["prs", [], () => handleAgentPrs(data)],
        ["queue", [], () => handleQueuedWork(data)],
        ["status", [], () => handleWorkerStatus(data)],
        ["logs", [], () => handleLogs(data, new URLSearchParams())],
        [
          "logs",
          ["--lines", "1", "--level", "info"],
          () => handleLogs(data, new URLSearchParams({ limit: "1", level: "info" })),
        ],
      ];
      // The in-progress "local-active" run counts busy time up to `now`, so the
      // CLI call and the reference handler call must see the same clock.
      setSystemTime(Date.now());
      for (const [command, args, handler] of cases) {
        const result = run(command, [...args, "--json"]);
        expect({ args: [command, ...args], stderr: result.stderr, code: result.code }).toEqual({
          args: [command, ...args],
          stderr: "",
          code: 0,
        });
        const body = wire(handler()) as Record<string, unknown>;
        // `status` adds the setup-document envelope around the handler body.
        const expected =
          command === "status"
            ? {
                schema: "devintern.worker-status",
                version: 1,
                result: (body.worker as { status: string }).status,
                ...body,
              }
            : body;
        expect(withoutLiveBusyTime(JSON.parse(result.stdout))).toEqual(
          withoutLiveBusyTime(expected),
        );
      }

      // Overview carries a generation timestamp; everything else must match.
      const overview = run("overview", ["--json"]);
      expect(overview.code).toBe(0);
      const { generatedAt: _cli, ...cliOverview } = JSON.parse(overview.stdout);
      const { generatedAt: _api, ...apiOverview } = wire(handleOverview(data)) as Record<
        string,
        unknown
      >;
      expect(cliOverview).toEqual({
        schema: "devintern.worker-overview",
        version: 1,
        result: (apiOverview.worker as { status: string }).status,
        ...apiOverview,
      });
    } finally {
      setSystemTime();
      data.close();
      setSystemTime();
    }
  });

  test("automations shows no next due time for a disabled entry", () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `${WORKSPACE_TOML}
[[automations]]
id = "switched-off"
enabled = false
cron = "30 3 * * *"
repo = "web"
prompt = "Sweep."
`,
    );
    for (const stored of [Date.UTC(2020, 0, 15, 12), Date.UTC(2099, 0, 15, 12)]) {
      const schedules = new AutomationStateStore(dbPath);
      schedules.unregister("switched-off");
      schedules.register({ id: "switched-off", cron: "30 3 * * *" } as AutomationConfig, stored);
      schedules.close();

      const { automations } = JSON.parse(run("automations", ["--json"]).stdout);
      expect(automations[1]).toMatchObject({ id: "switched-off", enabled: false });
      expect(automations[1]).not.toHaveProperty("nextDueAt");
      const row = run("automations", [])
        .stdout.split("\n")
        .find((line) => line.startsWith("switched-off"));
      // ID, KIND, ENABLED, SCHEDULE, REPO, NEXT DUE, LAST RUN
      expect(row?.trim().split(/ {2,}/).slice(5)).toEqual(["-", "-"]);
    }
  });

  test("fixture data is actually served (not an empty fallback)", () => {
    const runs = JSON.parse(run("runs", ["--automation", "execution-retro", "--json"]).stdout);
    expect(runs.total).toBe(1);
    expect(runs.runs[0].id).toBe(runIds.retro);

    const detail = JSON.parse(run("runs", ["show", String(runIds.retro), "--json"]).stdout);
    expect(detail.stages[0].detail).toBe(JSON.stringify({ turns: 3 }));
    expect(detail.harnessLogs.map((log: { name: string }) => log.name)).toEqual([logName]);

    const automations = JSON.parse(run("automations", ["--json"]).stdout).automations;
    expect(automations[0]).toMatchObject({
      id: "execution-retro",
      nextDueAt: 1_800_000_000_000,
      lastRun: { id: runIds.retro },
    });
    expect(JSON.parse(run("prs", ["--json"]).stdout).prs[0].prNumber).toBe(7);
    const merged = JSON.parse(run("prs", ["--state", "merged", "--json"]).stdout).prs;
    expect(merged.map((pr: { prNumber: number }) => pr.prNumber)).toEqual([6]);
    const queue = JSON.parse(run("queue", ["--json"]).stdout);
    expect(queue.items.map((item: { kind: string }) => item.kind).sort()).toEqual([
      "ad-hoc",
      "retry",
    ]);
    const status = JSON.parse(run("status", ["--json"]).stdout);
    expect(status.dbPath).toBe(dbPath);
    expect(status.queue.injected.pending).toBe(1);
  });

  test("human output summarizes the data", () => {
    const runs = run("runs", []);
    expect(runs.code).toBe(0);
    expect(runs.stdout).toContain("execution-retro");
    expect(runs.stdout).toContain("Showing 3 of 3 run(s).");
    const detail = run("runs", ["show", String(runIds.retro)]);
    expect(detail.stdout).toContain("implementation [succeeded] agent ran");
    expect(detail.stdout).toContain('"turns": 3');
    expect(run("stats", ["--window", "all"]).stdout).toContain(
      "Success rate:     50% (excludes auto-merge)",
    );
    expect(run("stats", ["--window", "all"]).stdout).toContain("PRs merged:       1");
    expect(run("status", []).stdout).toContain("Ad-hoc:     1 pending, 0 running");
    expect(run("logs", []).stdout).toContain("Processing PROJ-1");
    const merged = run("prs", ["--state", "merged"]);
    expect(merged.stdout).toContain("MERGED");
    expect(merged.stdout).toContain("PROJ-0");
    expect(run("prs", ["--state", "closed"]).code).not.toBe(0);
  });

  test("logs says so when nothing matches the level; --json keeps its shape", () => {
    expect(run("logs", ["--level", "error"])).toEqual({
      code: 0,
      stdout: "No errors in the recent log.\n",
      stderr: "",
    });
    expect(run("logs", ["--level", "warn"]).stdout).toBe("No warnings in the recent log.\n");
    expect(JSON.parse(run("logs", ["--level", "error", "--json"]).stdout)).toMatchObject({
      available: true,
      entries: [],
      levelCounts: { error: 0 },
    });
  });

  test("log text says what was not read, whether or not anything matched", () => {
    const source = {
      stream: "err" as const,
      exists: true,
      totalBytes: 10,
      readBytes: 0,
      truncated: false,
    };
    const body = {
      available: true,
      entries: [],
      levelCounts: { info: 0, warn: 0, error: 0 },
      truncated: false,
      sources: [{ ...source, path: "/w/worker.stderr.log", error: "EACCES" }],
    };
    expect(renderLogs(body, "error")).toBe(
      "No errors in the recent log.\nCould not read /w/worker.stderr.log: EACCES",
    );
    const complete = { ...body, sources: [] };
    expect(renderLogs(complete)).toBe("No entries in the recent log.");
    expect(renderLogs({ ...complete, truncated: true }, "error")).toBe(
      "No errors in the recent log.\n(older entries were not read)",
    );
    const entry = {
      index: 0,
      timestamp: null,
      level: "error" as const,
      stream: "out" as const,
      message: "boom",
      taskKey: null,
    };
    const lines = renderLogs({ ...body, entries: [entry] }, "error").split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEndWith("error boom");
    expect(lines[1]).toBe("Could not read /w/worker.stderr.log: EACCES");
  });

  test("status says unknown when the worker lock is from another PID namespace", () => {
    writeFileSync(
      join(workspaceDir, ".worker.lock"),
      JSON.stringify({
        pid: 999_999_999,
        timestamp: "2026-11-17T10:11:59.687Z",
        heartbeatAt: new Date().toISOString(),
        pidNamespace: "pid:[foreign-test-namespace]",
      }),
    );
    const text = run("status", []).stdout;
    expect(text).toContain(
      "Worker:     unknown (cannot verify from this sandbox; pid 999999999) since 2026-11-17T10:11:59.687Z",
    );
    expect(JSON.parse(run("status", ["--json"]).stdout).worker).toMatchObject({
      status: "unknown",
      reason: "pid-namespace",
    });
  });

  test("--workspace accepts the workspace dir or its workspace.toml", () => {
    process.env.DEVINTERN_WORKSPACE_DIR = mkdtempSync(join(tmpdir(), "worker-read-other-"));
    try {
      for (const arg of [workspaceDir, join(workspaceDir, "workspace.toml")]) {
        const result = run("runs", ["--workspace", arg, "--json"]);
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout).total).toBe(3);
      }
      // Without the flag the (empty) DEVINTERN_WORKSPACE_DIR is used.
      expect(run("runs", ["--json"]).code).toBe(1);
    } finally {
      rmSync(process.env.DEVINTERN_WORKSPACE_DIR, { recursive: true, force: true });
    }
  });

  test("never writes the database or its state directory", () => {
    const stateDir = workspaceStateDir(workspaceDir);
    // A first read may leave SQLite's empty WAL sidecars; after that the
    // directory must be byte-for-byte unchanged by any command.
    run("status", ["--json"]);
    const before = snapshotStateDir(stateDir);
    for (const [command, args] of [
      ["runs", []],
      ["runs", ["show", String(runIds.failed)]],
      ["runs", ["logs", String(runIds.retro)]],
      ["runs", ["artifacts", String(runIds.retro)]],
      ["stats", []],
      ["automations", []],
      ["prs", []],
      ["queue", []],
      ["status", []],
      ["overview", []],
      ["logs", []],
    ] as [WorkerReadCommand, string[]][]) {
      expect(run(command, [...args, "--json"]).code).toBe(0);
    }
    expect(snapshotStateDir(stateDir)).toEqual(before);
  });

  test("missing database exits non-zero with a clear message and creates nothing", () => {
    const empty = mkdtempSync(join(tmpdir(), "worker-read-empty-"));
    try {
      writeFileSync(join(empty, "workspace.toml"), WORKSPACE_TOML);
      const result = run("runs", ["--workspace", empty, "--json"]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ errorCode: "database_unavailable" });
      expect(result.stderr).toContain(`No worker database at ${workspaceDbPath(empty)}`);
      expect(existsSync(workspaceStateDir(empty))).toBe(false);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("queue before the first worker start explains the empty queue instead of failing", () => {
    const empty = mkdtempSync(join(tmpdir(), "worker-read-empty-queue-"));
    try {
      writeFileSync(join(empty, "workspace.toml"), WORKSPACE_TOML);
      const result = run("queue", ["--workspace", empty]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`No worker database at ${workspaceDbPath(empty)}`);
      expect(result.stdout).toContain("pass --workspace");
      expect(result.stdout).toContain("DEVINTERN_WORKSPACE_DIR");
      expect(result.stdout).toContain(
        "The worker has not started yet; check `devintern worker service status`",
      );
      expect(result.stderr).toBe("");
      expect(existsSync(workspaceStateDir(empty))).toBe(false);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("queue --json before the first worker start stays an error", () => {
    const empty = mkdtempSync(join(tmpdir(), "worker-read-empty-queue-json-"));
    try {
      writeFileSync(join(empty, "workspace.toml"), WORKSPACE_TOML);
      const result = run("queue", ["--workspace", empty, "--json"]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ errorCode: "database_unavailable" });
      expect(result.stderr).toContain(`No worker database at ${workspaceDbPath(empty)}`);
      expect(existsSync(workspaceStateDir(empty))).toBe(false);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("queue with an inaccessible state directory is an error, not an empty queue", () => {
    if (process.getuid?.() === 0) return; // root ignores directory modes
    const denied = mkdtempSync(join(tmpdir(), "worker-read-denied-"));
    const stateDir = workspaceStateDir(denied);
    try {
      writeFileSync(join(denied, "workspace.toml"), WORKSPACE_TOML);
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(workspaceDbPath(denied), "");
      chmodSync(stateDir, 0o000);
      const result = run("queue", ["--workspace", denied]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        `Cannot read the worker database at ${workspaceDbPath(denied)}`,
      );
      expect(result.stderr).not.toContain("The worker has not started yet");
    } finally {
      chmodSync(stateDir, 0o755);
      rmSync(denied, { recursive: true, force: true });
    }
  });

  test("unreadable database exits non-zero", () => {
    const broken = mkdtempSync(join(tmpdir(), "worker-read-broken-"));
    try {
      writeFileSync(join(broken, "workspace.toml"), WORKSPACE_TOML);
      mkdirSync(workspaceStateDir(broken), { recursive: true });
      writeFileSync(workspaceDbPath(broken), "this is not a sqlite database at all, just text");
      const result = run("stats", ["--workspace", broken]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Cannot read the worker database");
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  });

  test("--json read failures print one error object; text output stays off stdout", () => {
    const missing = mkdtempSync(join(tmpdir(), "worker-read-json-missing-"));
    const broken = mkdtempSync(join(tmpdir(), "worker-read-json-broken-"));
    try {
      writeFileSync(join(missing, "workspace.toml"), WORKSPACE_TOML);
      writeFileSync(join(broken, "workspace.toml"), WORKSPACE_TOML);
      mkdirSync(workspaceStateDir(broken), { recursive: true });
      writeFileSync(workspaceDbPath(broken), "this is not a sqlite database at all, just text");
      for (const command of ["overview", "queue", "runs"] as const) {
        for (const [args, errorCode] of [
          [["--workspace", missing], "database_unavailable"],
          [["--workspace", broken], "database_unavailable"],
          [["--bogus"], "invalid_arguments"],
          [["extra"], "invalid_arguments"],
        ] as [string[], string][]) {
          const result = run(command, [...args, "--json"]);
          expect(result.code).toBe(1);
          expect(result.stdout.trim().split("\n")).toHaveLength(1);
          const document = JSON.parse(result.stdout);
          expect(Object.keys(document).sort()).toEqual(["error", "errorCode", "nextSteps"]);
          expect(document.errorCode).toBe(errorCode);
          expect(result.stderr).toContain(document.error);

          // Without --json: same stderr, nothing on stdout. `queue` with no
          // database is the friendly exit-0 message tested above.
          if (command === "queue" && args[1] === missing) continue;
          const text = run(command, args);
          expect(text).toEqual({ code: 1, stdout: "", stderr: result.stderr });
        }
      }
    } finally {
      rmSync(missing, { recursive: true, force: true });
      rmSync(broken, { recursive: true, force: true });
    }
  });

  test("API errors and bad arguments exit non-zero on stderr", () => {
    for (const [command, args, message] of [
      ["runs", ["show", "99999"], "run 99999 not found"],
      ["runs", ["show", "abc"], "run id must be an integer"],
      ["runs", ["--limit", "500"], "limit must be between 1 and 200"],
      ["runs", ["--status", "nope"], "status must be one of"],
      ["stats", ["--window", "3d"], "window must be one of"],
      ["logs", ["--level", "debug"], "level must be one of"],
      ["runs", ["--bogus"], "Unknown option"],
      ["runs", ["show"], "Usage: devintern worker runs show <id>"],
      ["prs", ["extra"], "Usage: devintern worker prs"],
    ] as [WorkerReadCommand, string[], string][]) {
      const result = run(command, [...args, "--json"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(message);
      expect(JSON.parse(result.stdout)).toMatchObject({
        error: expect.stringContaining(message),
        errorCode: expect.any(String),
        nextSteps: expect.any(Array),
      });
    }
  });

  test("400s name the CLI flag and add the --help hint; the API messages are unchanged", () => {
    for (const [command, args, message] of [
      ["logs", ["--lines", "3000"], "--lines must be between 1 and 1000"],
      ["stats", ["--window", "9d"], "--window must be one of: 7d, 30d, 90d, all"],
      ["runs", ["--status", "bogus"], "--status must be one of:"],
      ["runs", ["--limit", "500"], "--limit must be between 1 and 200"],
      ["prs", ["--state", "x"], "--state must be one of: open, merged"],
    ] as [WorkerReadCommand, string[], string][]) {
      const result = run(command, args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`❌ ${message}`);
      expect(result.stderr).toContain(`Run \`devintern worker ${command} --help\` for usage.`);
    }
    const data = embeddedDashboardData();
    try {
      const api = handleLogs(data, new URLSearchParams({ limit: "3000" }));
      expect(api.body).toEqual({ error: "limit must be between 1 and 1000" });
    } finally {
      data.close();
    }
  });

  test("flagNamedMessage maps API params back to flags", () => {
    const runsParams = { "task-key": "taskKey", automation: "automationId", limit: "limit" };
    expect(flagNamedMessage("taskKey must be x", runsParams)).toBe("--task-key must be x");
    expect(flagNamedMessage("automationId must be x", runsParams)).toBe("--automation must be x");
    expect(flagNamedMessage("limit must be x", { lines: "limit" })).toBe("--lines must be x");
    expect(flagNamedMessage("run id must be an integer", runsParams)).toBe(
      "run id must be an integer",
    );
    expect(flagNamedMessage("limit must be x")).toBe("limit must be x");
  });

  test("runs show prints the predicted size and traits", () => {
    const show = (detail: object) => {
      const runs = new RunStore(dbPath);
      const id = runs.createRun({ origin: "task", taskKey: "PROJ-9", repo: "web" });
      runs.addStage(id, "feasibility", "succeeded", "clear", JSON.stringify(detail));
      runs.finishRun(id, "succeeded");
      runs.close();
      const args = ["show", String(id)];
      return {
        text: run("runs", args).stdout,
        stage: JSON.parse(run("runs", [...args, "--json"]).stdout).stages[0],
      };
    };
    const verdict = { isImplementable: true, clarityScore: 8, summary: "clear" };
    const prediction = {
      size: "medium",
      sizeConfidence: "low",
      sizeReason: "Two packages change.",
      traits: ["ux", "docs"],
    };
    const full = show({ ...verdict, ...prediction });
    expect(full.text).toContain(
      "Size:       medium (predicted, low confidence): Two packages change.",
    );
    expect(full.text).toContain("Traits:     ux, docs");
    expect(JSON.parse(full.stage.detail)).toMatchObject(prediction);

    const bare = show({ ...verdict, size: "small", traits: [] });
    expect(bare.text).toContain("Size:       small (predicted)\n");
    expect(bare.text).toContain("Traits:     none");

    const none = show(verdict);
    expect(none.text).not.toContain("Size:");
    expect(none.text).not.toContain("Traits:");
  });

  test("runs show says which rule chose the model", () => {
    const runs = new RunStore(dbPath);
    const routed = runs.createRun({ origin: "task", taskKey: "PROJ-10", repo: "web" });
    const plain = runs.createRun({ origin: "task", taskKey: "PROJ-11", repo: "web" });
    const decision = {
      rule: "sonnet-trial",
      model: "sonnet",
      harness: "claude-code",
      split: true,
      weights: { opus: 50, sonnet: 50 },
    };
    runs.modelRouting.set(routed, decision);
    runs.close();
    expect(run("runs", ["show", String(routed)]).stdout).toContain(
      "Model:      sonnet (rule sonnet-trial, split)\n",
    );
    const document = (id: number) =>
      JSON.parse(run("runs", ["show", String(id), "--json"]).stdout) as { run: object };
    expect(document(routed).run).toMatchObject({ modelRouting: decision });
    expect(run("runs", ["show", String(plain)]).stdout).not.toContain("Model:");
    expect(document(plain).run).not.toHaveProperty("modelRouting");
  });

  test("runs show|logs|artifacts of an unknown run fail with not_found, with and without --json", () => {
    for (const sub of ["show", "logs", "artifacts"]) {
      const text = run("runs", [sub, "99999"]);
      expect({ sub, code: text.code, stdout: text.stdout }).toEqual({ sub, code: 1, stdout: "" });
      expect(text.stderr).toContain("run 99999 not found");
      const json = run("runs", [sub, "99999", "--json"]);
      expect(json.code).toBe(1);
      const document = JSON.parse(json.stdout) as {
        error: string;
        errorCode: string;
        nextSteps: { id: string; command: string }[];
      };
      expect(document.error).toBe("run 99999 not found");
      expect(document.errorCode).toBe("not_found");
      expect(document.nextSteps[0]?.command).toStartWith("devintern worker runs --json");
    }
  });

  test("--help describes each command without touching the database", () => {
    rmSync(workspaceStateDir(workspaceDir), { recursive: true, force: true });
    for (const [command, args, route] of [
      ["runs", [], "GET /api/runs"],
      ["runs", ["show"], "GET /api/runs/:id"],
      ["runs", ["logs"], "harness-logs"],
      ["runs", ["artifacts"], "artifacts"],
      ["stats", [], "GET /api/stats"],
      ["automations", [], "GET /api/automations"],
      ["prs", [], "GET /api/agent-prs"],
      ["queue", [], "GET /api/queue"],
      ["status", [], "GET /api/worker"],
      ["overview", [], "GET /api/overview"],
      ["logs", [], "GET /api/logs"],
    ] as [WorkerReadCommand, string[], string][]) {
      const result = run(command, [...args, "--help"]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Usage: devintern worker");
      expect(result.stdout).toContain(route);
      expect(result.stdout).toContain("--json");
    }
    expect(existsSync(workspaceStateDir(workspaceDir))).toBe(false);
  });
});

describe("devintern worker runs on a read-only state directory", () => {
  let workspaceDir: string;
  let stateDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "worker-read-ro-"));
    stateDir = workspaceStateDir(workspaceDir);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(workspaceDir, "workspace.toml"), WORKSPACE_TOML);
  });

  afterEach(() => {
    chmodSync(stateDir, 0o755);
    for (const name of readdirSync(stateDir)) chmodSync(join(stateDir, name), 0o644);
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  async function cli(args: string[]): Promise<Captured> {
    const proc = Bun.spawn({
      cmd: ["bun", CLI_PATH, "worker", ...args],
      cwd: workspaceDir,
      env: {
        ...process.env,
        DEVINTERN_WORKSPACE_DIR: workspaceDir,
        DEVINTERN_NO_UPDATE: "1",
        SENTRY_DISABLED: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  }

  test("reads rows that exist only in a live WAL, without writing anything", async () => {
    const dbPath = workspaceDbPath(workspaceDir);
    const store = new RunStore(dbPath);
    store.close();
    // The "worker": a writer that keeps its connection (and the WAL) open and
    // never checkpoints, so the new rows live only in the -wal file.
    const writer = new Database(dbPath);
    try {
      writer.run("PRAGMA journal_mode = WAL");
      writer.run("PRAGMA wal_autocheckpoint = 0");
      const recorder = new RunStore(dbPath);
      for (let i = 0; i < 3; i++) {
        const id = recorder.createRun({ origin: "scheduled", automationId: "execution-retro" });
        recorder.finishRun(id, "succeeded");
      }
      // RunStore.close() would checkpoint only as the last connection; the
      // writer above stays open, so the WAL keeps the rows.
      recorder.close();
      expect(readFileSync(`${dbPath}-wal`).length).toBeGreaterThan(0);

      // Simulate the sandbox's read-only mount.
      for (const name of readdirSync(stateDir)) chmodSync(join(stateDir, name), 0o444);
      chmodSync(stateDir, 0o555);
      let writable = true;
      try {
        writeFileSync(join(stateDir, "probe"), "x");
      } catch {
        writable = false;
      }
      if (writable) {
        // Running as root: permissions are not enforced, nothing to verify.
        rmSync(join(stateDir, "probe"), { force: true });
        return;
      }
      const before = snapshotStateDir(stateDir);

      const result = await cli([
        "runs",
        "--automation",
        "execution-retro",
        "--limit",
        "3",
        "--json",
      ]);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      const body = JSON.parse(result.stdout);
      expect(body.total).toBe(3);
      expect(body.runs).toHaveLength(3);

      const stats = await cli(["stats", "--window", "7d", "--json"]);
      expect(stats.code).toBe(0);
      expect(JSON.parse(stats.stdout).stats.totals.runs).toBe(3);

      expect(snapshotStateDir(stateDir)).toEqual(before);
    } finally {
      // Let the writer checkpoint and clean up its WAL on close.
      chmodSync(stateDir, 0o755);
      for (const name of readdirSync(stateDir)) chmodSync(join(stateDir, name), 0o644);
      writer.close();
    }
  });

  test("pipes a large `runs show --json` document in full before exiting", async () => {
    const store = new RunStore(workspaceDbPath(workspaceDir));
    const id = store.createRun({ origin: "task", taskKey: "PROJ-BIG", repo: "web" });
    for (let i = 0; i < 8; i++) {
      store.addStage(id, "implementation", "succeeded", `stage ${i}`, "x".repeat(49_000));
    }
    store.finishRun(id, "succeeded");
    store.close();

    // A slow consumer on a real OS pipe (Bun.spawn's own pipe is read eagerly):
    // the reader waits before draining, so the CLI's write is still queued when
    // it finishes. Exiting without flushing loses everything past the first
    // pipe buffer. Exit with the CLI's status, not the reader's.
    const proc = Bun.spawn({
      cmd: [
        "bash",
        "-c",
        '"$@" | { sleep 1; cat; }; exit "${PIPESTATUS[0]}"',
        "bash",
        "bun",
        CLI_PATH,
        "worker",
        "runs",
        "show",
        String(id),
        "--json",
      ],
      cwd: workspaceDir,
      env: {
        ...process.env,
        DEVINTERN_WORKSPACE_DIR: workspaceDir,
        DEVINTERN_NO_UPDATE: "1",
        SENTRY_DISABLED: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout.length).toBeGreaterThan(256 * 1024);
    const body = JSON.parse(stdout);
    expect(body.run.id).toBe(id);
    expect(stdout).toBe(`${JSON.stringify(body)}\n`);
  });
});

const PLAN_BRIEF =
  "## Goal\nAdd retries to the checkout client.\n\nKeep the change inside the checkout module and " +
  "follow the existing error handling style. Add tests next to the code you change and keep the " +
  "diff small enough that a reviewer can read it in one sitting without context from this chat.\n\n" +
  "## Acceptance\n- covered by a test\n";

/** An enqueued two-task plan with one open question; returns its id. */
function seedPlan(
  workspaceDir: string,
  recommendation?: { option: string; reason?: string },
): string {
  const proposal = proposePlan(
    workspaceDir,
    {
      title: "Retries",
      goal: "Retry checkout",
      contract: Array.from({ length: 12 }, (_, i) => `Rule ${i + 1}.`).join("\n"),
      tasks: [
        { localId: "a", title: "First", brief: PLAN_BRIEF, repo: "web" },
        { localId: "b", title: "Second", brief: PLAN_BRIEF, repo: "web", dependsOn: ["a"] },
      ],
    },
    "cli",
  );
  if (!proposal.ok) throw new Error(proposal.errors.join("; "));
  const planId = proposal.plan.id;
  const enqueued = enqueuePlan({ workspaceDir, planId, actor: "tester" });
  if (!enqueued.ok) throw new Error(enqueued.error);
  const plans = new PlanStore(workspaceDbPath(workspaceDir));
  plans.supervision().addQuestion({
    planId,
    taskKey: enqueued.tasks[0]!.taskKey,
    question: "Retry on 429 too?",
    options: ["Yes", "No"],
    askedBy: "supervisor",
    ...(recommendation ? { recommendation } : {}),
  });
  plans.close();
  return planId;
}

describe("devintern worker plans", () => {
  let workspaceDir: string;
  let savedWorkspaceEnv: string | undefined;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "worker-read-plans-"));
    savedWorkspaceEnv = process.env.DEVINTERN_WORKSPACE_DIR;
    process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
    writeFileSync(join(workspaceDir, "workspace.toml"), WORKSPACE_TOML);
    setSystemTime(new Date("2026-11-17T12:00:00Z"));
  });

  afterEach(() => {
    setSystemTime();
    if (savedWorkspaceEnv === undefined) delete process.env.DEVINTERN_WORKSPACE_DIR;
    else process.env.DEVINTERN_WORKSPACE_DIR = savedWorkspaceEnv;
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  function route(path: string, query = ""): unknown {
    const plans = new DashboardPlans(workspaceDir);
    return wire(plans.routeGet(path, new URLSearchParams(query))!);
  }

  test("--json prints exactly the plan route bodies", () => {
    const id = seedPlan(workspaceDir);
    const list = run("plans", ["--json"]);
    expect(list.stderr).toBe("");
    expect(JSON.parse(list.stdout)).toEqual(route("/api/plans"));
    expect(JSON.parse(list.stdout).plans).toHaveLength(1);
    expect(JSON.parse(run("plans", ["--status", "draft", "--json"]).stdout)).toEqual(
      route("/api/plans", "status=draft"),
    );
    const detail = run("plans", ["show", id, "--json"]);
    expect(detail.code).toBe(0);
    expect(JSON.parse(detail.stdout)).toEqual(route(`/api/plans/${id}`));
    expect(JSON.parse(detail.stdout).tasks).toHaveLength(2);
  });

  test("human output lists plans and shows one with its open question", () => {
    const id = seedPlan(workspaceDir);
    const list = run("plans", []);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain("ID");
    expect(list.stdout).toMatch(new RegExp(`${id}\\s+active\\s+0/2 done\\s+1 open\\s+Retries`));

    const detail = run("plans", ["show", id]);
    expect(detail.code).toBe(0);
    for (const text of [
      `Plan ${id}: Retries`,
      "Status:     active",
      "Retry checkout",
      "Open questions (1):",
      "[a] Retry on 429 too?",
      "- Yes",
      "- No",
      `devintern worker plans answer ${id} <questionId> --answer <text>`,
      "a  [pending] First  (web)",
      "b  [pending] Second  (web)",
      "After: a",
      "Rule 8.",
      "4 more line(s) (--json)",
      "proposed by cli",
    ]) {
      expect(detail.stdout).toContain(text);
    }
    expect(detail.stdout).not.toContain("Rule 9.");
  });

  test("show prints a question's recommendation, and nothing when it has none", () => {
    const recommendation = { option: "No", reason: "It is safer." };
    const id = seedPlan(workspaceDir, recommendation);
    expect(run("plans", ["show", id]).stdout).toContain(
      "      - No\n      Recommended: No\n      Why: It is safer.\n",
    );
    expect(JSON.parse(run("plans", ["show", id, "--json"]).stdout).questions).toMatchObject([
      { recommendation },
    ]);
    const plain = seedPlan(workspaceDir);
    expect(run("plans", ["show", plain]).stdout).not.toContain("Recommended");
    const [question] = JSON.parse(run("plans", ["show", plain, "--json"]).stdout).questions;
    expect(question).not.toHaveProperty("recommendation");
  });

  test("an invalid --status names the flag; an unknown or malformed id is not_found", () => {
    seedPlan(workspaceDir);
    const status = run("plans", ["--status", "bogus"]);
    expect(status.code).toBe(1);
    expect(status.stdout).toBe("");
    expect(status.stderr).toContain("--status must be one of draft, active, completed, cancelled");
    expect(status.stderr).toContain("devintern worker plans --help");

    for (const id of ["plan_abc123", "nope", "plan_abc123/cancel"]) {
      const json = run("plans", ["show", id, "--json"]);
      expect(json.code).toBe(1);
      expect(json.stderr).toContain(`plan ${id} not found`);
      expect(JSON.parse(json.stdout)).toEqual({
        error: `plan ${id} not found`,
        errorCode: "not_found",
        nextSteps: [expect.objectContaining({ id: "list-plans" })],
      });
      const text = run("plans", ["show", id]);
      expect({ code: text.code, stdout: text.stdout }).toEqual({ code: 1, stdout: "" });
    }
  });

  test("a workspace without a database has no plans, and nothing is created", () => {
    const list = run("plans", ["--json"]);
    expect(list.code).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual({ plans: [] });
    expect(run("plans", []).stdout).toBe("No plans.\n");
    expect(run("plans", ["show", "plan_abc123"]).stderr).toContain("plan plan_abc123 not found");
    expect(existsSync(workspaceStateDir(workspaceDir))).toBe(false);
  });

  test("a database without plan tables has no plans", () => {
    const runs = new RunStore(workspaceDbPath(workspaceDir));
    runs.createRun({ origin: "task", taskKey: "PROJ-1" });
    runs.close();
    expect(JSON.parse(run("plans", ["--json"]).stdout)).toEqual({ plans: [] });
  });

  test("never writes the state directory, even when it is read-only", () => {
    const id = seedPlan(workspaceDir);
    const stateDir = workspaceStateDir(workspaceDir);
    // Keep a connection open so the WAL and shm files exist, as with a live worker.
    const holder = new Database(workspaceDbPath(workspaceDir));
    holder.query("SELECT count(*) FROM plans").get();
    try {
      for (const name of readdirSync(stateDir)) chmodSync(join(stateDir, name), 0o444);
      chmodSync(stateDir, 0o555);
      const before = snapshotStateDir(stateDir);
      for (const args of [["--json"], ["show", id, "--json"], [], ["show", id]]) {
        const result = run("plans", args);
        expect({ args, code: result.code, stderr: result.stderr }).toEqual({
          args,
          code: 0,
          stderr: "",
        });
      }
      expect(snapshotStateDir(stateDir)).toEqual(before);
    } finally {
      chmodSync(stateDir, 0o755);
      for (const name of readdirSync(stateDir)) chmodSync(join(stateDir, name), 0o644);
      holder.close();
    }
  });
});

test("the worker dispatcher routes exactly the read-only command names", async () => {
  const cliSource = readFileSync(join(__dirname, "..", "src", "lib", "worker", "cli.ts"), "utf8");
  const listed = cliSource.match(/WORKER_READ_SUBCOMMANDS = new Set\(\[([^\]]*)\]\)/)?.[1] ?? "";
  const names = [...listed.matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort();
  const { WORKER_READ_COMMANDS } = await import("../src/lib/worker/dashboard-read-cli");
  expect(names).toEqual([...WORKER_READ_COMMANDS].sort());
});

describe("worker stats formatter", () => {
  function statsFor(
    runs: { origin: "task" | "auto_merge"; status: "succeeded" | "failed" | "escalated" }[],
  ) {
    const dir = mkdtempSync(join(tmpdir(), "stats-format-"));
    const store = new RunStore(join(dir, "queue.db"));
    try {
      for (const entry of runs) {
        const id = store.createRun({ origin: entry.origin, harness: "claude-code" });
        store.finishRun(id, entry.status);
      }
      return store.getStats(null);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("labels the headline scope and reports auto-merge outcomes on their own line", () => {
    const stats = statsFor([
      { origin: "task", status: "succeeded" },
      { origin: "task", status: "escalated" },
      { origin: "auto_merge", status: "succeeded" },
      { origin: "auto_merge", status: "escalated" },
      { origin: "auto_merge", status: "escalated" },
      { origin: "auto_merge", status: "failed" },
    ]);
    const out = renderStats({ window: "all", stats });
    expect(out).toContain("Success rate:     50% (excludes auto-merge)");
    expect(out).toContain("Escalation rate:  50% (excludes auto-merge)");
    expect(out).toContain("Auto-merge:       1 merged, 2 left for review, 1 failed");
  });

  test("omits the auto-merge line when the window has no auto-merge runs", () => {
    const out = renderStats({
      window: "all",
      stats: statsFor([{ origin: "task", status: "succeeded" }]),
    });
    expect(out).toContain("Success rate:     100% (excludes auto-merge)");
    expect(out).not.toContain("Auto-merge:");
    expect(out).not.toContain("Interrupted:");
  });

  test("reports runs interrupted by a worker stop on their own line", () => {
    const stats = statsFor([{ origin: "task", status: "succeeded" }]);
    const out = renderStats({ window: "all", stats: { ...stats, interruptedByStop: 2 } });
    expect(out).toContain(
      "Interrupted:      2 runs by a worker stop (resumed separately, excluded from rates)",
    );
    const single = renderStats({ window: "all", stats: { ...stats, interruptedByStop: 1 } });
    expect(single).toContain("Interrupted:      1 run by a worker stop");
  });

  test("shows no headline rates when only auto-merge runs finished", () => {
    const out = renderStats({
      window: "all",
      stats: statsFor([{ origin: "auto_merge", status: "escalated" }]),
    });
    expect(out).toContain("Success rate:     - (excludes auto-merge)");
    expect(out).toContain("Escalation rate:  - (excludes auto-merge)");
    expect(out).toContain("Auto-merge:       0 merged, 1 left for review");
  });

  test("reports the shipped metric on one line, and omits it for older workers", () => {
    const stats = statsFor([{ origin: "task", status: "succeeded" }]);
    const shipped = {
      total: 30,
      mergedPrs: 23,
      autoMerged: 5,
      teamPrsAutoMerged: 4,
      automationRuns: 3,
      perWeek: [],
    };
    const out = renderStats({ window: "30d", stats: { ...stats, mergedPrs: 23, shipped } });
    expect(out).toContain(
      "Shipped:          30 (23 PRs merged, 4 teammate PRs auto-merged, 3 automation runs)",
    );
    const single = renderStats({
      window: "30d",
      stats: {
        ...stats,
        shipped: { ...shipped, total: 3, mergedPrs: 1, teamPrsAutoMerged: 1, automationRuns: 1 },
      },
    });
    expect(single).toContain("(1 PR merged, 1 teammate PR auto-merged, 1 automation run)");
    expect(renderStats({ window: "30d", stats })).not.toContain("Shipped:");
  });
});
