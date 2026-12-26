/**
 * Workspace worker daemon fixture.
 *
 * Runs the real built CLI as a long-lived `devintern worker` subprocess against
 * a throwaway workspace: one local bare repository, a deterministic agent, and
 * no tracker credentials unless a test supplies a fixture tracker's environment.
 * The helper exposes the shared workspace queue so tests can enqueue injected
 * tasks and observe their rows without sleeping on a fixed timer.
 */

import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isolatedEnvironment } from "./environment";
import { cliPath } from "./fixture-workspace";
import { checkedCommand } from "./process";

const packageRoot = resolve(import.meta.dir, "..");
const fixture = join(packageRoot, "fixtures/simple-project");
const runNowFileName = ".run-now";

/** Phases of {@link WorkerFixture.stop}, in the order they can run. */
const STOP_GRACE_MS = 25_000;
const STOP_KILL_WAIT_MS = 5_000;
const DESCENDANT_TERM_WAIT_MS = 5_000;
const DESCENDANT_KILL_WAIT_MS = 2_000;
/** Longest {@link WorkerFixture.stop} waits with its default grace period. */
export const WORKER_STOP_WORST_CASE_MS =
  STOP_GRACE_MS + STOP_KILL_WAIT_MS + DESCENDANT_TERM_WAIT_MS + DESCENDANT_KILL_WAIT_MS;

/** One row from the worker's durable injected-task queue. */
export interface WorkerInjectedTask {
  id: number;
  task_key: string;
  repo: string;
  title: string;
  body: string;
  status: "pending" | "running" | "done" | "failed" | "cancelled";
  message: string | null;
  task_file: string;
  idempotency_key: string | null;
  actor: string;
  /** Automatic resumes consumed by startup recovery (`WORKER_INJECTED_AUTO_RESUME_LIMIT`). */
  auto_resume_count: number;
  /** Pid of the detached task child spawned for this row, or null when idle. */
  child_pid: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

/** Result of one built-CLI `worker add` invocation. */
export interface WorkerAddResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const INJECTED_COLUMNS = [
  "id",
  "task_key",
  "repo",
  "title",
  "body",
  "task_file",
  "idempotency_key",
  "actor",
  "status",
  "message",
  "auto_resume_count",
  "child_pid",
  "created_at",
  "started_at",
  "finished_at",
].join(", ");

/** Serialize one scheduled automation as a TOML `[[automations]]` table. */
export function automationTable(automation: WorkerAutomation): string[] {
  const lines = [
    "[[automations]]",
    `id = ${JSON.stringify(automation.id)}`,
    `enabled = ${automation.enabled ?? true}`,
  ];
  if (automation.interval !== undefined) {
    lines.push(`interval = ${JSON.stringify(automation.interval)}`);
  } else {
    lines.push(`cron = ${JSON.stringify(automation.cron ?? "* * * * *")}`);
  }
  if (automation.promptFile !== undefined) {
    lines.push(`prompt_file = ${JSON.stringify(automation.promptFile)}`);
  } else {
    lines.push(`prompt = ${JSON.stringify(automation.prompt)}`);
  }
  if (automation.repo !== undefined) lines.push(`repo = ${JSON.stringify(automation.repo)}`);
  if (automation.openPr !== undefined) lines.push(`open_pr = ${automation.openPr}`);
  if (automation.allowNoChanges !== undefined) {
    lines.push(`allow_no_changes = ${automation.allowNoChanges}`);
  }
  return lines;
}

/** Serialize one scheduled estimation as a TOML `[[estimations]]` table. */
function estimationTable(estimation: WorkerEstimation): string[] {
  const lines = [
    "[[estimations]]",
    `id = ${JSON.stringify(estimation.id)}`,
    `enabled = ${estimation.enabled ?? true}`,
  ];
  if (estimation.interval !== undefined) {
    lines.push(`interval = ${JSON.stringify(estimation.interval)}`);
  } else {
    lines.push(`cron = ${JSON.stringify(estimation.cron ?? "* * * * *")}`);
  }
  lines.push(`query = ${JSON.stringify(estimation.query)}`);
  return lines;
}

/** One start or end event from the deterministic agent timeline. */
export interface WorkerAgentTimelineEvent {
  mode: string;
  event: "start" | "end";
  at: number;
}

/** Prefix of the per-harness usage-limit keys persisted in `webhook_meta`. */
const RATE_LIMIT_KEY_PREFIX = "rate_limit:";

/** Key of the persisted active harness in `webhook_meta`. */
const ACTIVE_HARNESS_KEY = "failover:active_harness";

/** One row from the worker's shared run-record table. */
export interface WorkerRunRecord {
  id: number;
  origin: string;
  tracker: string | null;
  automation_id: string | null;
  task_key: string | null;
  team: string | null;
  /** Harness that did the run's work. */
  harness: string | null;
  status: string;
  branch: string | null;
  repo: string | null;
  pr_url: string | null;
  outcome_reason: string | null;
  /** `review_hold`, `agent`, `internal` or `environment` for unsuccessful runs. */
  outcome_class: string | null;
  attempt: number | null;
  started_at: number;
  finished_at: number | null;
}

/**
 * One row from `actioned_tasks`. The PR path (`applyActionedTransition`) sets
 * `transitioned` and `transition_status` when it moved the ticket to its
 * post-PR status; the no-PR marker leaves them at `0` and `null`.
 */
export interface WorkerActionedTask {
  verified: number;
  pending: number;
  updated_stamp: string | null;
  transitioned: number;
  transition_status: string | null;
}

/** One `[[automations]]` entry written into the generated workspace.toml. */
export interface WorkerAutomation {
  id: string;
  /** Defaults to enabled. */
  enabled?: boolean;
  /** Exactly one of cron/interval; defaults to every minute. */
  cron?: string;
  interval?: string;
  prompt: string;
  /** Written as `prompt_file` instead of `prompt`, which is then ignored. */
  promptFile?: string;
  repo?: string;
  /** Opt-in PR creation; omitted leaves it unset so the default applies. */
  openPr?: boolean;
  /** Treat an occurrence with no repository changes as a successful no-op. */
  allowNoChanges?: boolean;
}

/**
 * One `[[estimations]]` entry written into the generated workspace.toml.
 *
 * The body is a tracker query. There is no prompt and no repo: a due entry
 * estimates and must not implement, branch, or open a pull request.
 */
export interface WorkerEstimation {
  id: string;
  /** Defaults to enabled. */
  enabled?: boolean;
  /** Exactly one of cron/interval; defaults to every minute when cron is omitted. */
  cron?: string;
  interval?: string;
  query: string;
}

/** One durable schedule cursor from the workspace queue. */
export interface WorkerAutomationSchedule {
  automation_id: string;
  schedule_spec: string;
  next_due_at: number;
  last_scheduled_at: number | null;
  lease_owner: string | null;
  /** 1 while `next_due_at` is a queued catch-up rather than a scheduled occurrence. */
  catch_up_pending: number;
}

/** Worker-embedded dashboard settings written into the generated workspace.toml. */
export interface WorkerDashboardOptions {
  /** `[workspace].dashboard_port`; the embedded server binds `127.0.0.1`. */
  port: number;
  /** `[dashboard].allowed_origins`; defaults to none. */
  allowedOrigins?: string[];
  /** `[dashboard].tailscale_autodetect`; defaults to `false` for hermetic tests. */
  tailscaleAutodetect?: boolean;
}

/** `[workspace]` dashboard keys plus the `[dashboard]` table, as TOML lines. */
function dashboardTomlLines(dashboard: WorkerDashboardOptions | undefined): {
  workspace: string[];
  table: string[];
} {
  if (!dashboard) return { workspace: ["dashboard = false"], table: [] };
  return {
    workspace: ["dashboard = true", `dashboard_port = ${dashboard.port}`],
    table: [
      "[dashboard]",
      `allowed_origins = ${JSON.stringify(dashboard.allowedOrigins ?? [])}`,
      `tailscale_autodetect = ${dashboard.tailscaleAutodetect ?? false}`,
      "",
    ],
  };
}

export interface WorkerFixtureOptions {
  /** Global agent concurrency; defaults to one. */
  maxConcurrency?: number;
  /** Per-repository agent concurrency; defaults to one. */
  maxConcurrencyPerRepo?: number;
  /**
   * `[defaults].worker_task_args` for every task.
   *
   * Defaults to `--create-pr --skip-clarity-check --skip-comments`; omitting
   * `--create-pr` lets a test isolate an automation's own `open_pr` opt-in.
   */
  workerTaskArgs?: string;
  /** Scheduled `[[automations]]` entries; the default workspace has none. */
  automations?: WorkerAutomation[];
  /**
   * Scheduled `[[estimations]]` entries; the default workspace has none.
   *
   * Pair with `tracker` and the fixture tracker's environment. Estimation
   * reads `[defaults].tracker` and refuses trackers that cannot estimate.
   */
  estimations?: WorkerEstimation[];
  /**
   * `[defaults].tracker`. Defaults to `markdown` so the workspace stays
   * credential-free unless a test points it at a fixture tracker.
   */
  tracker?: string;
  /**
   * Enable the worker-embedded dashboard (`[workspace].dashboard = true`).
   *
   * Omitted keeps `dashboard = false`, so existing fixtures never bind a port.
   * Pass a free loopback port (see `freePort`); the generated `[dashboard]`
   * table disables Tailscale Serve autodetection by default so the host's
   * `tailscale` state cannot widen the trusted origins under test.
   */
  dashboard?: WorkerDashboardOptions;
  /** Extra TOML inserted after `[defaults]` and before `[[repos]]`. */
  workspaceTomlExtra?: string;
  /** Extra TOML lines appended to one `[[repos]]` entry, keyed by repo name. */
  repoTomlExtra?: Record<string, string>;
  /** Extra environment variables for the daemon and built CLI. */
  env?: Record<string, string>;
  /** Bun runtime flags for the daemon only, placed before the CLI path (e.g. `--preload`). */
  daemonBunArgs?: string[];
  /** Built CLI entry the daemon runs; defaults to `packages/code/dist/index.js`. */
  daemonEntry?: string;
  /** Extra CLI arguments appended after `worker` for the daemon (e.g. `--no-update`). */
  daemonArgs?: string[];
  /** Repo names to seed; defaults to one fixture repo. */
  repos?: string[];
  /** Prefix for the isolated temporary directory. */
  rootPrefix?: string;
  /**
   * Existing, empty directory to use as the fixture root instead of a fresh
   * one under the OS temp dir. The fixture still removes it on
   * {@link WorkerFixture.dispose}, so pass only a directory the test created.
   * Sandbox coverage needs this: nono's Linux profile grants write on `/tmp`,
   * so a workspace under the temp dir could never prove a denied write.
   */
  root?: string;
}

/** Log captured from the worker subprocess, for readiness and failure reports. */
interface OutputWaiter {
  pattern: RegExp;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Real workspace daemon backed by a local repository.
 *
 * Call {@link prepare}, enqueue tasks with {@link addTask}, then {@link start}
 * and {@link waitForReady}. Always call {@link dispose} in `finally` so the
 * daemon and temporary directories are released.
 */
export class WorkerFixture {
  readonly root: string;
  readonly workspaceDir: string;
  /** Every seeded repo name, primary first. */
  readonly repoNames: string[];
  /** Primary repo name; the first entry of {@link repoNames}. */
  readonly repoName: string;
  readonly baseBranch = "e2e-base";
  /** Bare remote of the primary repo. */
  readonly remote: string;
  /** Seed checkout of the primary repo. */
  readonly seed: string;
  readonly env: ReturnType<typeof isolatedEnvironment>;

  private child: ReturnType<typeof Bun.spawn> | null = null;
  private exitCode: number | undefined;
  private exitPromise: Promise<number> | null = null;
  private output = "";
  private readonly waiters = new Set<OutputWaiter>();
  /** Descendants observed while the daemon was alive, including reparented survivors. */
  private readonly knownDescendants = new Set<number>();
  private descendantTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly options: WorkerFixtureOptions = {}) {
    this.root =
      options.root ?? mkdtempSync(join(tmpdir(), options.rootPrefix ?? "devintern-e2e-worker-"));
    this.workspaceDir = join(this.root, "workspace");
    this.env = isolatedEnvironment(this.root);
    this.repoNames = options.repos?.length ? [...options.repos] : ["fixture"];
    this.repoName = this.repoNames[0]!;
    this.remote = this.remoteFor(this.repoName);
    this.seed = this.seedDir(this.repoName);
    this.env.DEVINTERN_WORKSPACE_DIR = this.workspaceDir;
    this.env.WEBHOOK_QUEUE_DB = this.dbPath;
    Object.assign(this.env, {
      WORKER_INJECTED_INTERVAL_SECONDS: "1",
      DEVINTERN_SKIP_LICENSE_CHECK: "1",
      DEVINTERN_NO_UPDATE: "1",
      DEVINTERN_TELEMETRY_DISABLED: "1",
      AGENT_HARNESS: "claude-code",
      AGENT_SANDBOX: "none",
    });
    Object.assign(this.env, options.env);
  }

  /** Shared workspace database (`<workspace>/state/queue.db`). */
  get dbPath(): string {
    return join(this.workspaceDir, "state", "queue.db");
  }

  /**
   * Workspace singleton lock (`<workspace>/.worker.lock`).
   *
   * The daemon writes `{ pid, timestamp }` here before starting acquirers; a
   * hard kill leaves it behind, so tests read its pid to target the crash and
   * assert the next daemon replaced it.
   */
  get lockFile(): string {
    return join(this.workspaceDir, ".worker.lock");
  }

  /** Pid recorded in the workspace lock, or undefined before/without a daemon. */
  daemonPid(): number | undefined {
    if (!existsSync(this.lockFile)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(this.lockFile, "utf8")) as { pid?: unknown };
      return typeof parsed.pid === "number" ? parsed.pid : undefined;
    } catch {
      // A lock this process is writing right now is not valid JSON yet.
      return undefined;
    }
  }

  /** Complete stdout/stderr captured from the worker so far. */
  get logs(): string {
    return this.output;
  }

  /** Last captured log lines, for failure diagnostics. */
  tail(): string {
    const lines = this.output.trim().split("\n");
    return lines.slice(-80).join("\n");
  }

  /** Records written by the deterministic agent, one per invocation. */
  agentInvocations(): Array<{ mode: string; promptMarkers?: string[]; automation?: string }> {
    const path = this.env.E2E_AGENT_INVOCATIONS;
    if (!path || !existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ReturnType<WorkerFixture["agentInvocations"]>[number]);
  }

  /** Sentinel path a running daemon consumes for one manual drain. */
  get runNowPath(): string {
    return join(this.workspaceDir, runNowFileName);
  }

  /**
   * Start/end events written by the deterministic agent when
   * `E2E_AGENT_TIMELINE` is set (this fixture sets it in {@link prepare}).
   *
   * Events are appended as JSON lines so tests can derive concurrency by
   * sorting real start/end timestamps instead of sampling in a poll loop.
   */
  agentTimeline(): WorkerAgentTimelineEvent[] {
    const path = this.env.E2E_AGENT_TIMELINE;
    if (!path || !existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as WorkerAgentTimelineEvent);
  }

  /**
   * Whether the daemon process is still running.
   *
   * `child.exitCode` is authoritative as soon as the process is reaped, even
   * before the `exited` callback records {@link exitCode}, so a daemon that
   * just died cannot be reported as running.
   */
  get running(): boolean {
    return this.child !== null && this.child.exitCode === null && this.exitCode === undefined;
  }

  /** Daemon exit code once it has exited on its own, otherwise undefined. */
  get exitStatus(): number | undefined {
    return this.exitCode ?? this.child?.exitCode ?? undefined;
  }

  /**
   * Seed the local bare repository and write a credential-free workspace.
   *
   * By default the workspace has no task query, automation, estimation, or
   * error monitor, so enqueue work before {@link start}: the worker then takes
   * the documented injection-only exception instead of exiting for lack of
   * configured work. Passing `automations` adds scheduled `[[automations]]`
   * tables, and passing `estimations` adds scheduled `[[estimations]]` tables,
   * to the same generated config. The local bare remote and deterministic
   * agent stay in place either way.
   */
  async prepare(): Promise<void> {
    const agent = join(this.root, "agent.ts");
    cpSync(join(packageRoot, "helpers/fake-agent.ts"), agent);
    chmodSync(agent, 0o700);
    this.env.AGENT_CLI_PATH = agent;
    this.env.E2E_AGENT_INVOCATIONS = join(this.root, "agent-invocations.jsonl");
    this.env.E2E_AGENT_TIMELINE = join(this.root, "agent-timeline.jsonl");

    mkdirSync(this.workspaceDir, { recursive: true });
    const dashboard = dashboardTomlLines(this.options.dashboard);
    const lines = [
      "[workspace]",
      ...dashboard.workspace,
      "",
      ...dashboard.table,
      "[workspace.execution]",
      'isolation = "best_effort_host"',
      `max_concurrency = ${this.options.maxConcurrency ?? 1}`,
      `max_concurrency_per_repo = ${this.options.maxConcurrencyPerRepo ?? 1}`,
      "",
      "[defaults]",
      `tracker = ${JSON.stringify(this.options.tracker ?? "markdown")}`,
      `worker_task_args = ${JSON.stringify(
        this.options.workerTaskArgs ?? "--create-pr --skip-clarity-check --skip-comments",
      )}`,
      "",
      ...(this.options.workspaceTomlExtra ? [this.options.workspaceTomlExtra, ""] : []),
      ...this.repoNames.flatMap((name) => [
        "[[repos]]",
        `name = "${name}"`,
        `remote = "${this.remoteFor(name)}"`,
        `default_branch = "${this.baseBranch}"`,
        ...(this.options.repoTomlExtra?.[name] ? [this.options.repoTomlExtra[name]] : []),
        "",
      ]),
    ];
    for (const automation of this.options.automations ?? []) {
      lines.push(...automationTable(automation), "");
    }
    for (const estimation of this.options.estimations ?? []) {
      lines.push(...estimationTable(estimation), "");
    }
    writeFileSync(join(this.workspaceDir, "workspace.toml"), lines.join("\n"));

    for (const name of this.repoNames) {
      await this.seedFixtureRemote(name);
    }
  }

  /** Seed one bare remote and its checkout from the canonical fixture. */
  private async seedFixtureRemote(repo: string): Promise<void> {
    const remote = this.remoteFor(repo);
    const seed = this.seedDir(repo);
    cpSync(fixture, seed, { recursive: true });
    await checkedCommand(
      ["git", "init", "--bare", "--initial-branch", this.baseBranch, remote],
      this.root,
      this.env,
    );
    const git = (...args: string[]) => checkedCommand(["git", ...args], seed, this.env);
    await git("init", "--initial-branch", this.baseBranch);
    await git("remote", "add", "origin", remote);
    await git("add", ".");
    await git("commit", "-m", "Seed worker fixture");
    await git("push", "--set-upstream", "origin", this.baseBranch);
  }

  /**
   * Append one `[[automations]]` table to the live workspace config.
   *
   * The running daemon's `fs.watch` reloader reconciles it without a restart,
   * which is how the test covers live config reload.
   */
  appendAutomation(automation: WorkerAutomation): void {
    const path = join(this.workspaceDir, "workspace.toml");
    const current = readFileSync(path, "utf8").trimEnd();
    writeFileSync(path, `${current}\n\n${automationTable(automation).join("\n")}\n`);
  }

  /** Bare remote path for a seeded repo. */
  remoteFor(repo: string): string {
    return repo === this.repoNames[0]
      ? join(this.root, "remote.git")
      : join(this.root, `${repo}.git`);
  }

  /** Seed checkout path for a repo. */
  private seedDir(repo: string): string {
    return repo === this.repoNames[0] ? join(this.root, "seed") : join(this.root, `seed-${repo}`);
  }

  /** Start the real worker daemon in its own process group. */
  start(): void {
    if (this.child) throw new Error("Worker fixture is already started");
    const bunArgs = this.options.daemonBunArgs ?? [];
    const child = Bun.spawn(
      [
        process.execPath,
        ...bunArgs,
        this.options.daemonEntry ?? cliPath,
        "worker",
        ...(this.options.daemonArgs ?? []),
      ],
      {
        cwd: this.workspaceDir,
        env: this.env,
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      },
    );
    this.child = child;
    this.exitCode = undefined;
    this.output = "";
    this.knownDescendants.clear();
    void this.pump(child.stdout);
    void this.pump(child.stderr);
    this.trackDescendants();
    this.exitPromise = child.exited.then((code) => {
      this.exitCode = code;
      this.rejectWaiters(
        new Error(`Worker exited with code ${code} before the expected log line\n${this.tail()}`),
      );
      return code;
    });
  }

  /**
   * Wait until the injected-task drain is armed.
   *
   * Readiness is a real daemon log line emitted after every acquirer has
   * started, not a fixed delay.
   */
  async waitForReady(timeoutMs = 20_000): Promise<void> {
    await this.waitForOutput(/Draining injected tasks every 1s/, timeoutMs, "worker readiness");
  }

  /**
   * Run the built CLI with arbitrary arguments in the fixture environment.
   *
   * The default cwd is the fixture workspace; `stdin` is piped so
   * `--body-file -` can be exercised without a shell.
   */
  async runCli(
    args: string[],
    options: { stdin?: string; cwd?: string; env?: Record<string, string> } = {},
  ): Promise<WorkerAddResult> {
    const child = Bun.spawn([process.execPath, cliPath, ...args], {
      cwd: options.cwd ?? this.workspaceDir,
      env: { ...this.env, ...options.env },
      stdin: options.stdin === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (options.stdin !== undefined) {
      const stdin = child.stdin;
      if (!stdin) throw new Error("worker CLI stdin pipe was not created");
      stdin.write(options.stdin);
      await stdin.end();
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, stdout, stderr };
  }

  /**
   * Start the built CLI in the background (e.g. `worker add --wait`).
   *
   * `result` resolves when the process exits; `kill` force-stops it and is
   * safe to call after exit, so tests call it in `finally`.
   */
  spawnCli(args: string[]): { result: Promise<WorkerAddResult>; kill: () => void } {
    const child = Bun.spawn([process.execPath, cliPath, ...args], {
      cwd: this.workspaceDir,
      env: this.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const result = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]).then(([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr }));
    return {
      result,
      kill: () => {
        if (child.exitCode === null) child.kill("SIGKILL");
      },
    };
  }

  /** Run the built CLI's `worker add` with arbitrary options. */
  runAdd(
    args: string[],
    options: { stdin?: string; cwd?: string; env?: Record<string, string> } = {},
  ): Promise<WorkerAddResult> {
    return this.runCli(["worker", "add", ...args], options);
  }

  /** Run the built CLI's `worker run-now` with arbitrary options. */
  runRunNow(
    args: string[],
    options: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<WorkerAddResult> {
    return this.runCli(["worker", "run-now", ...args], options);
  }

  /** Enqueue one task through the built CLI and return its durable row. */
  async addTask(input: {
    title: string;
    body: string;
    /** Seed repo to target; defaults to the primary repo. */
    repo?: string;
  }): Promise<WorkerInjectedTask> {
    const repo = input.repo ?? this.repoName;
    const result = await this.runAdd([
      "--repo",
      repo,
      "--title",
      input.title,
      "--body",
      input.body,
      "--json",
    ]);
    if (result.exitCode !== 0) {
      throw new Error(`worker add exited ${result.exitCode}:\n${result.stderr}`);
    }
    const parsed = JSON.parse(result.stdout.trim()) as { id?: unknown };
    if (typeof parsed.id !== "number") {
      throw new Error(`worker add did not return a task id: ${result.stdout}`);
    }
    const task = this.injectedTask(parsed.id);
    if (!task) throw new Error(`Enqueued task #${parsed.id} was not readable from ${this.dbPath}`);
    return task;
  }

  /** Every injected-task row, oldest first, from a workspace queue DB. */
  injectedRows(dbPath: string = this.dbPath): WorkerInjectedTask[] {
    return this.query<WorkerInjectedTask>(
      `SELECT ${INJECTED_COLUMNS} FROM injected_tasks ORDER BY id`,
      [],
      dbPath,
    );
  }

  /** Stored per-task harness/model/effort (dashboard "New task" options), by task key. */
  injectedAgentSelection(
    taskKey: string,
    dbPath: string = this.dbPath,
  ):
    | { agent_harness: string | null; agent_model: string | null; agent_effort: string | null }
    | undefined {
    return this.query<{
      agent_harness: string | null;
      agent_model: string | null;
      agent_effort: string | null;
    }>(
      "SELECT agent_harness, agent_model, agent_effort FROM injected_tasks WHERE task_key = ?",
      [taskKey],
      dbPath,
    )[0];
  }

  /** Find one injected-task row by task key and/or idempotency key. */
  findInjectedTask(
    input: { taskKey?: string; idempotencyKey?: string },
    dbPath: string = this.dbPath,
  ): WorkerInjectedTask | undefined {
    const conditions: string[] = [];
    const params: string[] = [];
    if (input.taskKey !== undefined) {
      conditions.push("task_key = ?");
      params.push(input.taskKey);
    }
    if (input.idempotencyKey !== undefined) {
      conditions.push("idempotency_key = ?");
      params.push(input.idempotencyKey);
    }
    if (conditions.length === 0) {
      throw new Error("findInjectedTask needs a taskKey or idempotencyKey");
    }
    return this.query<WorkerInjectedTask>(
      `SELECT ${INJECTED_COLUMNS} FROM injected_tasks WHERE ${conditions.join(" AND ")} ORDER BY id LIMIT 1`,
      params,
      dbPath,
    )[0];
  }

  /**
   * Wait for an injected row to settle and return it with its run records.
   *
   * The run row is written before the queue row is finished, so a settled row
   * is enough to assert on the run without a second wait.
   */
  async waitForSettled(
    taskId: number,
    timeoutMs = 45_000,
  ): Promise<{ task: WorkerInjectedTask; runs: WorkerRunRecord[] }> {
    return await this.waitFor(
      `injected task #${taskId} to settle`,
      () => {
        const task = this.injectedTask(taskId);
        if (!task || (task.status !== "done" && task.status !== "failed")) return undefined;
        return { task, runs: this.runRecords(task.task_key) };
      },
      timeoutMs,
    );
  }

  /** Read one injected-task row, or undefined before the table exists. */
  injectedTask(id: number): WorkerInjectedTask | undefined {
    return this.query<WorkerInjectedTask>(
      `SELECT ${INJECTED_COLUMNS} FROM injected_tasks WHERE id = ?`,
      [id],
    )[0];
  }

  /**
   * Deferral bookkeeping of one injected row: the consecutive-deferral count
   * (the attempt budget a deferral consumes) and the earliest claim time.
   */
  injectedDeferral(id: number): { defer_count: number; not_before: number | null } | undefined {
    return this.query<{ defer_count: number; not_before: number | null }>(
      "SELECT defer_count, not_before FROM injected_tasks WHERE id = ?",
      [id],
    )[0];
  }

  /** Read run records, optionally scoped to one task key. */
  runRecords(taskKey?: string): WorkerRunRecord[] {
    const columns =
      "id, origin, tracker, automation_id, task_key, team, harness, status, branch, repo, pr_url, outcome_reason, outcome_class, attempt, started_at, finished_at";
    return taskKey === undefined
      ? this.query<WorkerRunRecord>(`SELECT ${columns} FROM runs ORDER BY id`)
      : this.query<WorkerRunRecord>(`SELECT ${columns} FROM runs WHERE task_key = ? ORDER BY id`, [
          taskKey,
        ]);
  }

  /** Persisted polling cursor for one tracker source (`cursors` table), if any. */
  pollCursor(source: string): string | undefined {
    return (
      this.query<{ cursor_value: string | null }>(
        "SELECT cursor_value FROM cursors WHERE source = ?",
        [source],
      )[0]?.cursor_value ?? undefined
    );
  }

  /** Local actioned marker for one ticket (`actioned_tasks` table), if any. */
  actionedTask(source: string, taskKey: string): WorkerActionedTask | undefined {
    return this.query<WorkerActionedTask>(
      `SELECT verified, pending, updated_stamp, transitioned, transition_status
         FROM actioned_tasks WHERE source = ? AND task_key = ?`,
      [source, taskKey],
    )[0];
  }

  /** Run records attributed to one scheduled automation, oldest first. */
  automationRuns(automationId: string): WorkerRunRecord[] {
    return this.query<WorkerRunRecord>(
      `SELECT id, origin, automation_id, task_key, status, branch, repo, pr_url, outcome_reason,
              attempt, started_at, finished_at
         FROM runs WHERE automation_id = ? ORDER BY id`,
      [automationId],
    );
  }

  /** Wait for the first terminal run of one scheduled automation. */
  async waitForAutomationRun(automationId: string, timeoutMs = 90_000): Promise<WorkerRunRecord> {
    return await this.waitFor(
      `automation "${automationId}" run to settle`,
      () => this.automationRuns(automationId).find((run) => run.status !== "in_progress"),
      timeoutMs,
    );
  }

  /** Durable schedule cursors, including automations that have not run yet. */
  automationSchedules(): WorkerAutomationSchedule[] {
    return this.query<WorkerAutomationSchedule>(
      `SELECT automation_id, schedule_spec, next_due_at, last_scheduled_at, lease_owner,
              catch_up_pending
         FROM automation_schedules ORDER BY automation_id`,
    );
  }

  /**
   * Insert finished run records, as earlier work would have left them, while
   * the worker is stopped. The queue database and its `runs` table must exist,
   * so start the worker once first.
   */
  insertFinishedRuns(runs: Array<{ startedAt: number; finishedAt: number }>): void {
    if (this.running) throw new Error("Cannot insert run records while the worker is running");
    if (!existsSync(this.dbPath)) {
      throw new Error(`Queue database does not exist at ${this.dbPath}`);
    }
    const db = new Database(this.dbPath);
    try {
      db.run("PRAGMA busy_timeout = 5000");
      for (const run of runs) {
        db.run(
          `INSERT INTO runs (origin, repo, status, started_at, finished_at)
           VALUES ('task', ?, 'succeeded', ?, ?)`,
          [this.repoName, run.startedAt, run.finishedAt],
        );
      }
    } finally {
      db.close();
    }
  }

  /**
   * Move one durable schedule cursor to `nextDueAt`.
   *
   * The running daemon's timer does not observe this write, so stop the worker
   * first. The next {@link start} keeps the row when the schedule spec is
   * unchanged and the startup tick claims it when the cursor is already due.
   * Missed windows still coalesce to one run; this only chooses when that
   * single occurrence is due.
   *
   * `whileRunning` allows the write against a live daemon. Its armed timer
   * still points at the old cursor, so the caller must make the daemon re-read
   * it: a live workspace.toml reload re-arms the timer from the durable rows
   * (an unchanged schedule spec keeps the moved cursor).
   *
   * @param scheduleId - Durable `automation_schedules.automation_id`
   * @param nextDueAt - Epoch milliseconds stored in `next_due_at`
   * @param options - `whileRunning` skips the stopped-worker guard
   */
  setScheduleNextDue(
    scheduleId: string,
    nextDueAt: number,
    options: { whileRunning?: boolean } = {},
  ): void {
    if (this.running && !options.whileRunning) {
      throw new Error(
        `Cannot move schedule "${scheduleId}" while the worker is running; stop it first`,
      );
    }
    if (!existsSync(this.dbPath)) {
      throw new Error(`Queue database does not exist at ${this.dbPath}`);
    }
    const db = new Database(this.dbPath);
    try {
      db.run("PRAGMA busy_timeout = 5000");
      const result = db.run(
        "UPDATE automation_schedules SET next_due_at = ? WHERE automation_id = ?",
        [nextDueAt, scheduleId],
      );
      if (result.changes !== 1) {
        const present = db
          .query("SELECT automation_id FROM automation_schedules ORDER BY automation_id")
          .all() as Array<{ automation_id: string }>;
        const ids = present.map((row) => row.automation_id).join(", ") || "(none)";
        throw new Error(
          `Schedule "${scheduleId}" was not updated (${result.changes} rows). Present schedules: ${ids}`,
        );
      }
    } finally {
      db.close();
    }
  }

  /** Occurrence task-file names materialized for one automation, oldest first. */
  automationOccurrences(automationId: string): string[] {
    const dir = join(this.workspaceDir, "automations", automationId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .sort();
  }

  /** Contents of a file on a branch in one repo's local bare remote. */
  branchFile(branch: string, path: string, repo: string = this.repoName): Promise<string> {
    return checkedCommand(
      ["git", "--git-dir", this.remoteFor(repo), "show", `refs/heads/${branch}:${path}`],
      this.root,
      this.env,
    );
  }

  /**
   * Commits a local task branch has ahead of the configured base branch.
   *
   * Reads the worker's bare clone, which shares refs with its task worktrees,
   * so a feature branch that has not been pushed yet is still visible.
   */
  async branchCommitCount(branch: string): Promise<number> {
    const output = await checkedCommand(
      [
        "git",
        "--git-dir",
        join(this.workspaceDir, "repos", `${this.repoName}.git`),
        "rev-list",
        "--count",
        `origin/${this.baseBranch}..refs/heads/${branch}`,
      ],
      this.root,
      this.env,
    );
    return Number(output);
  }

  /** Branch names currently pushed to the local bare repository. */
  async remoteBranches(): Promise<string[]> {
    const output = await checkedCommand(
      ["git", "--git-dir", this.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads"],
      this.root,
      this.env,
    );
    return output
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }

  /**
   * Persisted per-harness usage-limit windows (harness → epoch ms) from the
   * queue's `webhook_meta` table, read through the same read-only pattern as
   * the other queue queries.
   *
   * @param dbPath - Workspace queue database; defaults to this fixture's.
   */
  rateLimits(dbPath: string = this.dbPath): Record<string, number> {
    const rows = this.query<{ key: string; value: string }>(
      `SELECT key, value FROM webhook_meta WHERE key LIKE '${RATE_LIMIT_KEY_PREFIX}%'`,
      [],
      dbPath,
    );
    const limits: Record<string, number> = {};
    for (const row of rows) {
      const untilMs = Number(row.value);
      if (Number.isFinite(untilMs)) {
        limits[row.key.slice(RATE_LIMIT_KEY_PREFIX.length)] = untilMs;
      }
    }
    return limits;
  }

  /**
   * Persisted active harness from `webhook_meta`, or undefined before failover
   * has written one.
   *
   * @param dbPath - Workspace queue database; defaults to this fixture's.
   */
  activeHarness(dbPath: string = this.dbPath): string | undefined {
    return this.query<{ value: string }>(
      "SELECT value FROM webhook_meta WHERE key = ?",
      [ACTIVE_HARNESS_KEY],
      dbPath,
    )[0]?.value;
  }

  /** Non-base task worktrees left under one repo's workspace directory. */
  taskWorktrees(repo: string = this.repoName): string[] {
    const dir = join(this.workspaceDir, "worktrees", repo);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((entry) => entry !== "base");
  }

  /** Non-base task worktrees left under any seeded repo, `repo/worktree` prefixed. */
  allTaskWorktrees(): string[] {
    return this.repoNames.flatMap((repo) =>
      this.taskWorktrees(repo).map((entry) => `${repo}/${entry}`),
    );
  }

  /** Poll a synchronous probe until it returns a value; never only sleep. */
  async waitFor<T>(
    label: string,
    probe: () => T | undefined,
    timeoutMs = 30_000,
    intervalMs = 100,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // A daemon that already exited can never settle the wait; fail fast with
      // its logs instead of blocking until the deadline.
      this.assertRunning(label);
      const value = probe();
      if (value !== undefined) return value;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}\n${this.tail()}`);
      }
      await Bun.sleep(intervalMs);
    }
  }

  /** Wait for a log pattern with a bounded timeout and fail fast on exit. */
  async waitForOutput(pattern: RegExp, timeoutMs = 20_000, label = "log line"): Promise<void> {
    if (pattern.test(this.output)) return;
    this.assertRunning(label);
    await new Promise<void>((resolve, reject) => {
      const waiter: OutputWaiter = {
        pattern,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}\n${this.tail()}`));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  /** SIGTERM the daemon, wait for a graceful exit, then force-kill its group. */
  async stop(timeoutMs = STOP_GRACE_MS): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopTrackingDescendants();
    // A task subprocess is spawned detached (its own group), so collect the
    // descendant tree before the worker exits and reparents any survivor. The
    // tracking loop also holds children observed before an unexpected exit.
    const descendants = this.descendantPids();
    for (const pid of descendants) this.knownDescendants.add(pid);
    const collected = [...this.knownDescendants];
    this.knownDescendants.clear();
    let failure: unknown;
    try {
      if (this.exitCode === undefined) {
        this.signal("SIGTERM");
        if (!(await this.waitForExit(timeoutMs))) {
          this.signal("SIGKILL");
          if (!(await this.waitForExit(STOP_KILL_WAIT_MS))) {
            throw new Error(`Worker process did not exit after SIGKILL\n${this.tail()}`);
          }
        }
      }
      await this.exitPromise?.catch(() => undefined);
    } catch (error) {
      failure = error;
    }
    const survivors = await this.stopDescendants(collected);
    this.child = null;
    if (survivors.length > 0) {
      throw new Error(`Could not stop worker child process(es): ${survivors.join(", ")}`);
    }
    if (failure) throw failure;
  }

  /**
   * Simulate a hard crash (`kill -9`/power loss) of the daemon.
   *
   * SIGKILLs the daemon's process group so no shutdown hook runs: a claimed
   * injected row stays `running` and its run stays `in_progress` for the next
   * daemon's startup recovery. The task child is spawned detached and therefore
   * leads its own process group, so it survives; callers must kill it (and the
   * agent it leads) with {@link killProcessTree} using the row's `child_pid`.
   *
   * The fixture's child handle is released, so {@link start} can relaunch the
   * daemon without an intervening {@link stop}.
   *
   * @returns The daemon pid that was killed
   */
  async crash(timeoutMs = 10_000): Promise<number> {
    const pid = this.daemonPid() ?? this.child?.pid;
    if (pid === undefined) {
      throw new Error("Worker fixture has no running daemon to crash");
    }
    killProcessGroup(pid, "SIGKILL");
    if (!(await this.waitForExit(timeoutMs))) {
      throw new Error(`Worker process ${pid} did not exit after SIGKILL\n${this.tail()}`);
    }
    await this.exitPromise?.catch(() => undefined);
    this.child = null;
    return pid;
  }

  /**
   * Stop the process currently holding the workspace lock.
   *
   * A foreground worker that restarts itself spawns a detached successor,
   * which is not this fixture's tracked child. Teardown must stop whichever
   * pid owns `.worker.lock` now, or that successor keeps running against the
   * deleted fixture workspace.
   */
  async stopLockHolder(timeoutMs = 25_000): Promise<void> {
    const pid = this.daemonPid();
    if (pid === undefined) return;
    if (this.child?.pid === pid) {
      await this.stop(timeoutMs);
      return;
    }
    this.signalPid(pid, "SIGTERM");
    await this.waitForPidsToExit([pid], timeoutMs);
    if (isAlive(pid)) {
      this.signalPid(pid, "SIGKILL");
      await this.waitForPidsToExit([pid], 5_000);
    }
    if (isAlive(pid)) {
      throw new Error(`Worker lock holder ${pid} did not exit after SIGKILL\n${this.tail()}`);
    }
  }

  /** Stop the daemon and remove every temporary path. */
  async dispose(): Promise<void> {
    try {
      await this.stop();
    } finally {
      rmSync(this.root, { recursive: true, force: true });
    }
  }

  /**
   * Throw when the daemon has already exited.
   *
   * Both sources are consulted: {@link exitCode} is recorded asynchronously by
   * the `exited` handler, while the subprocess's own `exitCode` flips as soon
   * as the process is reaped.
   */
  protected assertRunning(label: string): void {
    const exitCode = this.exitCode ?? this.child?.exitCode ?? undefined;
    if (exitCode === undefined) return;
    throw new Error(
      `Worker exited with code ${exitCode} while waiting for ${label}\n${this.tail()}`,
    );
  }

  /** Run a read-only queue query, tolerating a database that is still absent. */
  protected query<T>(sql: string, params: Array<string | number> = [], dbPath = this.dbPath): T[] {
    if (!existsSync(dbPath)) return [];
    let db: Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true });
      db.run("PRAGMA busy_timeout = 5000");
      return db.query(sql).all(...params) as T[];
    } catch {
      // The worker may be between schema creation and its first write.
      return [];
    } finally {
      db?.close();
    }
  }

  private async pump(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.append(decoder.decode(value, { stream: true }));
      }
      this.append(decoder.decode());
    } catch (error) {
      this.append(`\n[e2e] worker log stream failed: ${(error as Error).message}\n`);
    } finally {
      reader.releaseLock();
    }
  }

  private append(chunk: string): void {
    if (!chunk) return;
    this.output += chunk;
    for (const waiter of this.waiters) {
      if (!waiter.pattern.test(this.output)) continue;
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  private rejectWaiters(error: Error): void {
    for (const waiter of this.waiters) {
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    const exited = this.child?.exited;
    if (!exited) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(false), timeoutMs);
    });
    try {
      return await Promise.race([exited.then(() => true), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private signal(signal: NodeJS.Signals): void {
    const pid = this.child?.pid;
    if (!pid) return;
    try {
      // Bun spawned the daemon detached, so the pid is also its process group.
      process.kill(-pid, signal);
    } catch {
      try {
        this.child?.kill(signal);
      } catch {
        // Already gone.
      }
    }
  }

  /**
   * Record daemon descendants while it is alive.
   *
   * The kernel reparents children when the daemon exits, so a snapshot taken
   * only in {@link stop} misses detached task children that survive an
   * unexpected exit. Polling keeps their pids for teardown.
   */
  private trackDescendants(): void {
    this.stopTrackingDescendants();
    const timer = setInterval(() => {
      for (const pid of this.knownDescendants) {
        if (!isAlive(pid)) this.knownDescendants.delete(pid);
      }
      for (const pid of this.descendantPids()) this.knownDescendants.add(pid);
    }, 500);
    timer.unref();
    this.descendantTimer = timer;
  }

  private stopTrackingDescendants(): void {
    if (!this.descendantTimer) return;
    clearInterval(this.descendantTimer);
    this.descendantTimer = undefined;
  }

  /** Direct and transitive child pids of the daemon, deepest last. */
  private descendantPids(): number[] {
    const rootPid = this.child?.pid;
    if (!rootPid) return [];
    let table: string;
    try {
      const result = Bun.spawnSync(["ps", "-eo", "pid=,ppid="], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (result.exitCode !== 0) return [];
      table = result.stdout.toString();
    } catch {
      return [];
    }
    const childrenByParent = new Map<number, number[]>();
    for (const line of table.split("\n")) {
      const [pidText, parentText] = line.trim().split(/\s+/);
      const pid = Number(pidText);
      const parent = Number(parentText);
      if (!Number.isInteger(pid) || !Number.isInteger(parent)) continue;
      const siblings = childrenByParent.get(parent) ?? [];
      siblings.push(pid);
      childrenByParent.set(parent, siblings);
    }
    const descendants: number[] = [];
    const stack = [...(childrenByParent.get(rootPid) ?? [])];
    while (stack.length > 0) {
      const pid = stack.pop()!;
      descendants.push(pid);
      stack.push(...(childrenByParent.get(pid) ?? []));
    }
    return descendants;
  }

  /** Terminate collected descendant groups, returning any pid still alive. */
  private async stopDescendants(pids: number[]): Promise<number[]> {
    const survivors = pids.filter(isAlive);
    if (survivors.length === 0) return [];
    for (const pid of survivors) {
      this.signalPid(pid, "SIGTERM");
    }
    await this.waitForPidsToExit(survivors, DESCENDANT_TERM_WAIT_MS);
    for (const pid of survivors.filter(isAlive)) {
      this.signalPid(pid, "SIGKILL");
    }
    await this.waitForPidsToExit(survivors, DESCENDANT_KILL_WAIT_MS);
    return survivors.filter(isAlive);
  }

  private signalPid(pid: number, signal: NodeJS.Signals): void {
    try {
      // A detached task child is its own group leader.
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    }
  }

  private async waitForPidsToExit(pids: number[], timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && pids.some(isAlive)) {
      await Bun.sleep(50);
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Signal a pid's process group, falling back to the pid alone.
 *
 * Never throws: the target may have exited between the caller's check and the
 * signal (a normal race when cleaning up after a killed daemon).
 *
 * @param pid - Process (and process-group) id to signal
 * @param signal - Signal to send, defaults to an unblockable `SIGKILL`
 */
export function killProcessGroup(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Whether a pid names a live, runnable process.
 *
 * A zombie awaiting its parent's `wait()` still answers `kill(pid, 0)` but can
 * never do work again, so it counts as gone. `ps` is read the same way the
 * product probes interrupted task children.
 *
 * @param pid - Process id to probe
 */
export function isProcessRunning(pid: number): boolean {
  try {
    const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    }).trim();
    return stat.length > 0 && !stat.startsWith("Z");
  } catch {
    return false;
  }
}

/** Every live descendant of `root`, read once from the process table. */
function processDescendants(root: number): number[] {
  let output: string;
  try {
    output = execFileSync("ps", ["-eo", "pid=,ppid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
  } catch {
    return [];
  }
  const childrenByParent = new Map<number, number[]>();
  for (const line of output.split("\n")) {
    const [pidText, ppidText] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    const children = childrenByParent.get(ppid) ?? [];
    children.push(pid);
    childrenByParent.set(ppid, children);
  }
  const descendants: number[] = [];
  const queue = [...(childrenByParent.get(root) ?? [])];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    descendants.push(pid);
    queue.push(...(childrenByParent.get(pid) ?? []));
  }
  return descendants;
}

/**
 * Kill a task child, its process group and every descendant, returning the
 * pids that were signalled.
 *
 * The worker spawns each task child detached (its own process group), but the
 * agent harness spawns the agent detached as well. Signalling only the task
 * child's group would therefore leave the deterministic agent sleeping for the
 * fixture's delay; snapshotting descendants first kills the whole attempt.
 *
 * @param pid - Recorded `child_pid` of a task row
 * @param signal - Signal to send, defaults to an unblockable `SIGKILL`
 */
export function killProcessTree(pid: number, signal: NodeJS.Signals = "SIGKILL"): number[] {
  const pids = [pid, ...processDescendants(pid)];
  for (const target of pids) killProcessGroup(target, signal);
  return pids;
}

/**
 * Poll until every pid is gone.
 *
 * @param pids - Pids to watch
 * @param timeoutMs - Bounded wait; never sleeps a fixed time before the first probe
 * @returns The pids still running at the deadline (empty on success)
 */
export async function waitForProcessesGone(
  pids: readonly number[],
  timeoutMs = 10_000,
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = pids.filter((pid) => isProcessRunning(pid));
  while (alive.length > 0 && Date.now() < deadline) {
    await Bun.sleep(100);
    alive = alive.filter((pid) => isProcessRunning(pid));
  }
  return alive;
}

export { cliPath };
