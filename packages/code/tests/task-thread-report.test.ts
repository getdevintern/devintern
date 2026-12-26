import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDevinternMcpServer } from "../src/lib/mcp/server";
import type { McpContext } from "../src/lib/mcp/tool-result";
import { TaskThreadReporter } from "../src/lib/notifications/task-thread-delivery";
import { buildTaskThreadReportMessage } from "../src/lib/notifications/task-thread-message";
import {
  captureTaskThreadTarget,
  stripTaskThreadEnv,
  T3_THREAD_ENV,
} from "../src/lib/notifications/task-thread-target";
import type { TaskThreadTarget } from "../src/lib/notifications/task-thread-target";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import { TaskThreadReportStore } from "../src/lib/state/task-thread-reports";
import { applyWorkspaceEnv } from "../src/lib/workspace/worker-startup";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { readDelegatedTaskResult, taskResultOptions } from "../src/lib/workspace/task-result";
import { runWorkerAdd } from "../src/lib/workspace/add-command";
import { workspaceDbPath } from "../src/lib/workspace/paths";
import { renderLaunchdPlist, renderSystemdUnit } from "../src/lib/worker/service";

const WORKSPACE_TOML = `[workspace]
dashboard = true
dashboard_port = 4999

[defaults]
tracker = "markdown"
worker_task_args = "--no-git"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

const REPORT = `Done.

<!-- devintern:summary:start -->
## Why
Users could not log in.
## What changed
Fixed the callback URL in \`auth/sso.ts\`.
## Scope
Only login.
## Tradeoffs
None.
## Blast Radius
Login.
## Verification
- bun run test passes
- knip could not run in the sandbox
<!-- devintern:summary:end -->`;

const FAKE_T3 = `#!/bin/sh
DIR=$(dirname "$0")
printf '%s\\n' "$*" >> "$DIR/calls.log"
{ env | grep '^T3CODE_' || true; } | sort >> "$DIR/env.log"
if [ "$1" = "thread" ] && [ "$2" = "show" ]; then
  mode=$(cat "$DIR/show-mode" 2>/dev/null || echo ok)
  case "$mode" in
    pending) printf '{"thread":{"id":"%s","pendingRequestCount":1,"archived":false}}\\n' "$3"; exit 0 ;;
    archived) printf '{"thread":{"id":"%s","pendingRequestCount":0,"archived":true}}\\n' "$3"; exit 0 ;;
    not-running) echo "cannot connect to server" >&2; exit 1 ;;
    missing) printf '{"thread":null}\\n'; exit 0 ;;
    invalid) printf 'not json\\n'; exit 0 ;;
    slow) exec sleep 5 ;;
    *) printf '{"thread":{"id":"%s","pendingRequestCount":0,"archived":false}}\\n' "$3"; exit 0 ;;
  esac
fi
if [ "$1" = "thread" ] && [ "$2" = "send" ]; then
  mode=$(cat "$DIR/send-mode" 2>/dev/null || echo ok)
  if [ "$mode" = "fail" ]; then echo "send failed" >&2; exit 1; fi
  if [ "$mode" = "slow" ]; then exec sleep 5; fi
  if [ "$mode" = "write-then-slow" ]; then
    cat > "$DIR/last-message.txt"
    printf '\\n=== SEND:%s ===\\n' "$3" >> "$DIR/messages.log"
    cat "$DIR/last-message.txt" >> "$DIR/messages.log"
    printf '\\n' >> "$DIR/messages.log"
    exec sleep 5
  fi
  cat > "$DIR/last-message.txt"
  printf '\\n=== SEND:%s ===\\n' "$3" >> "$DIR/messages.log"
  cat "$DIR/last-message.txt" >> "$DIR/messages.log"
  printf '\\n' >> "$DIR/messages.log"
  printf '%s\\n' "$3" > "$DIR/last-thread.txt"
  exit 0
fi
echo "unexpected args: $*" >&2
exit 2
`;

interface TestEnv {
  root: string;
  workspaceDir: string;
  configPath: string;
  fakeDir: string;
  fakePath: string;
  homeDir: string;
  dbPath: string;
}

const envDirs: string[] = [];
const reporters: TaskThreadReporter[] = [];
const savedSkipLicense = process.env.DEVINTERN_SKIP_LICENSE_CHECK;

function setup(): TestEnv {
  const root = mkdtempSync(join(tmpdir(), "task-thread-report-"));
  envDirs.push(root);
  const workspaceDir = join(root, "ws");
  const fakeDir = join(root, "t3");
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(fakeDir, { recursive: true });
  const configPath = join(workspaceDir, "workspace.toml");
  writeFileSync(configPath, WORKSPACE_TOML);
  const fakePath = join(fakeDir, "t3");
  writeFileSync(fakePath, FAKE_T3);
  chmodSync(fakePath, 0o755);
  const homeDir = join(root, "t3-home");
  return {
    root,
    workspaceDir,
    configPath,
    fakeDir,
    fakePath,
    homeDir,
    dbPath: workspaceDbPath(workspaceDir),
  };
}

function setMode(fakeDir: string, name: "show-mode" | "send-mode", value: string): void {
  writeFileSync(join(fakeDir, name), value);
}

function t3Env(env: TestEnv, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    [T3_THREAD_ENV.threadId]: "thread-test-1",
    [T3_THREAD_ENV.cliPath]: env.fakePath,
    [T3_THREAD_ENV.home]: env.homeDir,
    ...overrides,
  };
}

interface AddCapture {
  code: number;
  out: string[];
  err: string[];
  json: Record<string, unknown>;
}

async function addTask(
  env: TestEnv,
  title: string,
  extraArgs: string[] = [],
  processEnv: NodeJS.ProcessEnv = t3Env(env),
): Promise<AddCapture> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runWorkerAdd(
    ["--workspace", env.configPath, "--repo", "backend", "--title", title, "--json", ...extraArgs],
    {
      env: processEnv,
      readStdin: () => "",
      log: (message) => out.push(message),
      error: (message) => err.push(message),
    },
  );
  return {
    code,
    out,
    err,
    json: JSON.parse(out.at(-1) ?? "{}") as Record<string, unknown>,
  };
}

function settleTask(
  env: TestEnv,
  taskKey: string,
  options: {
    status?: "done" | "failed";
    message?: string;
    prUrl?: string;
    report?: string;
  } = {},
): { runId: number; taskId: number } {
  const store = new InjectedTaskStore(env.dbPath);
  const runs = new RunStore(env.dbPath);
  try {
    const claimed = store.claimNext()!;
    expect(claimed.taskKey).toBe(taskKey);
    const runId = runs.createRun({
      origin: "local",
      tracker: "local",
      taskKey,
      repo: claimed.repo,
      branch: `feature/${taskKey}`,
      harness: "codex",
    });
    if (options.prUrl) runs.setRunPr(runId, { url: options.prUrl, prNumber: 12 });
    if (options.report) {
      runs.addStage(
        runId,
        "implementation",
        "succeeded",
        "ok",
        JSON.stringify({ report: options.report, model: "gpt-5" }),
      );
    }
    runs.finishRun(runId, options.status === "failed" ? "failed" : "succeeded");
    if (options.status === "failed") {
      store.finish(claimed.id, "failed", options.message ?? "pipeline failed");
    } else {
      store.finish(claimed.id, "done");
    }
    return { runId, taskId: claimed.id };
  } finally {
    runs.close();
    store.close();
  }
}

function makeReporter(
  env: TestEnv,
  overrides: Partial<ConstructorParameters<typeof TaskThreadReporter>[0]> = {},
): { reporter: TaskThreadReporter; warnings: string[]; infos: string[] } {
  const warnings: string[] = [];
  const infos: string[] = [];
  const reporter = new TaskThreadReporter({
    workspaceDir: env.workspaceDir,
    dbPath: env.dbPath,
    maxAttempts: 3,
    retryBackoffMs: () => 0,
    log: {
      info: (message) => infos.push(message),
      warn: (message) => warnings.push(message),
    },
    ...overrides,
  });
  reporters.push(reporter);
  return { reporter, warnings, infos };
}

function calls(env: TestEnv): string[] {
  const path = join(env.fakeDir, "calls.log");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

function lastMessage(env: TestEnv): string {
  return readFileSync(join(env.fakeDir, "last-message.txt"), "utf8");
}

function sentCount(env: TestEnv): number {
  const path = join(env.fakeDir, "messages.log");
  if (!existsSync(path)) return 0;
  return (readFileSync(path, "utf8").match(/^=== SEND:/gm) ?? []).length;
}

function readRow(env: TestEnv, taskKey: string) {
  const store = new InjectedTaskStore(env.dbPath);
  try {
    return store.getByTaskKey(taskKey);
  } finally {
    store.close();
  }
}

function readReport(env: TestEnv, taskKey: string) {
  const task = readRow(env, taskKey)!;
  const db = new Database(env.dbPath, { readonly: true });
  try {
    return new TaskThreadReportStore(db).get(task.id);
  } finally {
    db.close();
  }
}

beforeEach(() => {
  process.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
});

afterEach(() => {
  for (const reporter of reporters.splice(0)) reporter.close();
  for (const dir of envDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (savedSkipLicense === undefined) delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
  else process.env.DEVINTERN_SKIP_LICENSE_CHECK = savedSkipLicense;
});

describe("thread capture", () => {
  test("worker add records T3CODE_THREAD_ID, CLI path, and home", async () => {
    const env = setup();
    const result = await addTask(env, "Fix flaky test");
    expect(result.code).toBe(0);
    const row = readRow(env, String(result.json.taskKey))!;
    expect(row.threadTarget).toEqual({
      host: "t3",
      threadId: "thread-test-1",
      cliPath: env.fakePath,
      home: env.homeDir,
    } satisfies TaskThreadTarget);
  });

  test("worker add captures the environment of the actual process too", async () => {
    const env = setup();
    const saved = new Map<string, string | undefined>();
    for (const name of [T3_THREAD_ENV.threadId, T3_THREAD_ENV.cliPath, T3_THREAD_ENV.home]) {
      saved.set(name, process.env[name]);
    }
    process.env[T3_THREAD_ENV.threadId] = "thread-process-1";
    process.env[T3_THREAD_ENV.cliPath] = env.fakePath;
    process.env[T3_THREAD_ENV.home] = env.homeDir;
    try {
      const result = await addTask(env, "Capture from process", [], process.env);
      expect(result.code).toBe(0);
      expect(readRow(env, String(result.json.taskKey))!.threadTarget).toMatchObject({
        threadId: "thread-process-1",
        cliPath: env.fakePath,
        home: env.homeDir,
      });
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("--no-notify-thread opts out", async () => {
    const env = setup();
    const result = await addTask(env, "No notify", ["--no-notify-thread"]);
    expect(result.code).toBe(0);
    expect(readRow(env, String(result.json.taskKey))!.threadTarget).toBeUndefined();
  });

  test("an invalid thread id warns and is ignored without failing the enqueue", async () => {
    const env = setup();
    const result = await addTask(
      env,
      "Invalid thread",
      [],
      t3Env(env, {
        [T3_THREAD_ENV.threadId]: "bad thread id!",
      }),
    );
    expect(result.code).toBe(0);
    expect(result.err.join("\n")).toContain("Ignoring invalid T3 Code thread id");
    const row = readRow(env, String(result.json.taskKey))!;
    expect(row.status).toBe("pending");
    expect(row.threadTarget).toBeUndefined();
  });

  test("delegate_task thread_id wins over the env and notify_thread opts out", async () => {
    const env = setup();
    const client = await connectMcp({
      workspaceDir: env.workspaceDir,
      env: t3Env(env, { [T3_THREAD_ENV.threadId]: "env-thread-1" }),
    });
    try {
      const explicit = await client.callTool({
        name: "delegate_task",
        arguments: {
          repo: "backend",
          title: "Explicit thread",
          body: "Do it.",
          thread_id: "thread-explicit_2",
        },
      });
      expect(explicit.isError).toBeFalsy();
      const explicitRow = readRow(env, "local-explicit-thread")!;
      expect(explicitRow.threadTarget).toEqual({
        host: "t3",
        threadId: "thread-explicit_2",
        cliPath: env.fakePath,
        home: env.homeDir,
      });

      const optedOut = await client.callTool({
        name: "delegate_task",
        arguments: {
          repo: "backend",
          title: "Opt out thread",
          body: "Do it.",
          thread_id: "thread-explicit_2",
          notify_thread: false,
        },
      });
      expect(optedOut.isError).toBeFalsy();
      expect(readRow(env, "local-opt-out-thread")!.threadTarget).toBeUndefined();

      const invalid = await client.callTool({
        name: "delegate_task",
        arguments: {
          repo: "backend",
          title: "Invalid MCP thread",
          body: "Do it.",
          thread_id: "bad id!",
        },
      });
      expect(invalid.isError).toBeFalsy();
      expect(
        (invalid.structuredContent as { warnings?: string[] } | undefined)?.warnings?.join("\n"),
      ).toContain("Ignoring invalid T3 Code thread id");
      expect(readRow(env, "local-invalid-mcp-thread")!.threadTarget).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  test("captureTaskThreadTarget ignores invalid ids and opt-outs", () => {
    expect(captureTaskThreadTarget({ [T3_THREAD_ENV.threadId]: "bad id" }).warning).toContain(
      "Ignoring invalid T3 Code thread id",
    );
    expect(
      captureTaskThreadTarget({ [T3_THREAD_ENV.threadId]: "thread-1" }, { notifyThread: false }),
    ).toEqual({});
  });

  test("--resume --no-notify-thread clears the row's captured thread", async () => {
    const env = setup();
    const added = await addTask(env, "Resume opt out");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    const out: string[] = [];
    const err: string[] = [];
    const code = await runWorkerAdd(
      ["--workspace", env.configPath, "--resume", taskKey, "--no-notify-thread", "--json"],
      {
        env: t3Env(env),
        log: (message) => out.push(message),
        error: (message) => err.push(message),
      },
    );
    expect(code, err.join("\n")).toBe(0);
    expect(readRow(env, taskKey)!.threadTarget).toBeUndefined();
  });

  test("--resume --no-notify-thread on an active task clears its captured thread", async () => {
    const env = setup();
    const added = await addTask(env, "Active opt out");
    const taskKey = String(added.json.taskKey);
    expect(readRow(env, taskKey)!.threadTarget).toBeDefined();
    const out: string[] = [];
    const err: string[] = [];
    const code = await runWorkerAdd(
      ["--workspace", env.configPath, "--resume", taskKey, "--no-notify-thread", "--json"],
      {
        env: t3Env(env),
        log: (message) => out.push(message),
        error: (message) => err.push(message),
      },
    );
    expect(code, err.join("\n")).toBe(0);
    const row = readRow(env, taskKey)!;
    expect(row.status).toBe("pending");
    expect(row.threadTarget).toBeUndefined();
    expect(JSON.parse(out.at(-1) ?? "{}").deduplicated).toBe(true);
  });

  test("a legacy queue database migrates thread columns and the report table", () => {
    const env = setup();
    const legacyPath = join(env.root, "legacy.db");
    const legacy = new Database(legacyPath);
    legacy.run(`
      CREATE TABLE injected_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_key TEXT NOT NULL,
        repo TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        task_file TEXT NOT NULL,
        idempotency_key TEXT,
        actor TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        message TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      )
    `);
    legacy.close();

    const store = new InjectedTaskStore(legacyPath);
    try {
      const { task } = store.enqueue({
        taskKey: "local-legacy-thread",
        repo: "backend",
        title: "Legacy thread",
        body: "",
        taskFile: join(env.root, "legacy.md"),
        threadTarget: {
          host: "t3",
          threadId: "thread-legacy-1",
          cliPath: env.fakePath,
          home: env.homeDir,
        },
      });
      expect(task.threadTarget).toEqual({
        host: "t3",
        threadId: "thread-legacy-1",
        cliPath: env.fakePath,
        home: env.homeDir,
      });
    } finally {
      store.close();
    }
    const raw = new Database(legacyPath, { readonly: true });
    try {
      const table = raw
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("injected_task_thread_reports");
      expect(table).not.toBeNull();
    } finally {
      raw.close();
    }
  });
});

describe("thread result message and delivery", () => {
  test("a done task reports the PR, summary, caveats, and dashboard run link", async () => {
    const env = setup();
    const added = await addTask(env, "Fix flaky test");
    const taskKey = String(added.json.taskKey);
    const { runId } = settleTask(env, taskKey, {
      prUrl: "https://github.com/acme/backend/pull/12",
      report: REPORT,
    });
    const { reporter } = makeReporter(env);
    const summary = await reporter.tick();
    expect(summary).toEqual({ discovered: 1, sent: 1, retried: 0, gaveUp: 0 });

    const message = lastMessage(env);
    expect(message).toContain("[DevIntern automated result]");
    expect(message).toContain(taskKey);
    expect(message).toContain("Fix flaky test");
    expect(message).toContain("Outcome: PR opened");
    expect(message).toContain("PR: https://github.com/acme/backend/pull/12");
    expect(message).toContain("Summary:");
    expect(message).toContain("Users could not log in.");
    expect(message).toContain("Verification caveats:");
    expect(message).toContain("- knip could not run in the sandbox");
    expect(message).toContain(`Run: http://localhost:4999/#/runs/${runId}`);

    // The CLI was called with an argv array and only the captured T3CODE_HOME.
    expect(calls(env)).toContain("thread show thread-test-1 --json");
    expect(calls(env)).toContain("thread send thread-test-1 -");
    const t3Vars = readFileSync(join(env.fakeDir, "env.log"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("T3CODE_"));
    expect(t3Vars).toContain(`T3CODE_HOME=${env.homeDir}`);
    expect(t3Vars.some((line) => line.startsWith("T3CODE_THREAD_ID="))).toBe(false);
    expect(t3Vars.some((line) => line.startsWith("T3CODE_CLI_PATH="))).toBe(false);
  });

  test("a failed task reports its error and outcome", async () => {
    const env = setup();
    const added = await addTask(env, "Broken task");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "failed", message: "verify: tests failed" });
    const { reporter } = makeReporter(env);
    const summary = await reporter.tick();
    expect(summary.sent).toBe(1);

    const message = lastMessage(env);
    expect(message).toContain("Outcome: failed");
    expect(message).toContain("Error: verify: tests failed");
  });

  test("result fields are redacted before they reach the thread", () => {
    const token = `ghp_${"A".repeat(36)}`;
    const message = buildTaskThreadReportMessage({
      taskKey: "local-secret",
      title: `Fix ${token}`,
      result: {
        outcome: "failed",
        error: `failed with ${token}`,
        verification: [`caveat ${token}`],
      },
    });
    expect(message).not.toContain(token);
    expect(message).toContain("[redacted]");
  });

  test("no message is sent for a cancelled or deferred task", async () => {
    const env = setup();
    const cancelled = await addTask(env, "Cancelled task");
    const store = new InjectedTaskStore(env.dbPath);
    try {
      store.cancel(String(cancelled.json.taskKey), { actor: "cli", reason: "duplicate" });
    } finally {
      store.close();
    }
    const deferred = await addTask(env, "Deferred task");
    const deferStore = new InjectedTaskStore(env.dbPath);
    try {
      const claimed = deferStore.claimNext()!;
      expect(claimed.taskKey).toBe(String(deferred.json.taskKey));
      const outcome = deferStore.defer(claimed.id, {
        maxDeferrals: 3,
        backoffMs: () => 60_000,
        exhaustedMessage: "exhausted",
      });
      expect(outcome?.requeued).toBe(true);
    } finally {
      deferStore.close();
    }
    const { reporter } = makeReporter(env);
    const summary = await reporter.tick();
    expect(summary).toEqual({ discovered: 0, sent: 0, retried: 0, gaveUp: 0 });
    expect(calls(env)).toEqual([]);
    expect(existsSync(join(env.fakeDir, "last-message.txt"))).toBe(false);
  });

  test("holds while the thread has a pending question, then sends", async () => {
    const env = setup();
    const added = await addTask(env, "Waiting thread");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    setMode(env.fakeDir, "show-mode", "pending");
    const { reporter } = makeReporter(env);
    const first = await reporter.tick();
    expect(first).toMatchObject({ discovered: 1, sent: 0, retried: 1, gaveUp: 0 });
    expect(sentCount(env)).toBe(0);
    expect(calls(env).filter((line) => line.includes("thread send"))).toEqual([]);

    setMode(env.fakeDir, "show-mode", "ok");
    const second = await reporter.tick();
    expect(second).toMatchObject({ sent: 1, retried: 0, gaveUp: 0 });
    expect(sentCount(env)).toBe(1);
  });

  test("a missing CLI path is a logged give-up and leaves the row untouched", async () => {
    const env = setup();
    const added = await addTask(env, "No CLI", [], t3Env(env, { [T3_THREAD_ENV.cliPath]: "" }));
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done", prUrl: "https://github.com/acme/backend/pull/9" });
    const before = readDelegatedTaskResult(
      env.dbPath,
      readRow(env, taskKey)!,
      taskResultOptions(env.workspaceDir, "backend"),
    );
    const { reporter, warnings } = makeReporter(env);
    const summary = await reporter.tick();
    expect(summary).toMatchObject({ sent: 0, gaveUp: 1 });
    expect(warnings.join("\n")).toContain("gave up reporting");
    expect(warnings.join("\n")).toContain("no CLI path was captured");
    expect(calls(env)).toEqual([]);
    const after = readDelegatedTaskResult(
      env.dbPath,
      readRow(env, taskKey)!,
      taskResultOptions(env.workspaceDir, "backend"),
    );
    expect(readRow(env, taskKey)!.status).toBe("done");
    expect(after).toEqual(before);
  });

  test("bounded retries give up when T3 is not running", async () => {
    const env = setup();
    const added = await addTask(env, "T3 down");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    setMode(env.fakeDir, "show-mode", "not-running");
    const { reporter, warnings } = makeReporter(env, { maxAttempts: 3 });
    expect(await reporter.tick()).toMatchObject({ sent: 0, retried: 1, gaveUp: 0 });
    expect(await reporter.tick()).toMatchObject({ sent: 0, retried: 1, gaveUp: 0 });
    expect(await reporter.tick()).toMatchObject({ sent: 0, retried: 0, gaveUp: 1 });
    const callsAfterGiveUp = calls(env).length;
    expect(await reporter.tick()).toMatchObject({ sent: 0, retried: 0, gaveUp: 0 });
    expect(calls(env)).toHaveLength(callsAfterGiveUp);
    expect(warnings.join("\n")).toContain("gave up reporting");
    expect(sentCount(env)).toBe(0);
    expect(readRow(env, taskKey)!.status).toBe("done");
  });

  test("a delivery failure never changes the task status or result", async () => {
    const env = setup();
    const added = await addTask(env, "Send fails");
    const taskKey = String(added.json.taskKey);
    const { runId } = settleTask(env, taskKey, {
      status: "done",
      prUrl: "https://github.com/acme/backend/pull/14",
      report: REPORT,
    });
    setMode(env.fakeDir, "send-mode", "fail");
    const before = readDelegatedTaskResult(
      env.dbPath,
      readRow(env, taskKey)!,
      taskResultOptions(env.workspaceDir, "backend"),
    );
    const { reporter } = makeReporter(env, { maxAttempts: 2 });
    expect(await reporter.tick()).toMatchObject({ discovered: 1, retried: 1, gaveUp: 0 });
    expect(await reporter.tick()).toMatchObject({ sent: 0, retried: 0, gaveUp: 1 });
    expect(await reporter.tick()).toMatchObject({
      discovered: 0,
      sent: 0,
      retried: 0,
      gaveUp: 0,
    });
    const report = readReport(env, taskKey);
    expect(report?.status).toBe("gave_up");
    expect(report?.attempts).toBe(2);
    expect(report?.lastError).toContain("t3 thread send exited 1");
    const row = readRow(env, taskKey)!;
    const after = readDelegatedTaskResult(
      env.dbPath,
      row,
      taskResultOptions(env.workspaceDir, "backend"),
    );
    expect(row.status).toBe("done");
    expect(row.message).toBeUndefined();
    expect(after).toEqual(before);
    expect(after.runId).toBe(runId);
    expect(after.outcome).toBe("pr_opened");
    expect(sentCount(env)).toBe(0);
  });

  test("a delivered report is not sent again after a worker restart", async () => {
    const env = setup();
    const added = await addTask(env, "Restart once");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    const first = makeReporter(env).reporter;
    expect((await first.tick()).sent).toBe(1);
    expect(sentCount(env)).toBe(1);
    first.close();
    reporters.pop();

    const second = makeReporter(env).reporter;
    const summary = await second.tick();
    expect(summary).toMatchObject({ discovered: 0, sent: 0, retried: 0, gaveUp: 0 });
    expect(sentCount(env)).toBe(1);
    expect(calls(env).filter((line) => line.includes("thread send"))).toHaveLength(1);
  });

  test("a sent report is not rediscovered after report retention while its task remains", async () => {
    const env = setup();
    const added = await addTask(env, "Keep sent report");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    let now = Date.now();
    const { reporter } = makeReporter(env, { now: () => now });
    expect(await reporter.tick()).toMatchObject({ discovered: 1, sent: 1 });
    expect(sentCount(env)).toBe(1);

    // Advance past the 30-day report retention; the settled injected task row
    // (retained separately) still exists, so the sent row must survive.
    now += 31 * 24 * 60 * 60 * 1000;
    expect(await reporter.tick()).toMatchObject({
      discovered: 0,
      sent: 0,
      retried: 0,
      gaveUp: 0,
    });
    expect(await reporter.tick()).toMatchObject({
      discovered: 0,
      sent: 0,
      retried: 0,
      gaveUp: 0,
    });
    expect(sentCount(env)).toBe(1);
    expect(calls(env).filter((line) => line.includes("thread send"))).toHaveLength(1);
  });

  test("a crash after the CLI send is consumed on restart without a second send", async () => {
    const env = setup();
    const added = await addTask(env, "Crash after send");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    const taskId = readRow(env, taskKey)!.id;

    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let markSendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      markSendStarted = resolve;
    });
    let sends = 0;
    const first = makeReporter(env, {
      sendThread: async () => {
        sends++;
        // The external T3 CLI accepts the message, then this "process" hangs
        // before markSent commits (simulating a crash at that point).
        writeFileSync(join(env.fakeDir, "messages.log"), "\n=== SEND:thread-test-1 ===\n");
        markSendStarted();
        await sendGate;
        return { kind: "ok" };
      },
    }).reporter;
    const firstTick = first.tick();
    await sendStarted;

    const inspectDb = new Database(env.dbPath, { readonly: true });
    try {
      const reports = new TaskThreadReportStore(inspectDb);
      expect(reports.get(taskId)?.status).toBe("sending");
    } finally {
      inspectDb.close();
    }

    // Restart: the new reporter consumes the in-flight row and never calls send.
    const restarted = makeReporter(env, {
      sendThread: async () => {
        sends++;
        return { kind: "ok" };
      },
    }).reporter;
    expect(await restarted.tick()).toMatchObject({
      discovered: 0,
      sent: 0,
      retried: 0,
      gaveUp: 1,
    });
    expect(sends).toBe(1);
    expect(sentCount(env)).toBe(1);

    releaseSend();
    await firstTick;
  });

  test("pending retry state survives a restart and stays bounded", async () => {
    const env = setup();
    const added = await addTask(env, "Restart retry");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    setMode(env.fakeDir, "show-mode", "not-running");
    const first = makeReporter(env, { maxAttempts: 2 }).reporter;
    expect((await first.tick()).retried).toBe(1);
    first.close();
    reporters.pop();
    expect(calls(env)).toHaveLength(1);

    const second = makeReporter(env, { maxAttempts: 2 }).reporter;
    expect(await second.tick()).toMatchObject({ sent: 0, retried: 0, gaveUp: 1 });
    expect(calls(env)).toHaveLength(2);
  });

  test("an archived thread is given up without retrying or sending", async () => {
    const env = setup();
    const added = await addTask(env, "Archived thread");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    setMode(env.fakeDir, "show-mode", "archived");
    const { reporter, warnings } = makeReporter(env, { maxAttempts: 3 });
    expect(await reporter.tick()).toMatchObject({
      discovered: 1,
      sent: 0,
      retried: 0,
      gaveUp: 1,
    });
    const report = readReport(env, taskKey);
    expect(report?.status).toBe("gave_up");
    expect(report?.attempts).toBe(1);
    expect(report?.lastError).toContain("thread is archived");
    expect(warnings.join("\n")).toContain("thread is archived");
    expect(sentCount(env)).toBe(0);
    expect(calls(env).filter((line) => line.includes("thread send"))).toEqual([]);
  });

  test("a missing thread is a permanent give-up", async () => {
    const env = setup();
    const added = await addTask(env, "Missing thread");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    setMode(env.fakeDir, "show-mode", "missing");
    const { reporter, warnings } = makeReporter(env, { maxAttempts: 3 });
    expect(await reporter.tick()).toMatchObject({
      discovered: 1,
      sent: 0,
      retried: 0,
      gaveUp: 1,
    });
    const report = readReport(env, taskKey);
    expect(report?.status).toBe("gave_up");
    expect(report?.attempts).toBe(1);
    expect(report?.lastError).toContain("was not found");
    expect(warnings.join("\n")).toContain("was not found");
    expect(sentCount(env)).toBe(0);
  });

  test("invalid show JSON is a retryable error and succeeds after recovery", async () => {
    const env = setup();
    const added = await addTask(env, "Invalid JSON");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    setMode(env.fakeDir, "show-mode", "invalid");
    const { reporter } = makeReporter(env, { maxAttempts: 3 });
    expect(await reporter.tick()).toMatchObject({
      discovered: 1,
      sent: 0,
      retried: 1,
      gaveUp: 0,
    });
    const retried = readReport(env, taskKey);
    expect(retried?.status).toBe("pending");
    expect(retried?.attempts).toBe(1);
    expect(retried?.lastError).toContain("invalid JSON");

    setMode(env.fakeDir, "show-mode", "ok");
    expect(await reporter.tick()).toMatchObject({
      discovered: 0,
      sent: 1,
      retried: 0,
      gaveUp: 0,
    });
    const sent = readReport(env, taskKey);
    expect(sent?.status).toBe("sent");
    expect(sent?.attempts).toBe(2);
    expect(sentCount(env)).toBe(1);
  });

  test("a nonexistent T3 CLI path is a permanent spawn failure", async () => {
    const env = setup();
    const missingCli = join(env.root, "missing-t3");
    const added = await addTask(
      env,
      "Missing CLI binary",
      [],
      t3Env(env, { [T3_THREAD_ENV.cliPath]: missingCli }),
    );
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    const { reporter, warnings } = makeReporter(env, { maxAttempts: 3 });
    expect(await reporter.tick()).toMatchObject({
      discovered: 1,
      sent: 0,
      retried: 0,
      gaveUp: 1,
    });
    const report = readReport(env, taskKey);
    expect(report?.status).toBe("gave_up");
    expect(report?.attempts).toBe(1);
    expect(report?.lastError).toContain("T3 Code CLI not found");
    expect(warnings.join("\n")).toContain("T3 Code CLI not found");
    expect(sentCount(env)).toBe(0);
  });

  test("a timed-out show call retries and later succeeds", async () => {
    const env = setup();
    const added = await addTask(env, "Show timeout");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    setMode(env.fakeDir, "show-mode", "slow");
    const { reporter } = makeReporter(env, { maxAttempts: 3, cliTimeoutMs: 100 });
    expect(await reporter.tick()).toMatchObject({
      discovered: 1,
      sent: 0,
      retried: 1,
      gaveUp: 0,
    });
    const retried = readReport(env, taskKey);
    expect(retried?.status).toBe("pending");
    expect(retried?.attempts).toBe(1);
    expect(retried?.lastError).toContain("t3 thread show timed out");

    setMode(env.fakeDir, "show-mode", "ok");
    // The short timeout is only for the hung call: a loaded machine can exceed it on a healthy one.
    const { reporter: patient } = makeReporter(env, { maxAttempts: 3 });
    expect(await patient.tick()).toMatchObject({
      discovered: 0,
      sent: 1,
      retried: 0,
      gaveUp: 0,
    });
    const sent = readReport(env, taskKey);
    expect(sent?.status).toBe("sent");
    expect(sent?.attempts).toBe(2);
  });

  test("a timed-out send that already recorded the message is given up without resending", async () => {
    const env = setup();
    const added = await addTask(env, "Send timeout");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    // The CLI persists the message, then hangs past the timeout: it may have
    // been delivered, so retrying would post a duplicate.
    // The timeout leaves a loaded machine time to write before the 5s hang.
    setMode(env.fakeDir, "send-mode", "write-then-slow");
    const { reporter, warnings } = makeReporter(env, { maxAttempts: 3, cliTimeoutMs: 2_000 });
    expect(await reporter.tick()).toMatchObject({
      discovered: 1,
      sent: 0,
      retried: 0,
      gaveUp: 1,
    });
    const report = readReport(env, taskKey);
    expect(report?.status).toBe("gave_up");
    expect(report?.attempts).toBe(1);
    expect(report?.lastError).toContain("t3 thread send timed out");
    expect(report?.lastError).toContain("not retried");
    expect(warnings.join("\n")).toContain("gave up reporting");
    expect(sentCount(env)).toBe(1);

    expect(await reporter.tick()).toMatchObject({
      discovered: 0,
      sent: 0,
      retried: 0,
      gaveUp: 0,
    });
    expect(sentCount(env)).toBe(1);
    expect(calls(env).filter((line) => line.includes("thread send"))).toHaveLength(1);
  });

  test("a stale in-flight send cannot mutate a newer settlement's report", async () => {
    const env = setup();
    const added = await addTask(env, "Race send");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });

    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let markSendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      markSendStarted = resolve;
    });
    const first = makeReporter(env, {
      sendThread: async () => {
        markSendStarted();
        await sendGate;
        return { kind: "ok" };
      },
    }).reporter;
    const firstTick = first.tick();
    await sendStarted;

    // Resume and settle again while the old send is still in flight, then let
    // a second reporter create the new settlement's report and fail one send
    // so the new row stays pending.
    const store = new InjectedTaskStore(env.dbPath);
    try {
      expect(store.requeueSettled(taskKey)?.status).toBe("pending");
    } finally {
      store.close();
    }
    settleTask(env, taskKey, { status: "failed", message: "second attempt failed" });
    const second = makeReporter(env, {
      sendThread: async () => ({ kind: "error", message: "second send failed" }),
    }).reporter;
    expect(await second.tick()).toMatchObject({
      discovered: 1,
      sent: 0,
      retried: 1,
      gaveUp: 0,
    });
    const beforeRelease = readReport(env, taskKey)!;
    expect(beforeRelease.status).toBe("pending");
    expect(beforeRelease.attempts).toBe(1);

    releaseSend();
    const firstSummary = await firstTick;
    expect(firstSummary).toMatchObject({ sent: 0, retried: 0, gaveUp: 0 });
    const afterRelease = readReport(env, taskKey)!;
    expect(afterRelease.status).toBe("pending");
    expect(afterRelease.attempts).toBe(1);
    expect(afterRelease.lastError).toContain("second send failed");

    const third = makeReporter(env).reporter;
    expect(await third.tick()).toMatchObject({ sent: 1, retried: 0, gaveUp: 0 });
    expect(readReport(env, taskKey)!.status).toBe("sent");
    expect(lastMessage(env)).toContain("Error: second attempt failed");
    expect(sentCount(env)).toBe(1);
  });

  test("a resume or opt-out during discovery cannot create a stale report", async () => {
    const env = setup();
    const added = await addTask(env, "Race resume");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    const original = TaskThreadReportStore.prototype.ensureReport;
    let raced = false;
    TaskThreadReportStore.prototype.ensureReport = function (this: TaskThreadReportStore, input) {
      if (!raced) {
        raced = true;
        const store = new InjectedTaskStore(env.dbPath);
        try {
          expect(store.requeueSettled(taskKey)?.status).toBe("pending");
          store.clearThreadTarget(taskKey);
        } finally {
          store.close();
        }
      }
      return original.call(this, input);
    };
    try {
      const { reporter } = makeReporter(env);
      expect(await reporter.tick()).toEqual({
        discovered: 0,
        sent: 0,
        retried: 0,
        gaveUp: 0,
      });
    } finally {
      TaskThreadReportStore.prototype.ensureReport = original;
    }
    expect(raced).toBe(true);
    expect(readReport(env, taskKey)).toBeNull();
    expect(sentCount(env)).toBe(0);
    expect(calls(env).filter((line) => line.includes("thread send"))).toEqual([]);
  });

  test("a resumed task that settles again sends a new result", async () => {
    const env = setup();
    const added = await addTask(env, "Resume result");
    const taskKey = String(added.json.taskKey);
    settleTask(env, taskKey, { status: "done" });
    const first = makeReporter(env).reporter;
    expect((await first.tick()).sent).toBe(1);
    first.close();
    reporters.pop();

    const store = new InjectedTaskStore(env.dbPath);
    try {
      expect(store.requeueSettled(taskKey)?.status).toBe("pending");
    } finally {
      store.close();
    }
    settleTask(env, taskKey, { status: "failed", message: "second attempt failed" });
    const second = makeReporter(env).reporter;
    expect((await second.tick()).sent).toBe(1);
    expect(sentCount(env)).toBe(2);
    expect(lastMessage(env)).toContain("Error: second attempt failed");
  });
});

describe("worker environment", () => {
  test("stripTaskThreadEnv removes every T3CODE_* variable", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/home/tester",
      T3CODE_THREAD_ID: "thread-1",
      T3CODE_CLI_PATH: "/fake/t3",
      T3CODE_HOME: "/fake/t3-home",
      T3CODE_CLAUDE_CLI: "claude",
    };
    stripTaskThreadEnv(env);
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/tester" });
  });

  test("the standalone dashboard strips inherited T3CODE_* variables at startup", async () => {
    const env = setup();
    const keys = ["T3CODE_THREAD_ID", "T3CODE_CLI_PATH", "T3CODE_HOME", "T3CODE_OTHER"];
    const saved: Record<string, string | undefined> = {};
    for (const key of keys) saved[key] = process.env[key];
    process.env.T3CODE_THREAD_ID = "thread-dashboard";
    process.env.T3CODE_CLI_PATH = env.fakePath;
    process.env.T3CODE_HOME = env.homeDir;
    process.env.T3CODE_OTHER = "inherited";
    const log = spyOn(console, "log").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as typeof process.exit);
    try {
      const { runDashboardCommand } = await import("../src/lib/observability/cli");
      await expect(runDashboardCommand(["--help"])).rejects.toThrow("exit:0");
      for (const key of keys) expect(process.env[key]).toBeUndefined();
    } finally {
      log.mockRestore();
      exit.mockRestore();
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  test("the worker environment strip runs in applyWorkspaceEnv", () => {
    const env = setup();
    const config = parseWorkspaceConfig(WORKSPACE_TOML);
    const saved: Record<string, string | undefined> = {};
    const keys = [
      "T3CODE_THREAD_ID",
      "T3CODE_CLI_PATH",
      "T3CODE_HOME",
      "TASK_TRACKER",
      "WEBHOOK_QUEUE_DB",
      "DEVINTERN_WORKSPACE_DIR",
    ];
    for (const key of keys) saved[key] = process.env[key];
    process.env.T3CODE_THREAD_ID = "thread-worker";
    process.env.T3CODE_CLI_PATH = "/fake/t3";
    try {
      applyWorkspaceEnv(config, env.workspaceDir);
      expect(process.env.T3CODE_THREAD_ID).toBeUndefined();
      expect(process.env.T3CODE_CLI_PATH).toBeUndefined();
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  test("installed service definitions never persist T3CODE_* variables", () => {
    const saved = process.env.T3CODE_THREAD_ID;
    process.env.T3CODE_THREAD_ID = "thread-install";
    try {
      const unit = renderSystemdUnit({
        execPath: "/bin/devintern",
        projectDir: "/home/tester/.devintern",
        totalMemoryBytes: 16 * 1024 ** 3,
      });
      const plist = renderLaunchdPlist({
        execPath: "/bin/devintern",
        workingDir: "/home/tester/.devintern",
      });
      expect(unit).not.toContain("T3CODE_");
      expect(plist).not.toContain("T3CODE_");
    } finally {
      if (saved === undefined) delete process.env.T3CODE_THREAD_ID;
      else process.env.T3CODE_THREAD_ID = saved;
    }
  });
});

async function connectMcp(ctx: McpContext): Promise<Client> {
  const server = createDevinternMcpServer(ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}
