import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";

import {
  isReplacementWorkerStarting,
  parseWorkerAddArgs,
  runWorkerAdd,
} from "../src/lib/workspace/add-command";
import {
  buildInjectedTaskMarkdown,
  deriveInjectedTaskKey,
  slugifyTitle,
} from "../src/lib/workspace/injected-enqueue";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { LOCK_HEARTBEAT_STALE_MS, LockManager, readOwnPidNamespace } from "../src/lib/lock-manager";
import {
  workspaceDbPath,
  workspaceStateDir,
  readWorkerStartMarker,
  workspaceWorkerStartPath,
  writeWorkerStartMarker,
} from "../src/lib/workspace/paths";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";
import { recoverOrphanedWorkspaceRuns } from "../src/lib/workspace/worker-startup-recovery";
import { InjectedTaskAcquirer } from "../src/lib/workspace/injected-acquirer";
import {
  readProcessStartTime,
  recoverOrphanedInjectedTasks,
} from "../src/lib/workspace/injected-recovery";
import type { TaskExecutionResult } from "../src/lib/acquirers/task-polling";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"
worker_task_args = "--no-git"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`;

describe("worker add argument parsing", () => {
  test("parses the documented flags", () => {
    const parsed = parseWorkerAddArgs([
      "--repo",
      "backend",
      "--title",
      "Fix the flake",
      "--body",
      "details",
      "--idempotency-key",
      "run-1",
      "--wait",
      "--json",
    ]);
    expect(parsed).toEqual({
      kind: "ok",
      options: {
        repo: "backend",
        title: "Fix the flake",
        body: "details",
        idempotencyKey: "run-1",
        wait: true,
        json: true,
        after: [],
      },
    });
  });

  test("treats -h/--help as help", () => {
    expect(parseWorkerAddArgs(["--help"]).kind).toBe("help");
    expect(parseWorkerAddArgs(["-h"]).kind).toBe("help");
  });

  test("rejects a missing title, unknown flags, and conflicting body flags", () => {
    expect(parseWorkerAddArgs(["--repo", "backend"]).kind).toBe("error");
    expect(parseWorkerAddArgs(["--title", "x", "--nope"]).kind).toBe("error");
    expect(parseWorkerAddArgs(["--title", "x", "--body", "a", "--body-file", "b"]).kind).toBe(
      "error",
    );
    expect(parseWorkerAddArgs(["--repo"]).kind).toBe("error");
  });

  test("accepts '-' as the --body-file stdin sentinel", () => {
    const parsed = parseWorkerAddArgs(["--title", "x", "--body-file", "-"]);
    expect(parsed).toMatchObject({ kind: "ok", options: { bodyFile: "-" } });
  });

  test("parses --wait-timeout and rejects non-numeric values", () => {
    expect(parseWorkerAddArgs(["--title", "x", "--wait-timeout", "30"])).toMatchObject({
      kind: "ok",
      options: { waitTimeoutSeconds: 30 },
    });
    expect(parseWorkerAddArgs(["--title", "x", "--wait-timeout", "0"])).toMatchObject({
      kind: "ok",
      options: { waitTimeoutSeconds: 0 },
    });
    expect(parseWorkerAddArgs(["--title", "x", "--wait-timeout", "soon"]).kind).toBe("error");
    expect(parseWorkerAddArgs(["--title", "x", "--wait-timeout", "-1"]).kind).toBe("error");
  });

  test("--message needs --resume and a non-empty text within the limit", () => {
    const parse = (...args: string[]) => parseWorkerAddArgs(args);
    expect(parse("--resume", "local-x", "--message", " ship it ")).toMatchObject({
      kind: "ok",
      options: { resume: "local-x", message: "ship it" },
    });
    expect(parse("--title", "x", "--message", "hi")).toEqual({
      kind: "error",
      message: expect.stringContaining("--message requires --resume"),
    });
    expect(parse("--resume", "local-x", "--message", "  ")).toEqual({
      kind: "error",
      message: "--message cannot be empty.",
    });
    expect(parse("--resume", "local-x", "--message", "x".repeat(4_000)).kind).toBe("ok");
    expect(parse("--resume", "local-x", "--message", "x".repeat(4_001))).toEqual({
      kind: "error",
      message: expect.stringContaining("the limit is 4000"),
    });
    expect(parse("--resume", "local-x", "--message").kind).toBe("error");
  });

  test("parses --resume and rejects flags that fight the existing row", () => {
    expect(parseWorkerAddArgs(["--resume", "local-fix-flaky-test"])).toMatchObject({
      kind: "ok",
      options: { resume: "local-fix-flaky-test" },
    });
    expect(parseWorkerAddArgs(["--resume", "local-x", "--title", "y"]).kind).toBe("error");
    expect(parseWorkerAddArgs(["--resume", "local-x", "--repo", "backend"]).kind).toBe("error");
    expect(parseWorkerAddArgs(["--resume", "local-x", "--body", "b"]).kind).toBe("error");
    expect(parseWorkerAddArgs(["--resume", "local-x", "--body-file", "-"]).kind).toBe("error");
    expect(parseWorkerAddArgs(["--resume", "local-x", "--idempotency-key", "k"]).kind).toBe(
      "error",
    );
    expect(parseWorkerAddArgs(["--resume"]).kind).toBe("error");
  });
});

describe("worker add key and markdown helpers", () => {
  test("slugifies and derives collision-free local keys", () => {
    expect(slugifyTitle("Fix: Flaky Test (v2)")).toBe("fix-flaky-test-v2");
    const taken = new Set(["local-fix-flaky-test", "local-fix-flaky-test-2"]);
    expect(deriveInjectedTaskKey("Fix flaky test", (key) => taken.has(key))).toBe(
      "local-fix-flaky-test-3",
    );
  });

  test("renders a markdown task with the key in frontmatter", () => {
    const markdown = buildInjectedTaskMarkdown({
      taskKey: "local-bump-deps",
      title: "Bump dependencies",
      body: "Update lockfile.",
      now: new Date("2026-01-02T03:04:05.000Z"),
    });
    expect(markdown).toContain("key: local-bump-deps");
    expect(markdown).toContain("created_at: 2026-01-02T03:04:05.000Z");
    expect(markdown).toContain("# Bump dependencies");
    expect(markdown).toContain("Update lockfile.");
  });
});

describe("runWorkerAdd", () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    dir = join(tmpdir(), `worker-add-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    configPath = join(dir, "workspace.toml");
    writeFileSync(configPath, WORKSPACE_TOML);
    process.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
  });

  afterEach(() => {
    delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
    rmSync(dir, { recursive: true, force: true });
  });

  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      options: {
        log: (message: string) => out.push(message),
        error: (message: string) => err.push(message),
        readStdin: () => "piped body\n",
        // A fast poll keeps --wait tests from idling on the 1s production cadence.
        waitPollIntervalMs: 20,
      },
    };
  }

  test("enqueues a durable task for the named repo and emits JSON", async () => {
    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "Fix flaky test", "--json"],
      cap.options,
    );
    expect(code).toBe(0);

    const result = JSON.parse(cap.out.at(-1)!);
    expect(result).toMatchObject({
      taskKey: "local-fix-flaky-test",
      repo: "backend",
      status: "pending",
      deduplicated: false,
    });

    const store = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      const task = store.getById(result.id)!;
      expect(task.repo).toBe("backend");
      expect(task.actor).toBe("local:add");
      expect(existsSync(task.taskFile)).toBe(true);
      expect(readFileSync(task.taskFile, "utf8")).toContain("key: local-fix-flaky-test");
    } finally {
      store.close();
    }
  });

  test("writes the prompt owner-only in an owner-only injected directory", async () => {
    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "Private prompt", "--json"],
      cap.options,
    );
    expect(code).toBe(0);
    const result = JSON.parse(cap.out.at(-1)!);

    const store = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      const task = store.getById(result.id)!;
      expect(statSync(task.taskFile).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "injected")).mode & 0o777).toBe(0o700);
    } finally {
      store.close();
    }
  });

  test("reports a clean, actionable error when the workspace state is not writable", async () => {
    // Simulate a sandbox denial: the prompt directory exists but cannot be
    // written. Root ignores mode bits, so skip there.
    if (process.getuid?.() === 0) return;
    const injected = join(dir, "injected");
    mkdirSync(injected, { recursive: true });
    chmodSync(injected, 0o500);
    try {
      const cap = capture();
      const code = await runWorkerAdd(
        ["--workspace", configPath, "--repo", "backend", "--title", "Denied", "--json"],
        cap.options,
      );
      expect(code).toBe(1);
      // --json keeps stdout to one machine-readable failure object; the
      // actionable diagnostics go to stderr instead of a stack.
      expect(cap.out).toHaveLength(1);
      expect(JSON.parse(cap.out[0]!)).toMatchObject({
        error: expect.stringContaining("Could not enqueue the task"),
        errorCode: "write_failed",
        nextSteps: [expect.objectContaining({ id: "doctor" })],
      });
      const diagnostics = cap.err.join("\n");
      expect(diagnostics).toContain("Could not enqueue the task");
      expect(diagnostics).toContain("AGENT_SANDBOX_WRITABLE_PATHS");
    } finally {
      chmodSync(injected, 0o700);
    }
  });

  test("--json keeps stdout to a single machine-readable object", async () => {
    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "Pure json", "--json"],
      cap.options,
    );
    expect(code).toBe(0);
    // Exactly one line on stdout, and it is the JSON object — the license
    // notice and other diagnostics are routed to stderr.
    expect(cap.out).toHaveLength(1);
    expect(cap.out[0]!.startsWith("{")).toBe(true);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-pure-json",
      repo: "backend",
      status: "pending",
      deduplicated: false,
    });
    expect(cap.err.length).toBeGreaterThan(0);
  });

  test("--resume re-queues a settled task under the same key", async () => {
    const seeded = new InjectedTaskStore(workspaceDbPath(dir));
    const { task } = seeded.enqueue({
      taskKey: "local-interrupted",
      repo: "backend",
      title: "Interrupted task",
      body: "context",
      taskFile: join(dir, "injected", "local-interrupted.md"),
    });
    seeded.finish(seeded.claimNext()!.id, "failed", "worker restarted while this task was running");
    seeded.close();

    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--resume", "local-interrupted", "--json"],
      cap.options,
    );
    expect(code).toBe(0);
    expect(JSON.parse(cap.out.at(-1)!)).toMatchObject({
      id: task.id,
      taskKey: "local-interrupted",
      repo: "backend",
      status: "pending",
      deduplicated: false,
    });

    const after = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      const revived = after.getByTaskKey("local-interrupted");
      expect(revived?.status).toBe("pending");
      expect(revived?.message).toBeUndefined();
      expect(revived?.taskFile).toBe(task.taskFile);
    } finally {
      after.close();
    }
  });

  test("--resume --message stores the reply, and refuses it for an active task", async () => {
    const dbPath = workspaceDbPath(dir);
    const seeded = new InjectedTaskStore(dbPath);
    seeded.enqueue({
      taskKey: "local-blocked",
      repo: "backend",
      title: "Blocked task",
      body: "",
      taskFile: join(dir, "injected", "local-blocked.md"),
    });
    seeded.finish(seeded.claimNext()!.id, "failed", "lint fails");
    seeded.close();
    const args = ["--workspace", configPath, "--resume", "local-blocked", "--message", " ship it "];

    const first = capture();
    expect(await runWorkerAdd(args, first.options)).toBe(0);
    expect(first.out.join("\n")).toContain("Saved your message");
    // Now pending: the reply is refused rather than dropped without a word.
    const second = capture();
    expect(await runWorkerAdd(args, second.options)).not.toBe(0);
    expect(second.err.join("\n")).toContain("your message was not saved");

    const after = new InjectedTaskStore(dbPath);
    try {
      expect(after.listMessages("local-blocked")).toEqual([
        {
          actor: "cli",
          message: "ship it",
          stopReason: "lint fails",
          createdAt: expect.any(Number),
        },
      ]);
    } finally {
      after.close();
    }
  });

  test("--resume refuses while the interrupted attempt's child is still alive", async () => {
    const dbPath = workspaceDbPath(dir);
    const seeded = new InjectedTaskStore(dbPath);
    const { task } = seeded.enqueue({
      taskKey: "local-live-child",
      repo: "backend",
      title: "Live child",
      body: "",
      taskFile: join(dir, "injected", "local-live-child.md"),
    });
    seeded.claimNext();
    seeded.setChildPid(task.id, process.pid, readProcessStartTime(process.pid));
    seeded.close();

    // A pre-upgrade DB can hold a settled row that still names its child;
    // re-queueing it would force-remove the worktree that child is using.
    const raw = new Database(dbPath);
    try {
      raw.run("UPDATE injected_tasks SET status = 'failed' WHERE id = ?", [task.id]);
    } finally {
      raw.close();
    }

    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--resume", "local-live-child", "--json"],
      cap.options,
    );
    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain(`pid ${process.pid}`);
    expect(cap.err.join("\n")).toContain(
      "If that child finishes successfully, no resume is needed",
    );

    const after = new InjectedTaskStore(dbPath);
    try {
      expect(after.getByTaskKey("local-live-child")?.status).toBe("failed");
    } finally {
      after.close();
    }
  });

  test("--resume reports an active task instead of queueing it twice", async () => {
    const seeded = new InjectedTaskStore(workspaceDbPath(dir));
    const { task } = seeded.enqueue({
      taskKey: "local-active",
      repo: "web",
      title: "Still queued",
      body: "",
      taskFile: join(dir, "injected", "local-active.md"),
    });
    seeded.close();

    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--resume", "local-active", "--json"],
      cap.options,
    );
    expect(code).toBe(0);
    expect(JSON.parse(cap.out.at(-1)!)).toMatchObject({
      id: task.id,
      taskKey: "local-active",
      status: "pending",
      deduplicated: true,
    });
    expect(cap.err.join("\n")).toContain("already pending");
  });

  test("--resume fails for an unknown task key", async () => {
    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--resume", "local-missing"],
      cap.options,
    );
    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain('No ad-hoc task "local-missing"');
  });

  test("--wait --json emits exactly one object for the settled run", async () => {
    // A live worker lock makes `--wait` proceed.
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );

    // Settle the row shortly after the command enqueues it, so the wait path
    // observes a transition rather than an already-settled row.
    const settle = (async () => {
      const store = new InjectedTaskStore(workspaceDbPath(dir));
      try {
        for (let attempt = 0; attempt < 200; attempt++) {
          if (store.hasPending()) {
            store.finish(store.claimNext()!.id, "done");
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        store.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "Wait json", "--wait", "--json"],
      cap.options,
    );
    await settle;

    expect(code).toBe(0);
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-wait-json",
      status: "done",
      deduplicated: false,
      // No run was recorded: the result still names the outcome.
      result: { outcome: "no_changes", verification: [] },
    });
    expect(JSON.parse(cap.out[0]!)).not.toHaveProperty("error");
  });

  test("--wait --json reports a failed row's message in one object", async () => {
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    const settle = (async () => {
      const store = new InjectedTaskStore(workspaceDbPath(dir));
      try {
        for (let attempt = 0; attempt < 200; attempt++) {
          if (store.hasPending()) {
            store.finish(store.claimNext()!.id, "failed", "verification failed");
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        store.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Failed json",
        "--wait",
        "--json",
      ],
      cap.options,
    );
    await settle;

    expect(code).toBe(1);
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-failed-json",
      status: "failed",
      error: "verification failed",
      deduplicated: false,
      result: { outcome: "failed", error: "verification failed" },
    });
  });

  test("an idempotent --wait caller reports the failed row reason", async () => {
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    const seed = new InjectedTaskStore(workspaceDbPath(dir));
    seed.enqueue({
      taskKey: "local-existing-failure",
      repo: "backend",
      title: "Existing failure",
      body: "",
      taskFile: join(dir, "injected", "local-existing-failure.md"),
      idempotencyKey: "existing-failure",
    });
    seed.close();

    const settle = (async () => {
      const store = new InjectedTaskStore(workspaceDbPath(dir));
      try {
        for (let attempt = 0; attempt < 200; attempt++) {
          const row = store.getByTaskKey("local-existing-failure");
          if (row?.status === "pending") {
            await new Promise((resolve) => setTimeout(resolve, 50));
            const claimed = store.claimNext();
            if (claimed) store.finish(claimed.id, "failed", "existing run failed");
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        store.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Existing failure",
        "--idempotency-key",
        "existing-failure",
        "--wait",
        "--json",
      ],
      cap.options,
    );
    await settle;
    expect(code).toBe(1);
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      status: "failed",
      error: "existing run failed",
      deduplicated: true,
    });
  });

  test("--wait prints the failed row reason for a human caller", async () => {
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    const settle = (async () => {
      const store = new InjectedTaskStore(workspaceDbPath(dir));
      try {
        for (let attempt = 0; attempt < 200; attempt++) {
          if (store.hasPending()) {
            store.finish(store.claimNext()!.id, "failed", "verification failed");
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        store.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "Failed human", "--wait"],
      cap.options,
    );
    await settle;
    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain("local-failed-human failed: verification failed");
  });

  test("dedup with --wait keeps the store open until the task settles", async () => {
    const dbPath = workspaceDbPath(dir);
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );

    // An active row under the idempotency key, so `runWorkerAdd` takes the
    // dedup branch and waits on it.
    const seed = new InjectedTaskStore(dbPath);
    seed.enqueue({
      taskKey: "local-dedup-wait",
      repo: "backend",
      title: "Dedup wait",
      body: "",
      taskFile: join(dir, "injected", "local-dedup-wait.md"),
      idempotencyKey: "dup-wait",
    });
    seed.close();

    // Record the order of `getById`/`close` on the shared prototype, so a
    // premature close (the missing-`await` bug) is observable as a `getById`
    // after the first `close`.
    const events: string[] = [];
    const originalGet = InjectedTaskStore.prototype.getById;
    const originalClose = InjectedTaskStore.prototype.close;
    const getSpy = spyOn(InjectedTaskStore.prototype, "getById").mockImplementation(function (
      this: InjectedTaskStore,
      id: number,
    ) {
      events.push("getById");
      return originalGet.call(this, id);
    });
    const closeSpy = spyOn(InjectedTaskStore.prototype, "close").mockImplementation(function (
      this: InjectedTaskStore,
    ) {
      events.push("close");
      return originalClose.call(this);
    });

    let settleStore: InjectedTaskStore | null = null;
    const settle = (async () => {
      settleStore = new InjectedTaskStore(dbPath);
      // Wait until the dedup wait has polled the seeded row before finishing
      // it, so `findActiveByIdempotencyKey` has definitely matched it.
      for (let attempt = 0; attempt < 500 && !events.includes("getById"); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const claimed = settleStore.claimNext();
      if (claimed) settleStore.finish(claimed.id, "done");
    })();

    const cap = capture();
    let code: number;
    try {
      code = await runWorkerAdd(
        [
          "--workspace",
          configPath,
          "--repo",
          "backend",
          "--title",
          "Dedup wait",
          "--idempotency-key",
          "dup-wait",
          "--wait",
          "--json",
        ],
        cap.options,
      );
    } finally {
      await settle;
      getSpy.mockRestore();
      closeSpy.mockRestore();
      (settleStore as InjectedTaskStore | null)?.close();
    }

    expect(code).toBe(0);
    expect(JSON.parse(cap.out.at(-1)!)).toMatchObject({
      taskKey: "local-dedup-wait",
      status: "done",
      deduplicated: true,
    });

    const firstClose = events.indexOf("close");
    expect(firstClose).toBeGreaterThanOrEqual(0);
    // Sibling of the bug: the store must not be used after it is closed.
    expect(events.slice(firstClose).every((event) => event === "close")).toBe(true);
  });

  test("--wait recovers a PR run pruned by the retention sweep", async () => {
    const dbPath = workspaceDbPath(dir);
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );

    // Settle the injected row, then prune it as the retention sweeper would
    // with WORKER_INJECTED_TASK_RETENTION_DAYS=0, so the waiter's next poll
    // finds it gone.
    const prune = (async () => {
      const store = new InjectedTaskStore(dbPath);
      try {
        for (let attempt = 0; attempt < 300; attempt++) {
          if (store.hasPending()) {
            const claimed = store.claimNext()!;
            const runStore = new RunStore(dbPath);
            const runId = runStore.createRun({
              origin: "local",
              taskKey: claimed.taskKey,
              repo: claimed.repo,
            });
            runStore.setRunPr(runId, {
              repo: "acme/backend",
              prNumber: 7,
              url: "https://github.com/acme/backend/pull/7",
            });
            runStore.finishRun(runId, "succeeded");
            runStore.close();
            store.finish(claimed.id, "done");
            store.pruneSettled(0, Date.now() + 1_000);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        store.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "Pruned run", "--wait", "--json"],
      cap.options,
    );
    await prune;

    expect(code).toBe(0);
    expect(JSON.parse(cap.out.at(-1)!)).toMatchObject({
      taskKey: "local-pruned-run",
      status: "done",
      deduplicated: false,
    });
  });

  test("--wait reports a run claimed and pruned before the first waiter read", async () => {
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    const dbPath = workspaceDbPath(dir);
    const enqueue = InjectedTaskStore.prototype.enqueue;
    const enqueueSpy = spyOn(InjectedTaskStore.prototype, "enqueue").mockImplementation(function (
      this: InjectedTaskStore,
      input,
    ) {
      const result = enqueue.call(this, input);
      const claimed = this.claimNext()!;
      const runs = new RunStore(dbPath);
      const runId = runs.createRun({
        origin: "local",
        taskKey: claimed.taskKey,
        repo: claimed.repo,
      });
      runs.finishRun(runId, "succeeded");
      runs.close();
      this.finish(claimed.id, "done");
      this.pruneSettled(0, Date.now() + 1_000);
      return result;
    });
    try {
      const cap = capture();
      const code = await runWorkerAdd(
        [
          "--workspace",
          configPath,
          "--repo",
          "backend",
          "--title",
          "Immediate prune",
          "--wait",
          "--json",
        ],
        cap.options,
      );
      expect(code).toBe(0);
      expect(JSON.parse(cap.out.at(-1)!)).toMatchObject({ status: "done" });
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  test("--wait --json reports a pruned failed run's reason", async () => {
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    const dbPath = workspaceDbPath(dir);
    const prune = (async () => {
      const store = new InjectedTaskStore(dbPath);
      try {
        for (let attempt = 0; attempt < 300; attempt++) {
          if (store.hasPending()) {
            const claimed = store.claimNext()!;
            const runs = new RunStore(dbPath);
            const runId = runs.createRun({
              origin: "local",
              taskKey: claimed.taskKey,
              repo: claimed.repo,
            });
            runs.finishRun(runId, "failed", "pruned run failed");
            runs.close();
            store.finish(claimed.id, "failed", "pruned run failed");
            store.pruneSettled(0, Date.now() + 1_000);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        store.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Pruned failed",
        "--wait",
        "--json",
      ],
      cap.options,
    );
    await prune;
    expect(code).toBe(1);
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      status: "failed",
      error: "pruned run failed",
    });
  });

  test("--wait --json reports its own pruned row despite another source's run", async () => {
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    const dbPath = workspaceDbPath(dir);
    const prune = (async () => {
      const store = new InjectedTaskStore(dbPath);
      try {
        for (let attempt = 0; attempt < 300; attempt++) {
          if (store.hasPending()) {
            const claimed = store.claimNext()!;
            const runs = new RunStore(dbPath);
            const unrelated = runs.createRun({
              origin: "task",
              taskKey: claimed.taskKey,
              repo: claimed.repo,
            });
            runs.finishRun(unrelated, "failed", "private unrelated failure");
            runs.close();
            store.finish(claimed.id, "failed", "task pipeline did not complete cleanly");
            store.pruneSettled(0, Date.now() + 1_000);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        store.close();
      }
    })();
    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Pruned wrong source",
        "--wait",
        "--json",
      ],
      cap.options,
    );
    await prune;
    expect(code).toBe(1);
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      status: "failed",
      error: "task pipeline did not complete cleanly",
    });
    expect(cap.out[0]).not.toContain("private unrelated failure");
  });

  test("--wait --json keeps the first outcome after the task key is reused", async () => {
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    const dbPath = workspaceDbPath(dir);
    const enqueue = InjectedTaskStore.prototype.enqueue;
    const enqueueSpy = spyOn(InjectedTaskStore.prototype, "enqueue").mockImplementation(function (
      this: InjectedTaskStore,
      input,
    ) {
      const result = enqueue.call(this, input);
      const first = this.claimNext()!;
      const runs = new RunStore(dbPath);
      const firstRun = runs.createRun({
        origin: "local",
        taskKey: first.taskKey,
        repo: first.repo,
      });
      runs.finishRun(firstRun, "failed", "first task failed");
      this.finish(first.id, "failed", "first task failed");
      this.pruneSettled(0, Date.now() + 1_000);
      const second = enqueue.call(this, input).task;
      const claimed = this.claimNext()!;
      expect(claimed.id).toBe(second.id);
      const secondRun = runs.createRun({
        origin: "local",
        taskKey: claimed.taskKey,
        repo: claimed.repo,
      });
      runs.finishRun(secondRun, "succeeded");
      runs.close();
      this.finish(second.id, "done");
      return result;
    });
    try {
      const cap = capture();
      const code = await runWorkerAdd(
        [
          "--workspace",
          configPath,
          "--repo",
          "backend",
          "--title",
          "Reused key",
          "--wait",
          "--json",
        ],
        cap.options,
      );
      expect(code).toBe(1);
      expect(cap.out).toHaveLength(1);
      expect(JSON.parse(cap.out[0]!)).toMatchObject({
        status: "failed",
        error: "first task failed",
      });
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  test("--wait --json remains structured with a legacy runs table without team", async () => {
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    mkdirSync(workspaceStateDir(dir), { recursive: true });
    const db = new Database(workspaceDbPath(dir));
    db.run(
      "CREATE TABLE runs (id INTEGER PRIMARY KEY, task_key TEXT, origin TEXT, repo TEXT, started_at INTEGER)",
    );
    db.close();
    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Legacy run",
        "--wait",
        "--wait-timeout",
        "1",
        "--json",
      ],
      cap.options,
    );
    expect(code).toBe(1);
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Timed out"),
    });
  });

  test("--wait-timeout bounds a wait the live worker never settles", async () => {
    // The worker lock is present, but nothing ever claims/settles the row — the
    // exact shape of a usage-limit pause or a permanently saturated repo.
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Stuck",
        "--wait",
        "--wait-timeout",
        "1",
      ],
      cap.options,
    );

    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain("Timed out after 1s");
    expect(cap.err.join("\n")).toContain("--wait-timeout");
  });

  test("--wait-timeout --json still emits a single terminal error object", async () => {
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Stuck json",
        "--wait",
        "--wait-timeout",
        "1",
        "--json",
      ],
      cap.options,
    );

    expect(code).toBe(1);
    // Exactly one object on stdout, so `… --wait --json | jq .` still parses.
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-stuck-json",
      repo: "backend",
      status: "failed",
      deduplicated: false,
    });
    expect(JSON.parse(cap.out[0]!).error).toContain("Timed out after 1s");
    expect(cap.err.join("\n")).toContain("Timed out after 1s");
  });

  test("--wait --json emits a terminal error object when the worker stops", async () => {
    // The pre-flight check sees a live worker; every poll after that sees it
    // gone, so the waiter must report the failure as one JSON object.
    const lockSpy = spyOn(LockManager, "readLockStatus").mockReturnValue({ running: false });
    lockSpy.mockReturnValueOnce({ running: true });

    const cap = capture();
    let code: number;
    try {
      code = await runWorkerAdd(
        ["--workspace", configPath, "--repo", "backend", "--title", "Stopped", "--wait", "--json"],
        cap.options,
      );
    } finally {
      lockSpy.mockRestore();
    }

    expect(code).toBe(1);
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-stopped",
      repo: "backend",
      status: "failed",
      deduplicated: false,
    });
    expect(JSON.parse(cap.out[0]!).error).toContain("worker stopped");
    expect(cap.err.join("\n")).toContain("worker stopped");
  });

  test("--wait --json emits a terminal error object when the row disappears", async () => {
    const dbPath = workspaceDbPath(dir);
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );

    // Deleting a row without the retention sweep leaves no outcome record.
    const wipe = (async () => {
      const seed = new InjectedTaskStore(dbPath);
      try {
        for (let attempt = 0; attempt < 300; attempt++) {
          if (seed.hasPending()) {
            const claimed = seed.claimNext()!;
            const db = new Database(dbPath);
            db.run("DELETE FROM injected_tasks WHERE id = ?", [claimed.id]);
            db.close();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        seed.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "Vanished", "--wait", "--json"],
      cap.options,
    );
    await wipe;

    expect(code).toBe(1);
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-vanished",
      status: "failed",
      deduplicated: false,
    });
    expect(JSON.parse(cap.out[0]!).error).toContain("disappeared");
  });

  test("enqueue survives restart recovery and is drained by the acquirer", async () => {
    const dbPath = workspaceDbPath(dir);

    // A task the previous worker had claimed and then died on.
    const seed = new InjectedTaskStore(dbPath);
    seed.enqueue({
      taskKey: "local-running",
      repo: "backend",
      title: "Running",
      body: "",
      taskFile: join(dir, "injected", "local-running.md"),
    });
    seed.claimNext();
    seed.close();

    // Enqueue the durable pending task through the public command.
    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "Durable one", "--json"],
      cap.options,
    );
    expect(code).toBe(0);
    const enqueued = JSON.parse(cap.out.at(-1)!);

    // Restart recovery: pending survives, the dead worker's running row fails.
    await recoverOrphanedWorkspaceRuns({
      config: loadWorkspaceConfig(configPath),
      workspaceDir: dir,
      dbPath,
    });
    // Injected-row recovery runs post-lock in the real startup path.
    const recovery = new InjectedTaskStore(dbPath);
    try {
      await recoverOrphanedInjectedTasks(recovery);
    } finally {
      recovery.close();
    }

    const after = new InjectedTaskStore(dbPath);
    try {
      expect(after.getById(enqueued.id)?.status).toBe("pending");
      expect(after.list().find((task) => task.taskKey === "local-running")?.status).toBe("failed");
    } finally {
      after.close();
    }

    // A fresh worker's acquirer drains the surviving row from the same DB.
    const drain = new InjectedTaskStore(dbPath);
    const calls: string[] = [];
    const acquirer = new InjectedTaskAcquirer({
      store: drain,
      execute: async (task) => {
        calls.push(task.taskKey);
        return true as TaskExecutionResult;
      },
      intervalSeconds: 3600,
    });
    try {
      await acquirer.tick();
    } finally {
      drain.close();
    }
    expect(calls).toEqual([enqueued.taskKey]);
  });

  test("restart recovery auto-resumes a resumable running injected row", async () => {
    const dbPath = workspaceDbPath(dir);
    const runs = new RunStore(dbPath);
    const runId = runs.createRun({
      origin: "local",
      taskKey: "local-resumable",
      tracker: "local",
      repo: "backend",
      branch: "feature/local-resumable",
    });
    runs.addStage(
      runId,
      "implementation",
      "succeeded",
      undefined,
      JSON.stringify({ report: "prior work" }),
    );
    runs.finishRun(runId, "failed", "interrupted");

    const seed = new InjectedTaskStore(dbPath);
    seed.enqueue({
      taskKey: "local-resumable",
      repo: "backend",
      title: "Resumable",
      body: "",
      taskFile: join(dir, "injected", "local-resumable.md"),
    });
    const claimed = seed.claimNext()!;

    try {
      await recoverOrphanedInjectedTasks(seed, {
        runStore: runs,
        branchExists: () => true,
      });
      expect(seed.getById(claimed.id)?.status).toBe("pending");
      expect(seed.getById(claimed.id)?.autoResumeCount).toBe(1);
    } finally {
      seed.close();
      runs.close();
    }
  });

  test("--wait keeps waiting across an automatic resume and reports success", async () => {
    const dbPath = workspaceDbPath(dir);
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );

    const worker = (async () => {
      const seed = new InjectedTaskStore(dbPath);
      const runs = new RunStore(dbPath);
      try {
        let taskKey: string | undefined;
        for (let attempt = 0; attempt < 300; attempt++) {
          const row = seed.list().find((task) => task.status === "pending");
          if (row) {
            taskKey = row.taskKey;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (!taskKey) throw new Error("timed out waiting for the enqueued row");

        seed.claimNext();
        const runId = runs.createRun({
          origin: "local",
          taskKey,
          tracker: "local",
          repo: "backend",
          branch: `feature/${taskKey}`,
        });
        runs.addStage(
          runId,
          "implementation",
          "succeeded",
          undefined,
          JSON.stringify({ report: "prior work" }),
        );
        runs.finishRun(runId, "failed", "interrupted");

        await recoverOrphanedInjectedTasks(seed, {
          runStore: runs,
          branchExists: () => true,
        });

        // Replacement run settles successfully.
        const replacement = seed.claimNext();
        if (!replacement) throw new Error("row was not auto-resumed");
        seed.finish(replacement.id, "done");
      } finally {
        seed.close();
        runs.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "Wait auto", "--wait", "--json"],
      cap.options,
    );
    await worker;

    expect(code).toBe(0);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-wait-auto",
      status: "done",
      deduplicated: false,
    });
  });

  test("--wait exits non-zero when the replacement run after an automatic resume fails", async () => {
    const dbPath = workspaceDbPath(dir);
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );

    const worker = (async () => {
      const seed = new InjectedTaskStore(dbPath);
      const runs = new RunStore(dbPath);
      try {
        let taskKey: string | undefined;
        for (let attempt = 0; attempt < 300; attempt++) {
          const row = seed.list().find((task) => task.status === "pending");
          if (row) {
            taskKey = row.taskKey;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (!taskKey) throw new Error("timed out waiting for the enqueued row");

        seed.claimNext();
        const runId = runs.createRun({
          origin: "local",
          taskKey,
          tracker: "local",
          repo: "backend",
          branch: `feature/${taskKey}`,
        });
        runs.addStage(
          runId,
          "implementation",
          "succeeded",
          undefined,
          JSON.stringify({ report: "prior work" }),
        );
        runs.finishRun(runId, "failed", "interrupted");

        await recoverOrphanedInjectedTasks(seed, {
          runStore: runs,
          branchExists: () => true,
        });

        const replacement = seed.claimNext();
        if (!replacement) throw new Error("row was not auto-resumed");
        seed.finish(replacement.id, "failed", "replacement run failed");
      } finally {
        seed.close();
        runs.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Wait auto fail",
        "--wait",
        "--json",
      ],
      cap.options,
    );
    await worker;

    expect(code).toBe(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-wait-auto-fail",
      status: "failed",
      deduplicated: false,
    });
  });

  test("--wait keeps waiting while a running task's worker restarts", async () => {
    const dbPath = workspaceDbPath(dir);
    const lockPath = join(dir, ".worker.lock");
    const writeLock = () =>
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
      );
    writeLock();

    const companion = (async () => {
      const seed = new InjectedTaskStore(dbPath);
      try {
        let pending: { id: number } | undefined;
        for (let attempt = 0; attempt < 300; attempt++) {
          pending = seed.list().find((task) => task.status === "pending");
          if (pending) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (!pending) throw new Error("timed out waiting for the enqueued row");

        const claimed = seed.claimNext()!;
        // Simulate the restart gap: the worker lock disappears while the task
        // is still claimed, then a replacement worker takes over.
        rmSync(lockPath, { force: true });
        await new Promise((resolve) => setTimeout(resolve, 300));
        writeLock();
        seed.finish(claimed.id, "done");
      } finally {
        seed.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Wait restart",
        "--wait",
        "--json",
      ],
      cap.options,
    );
    await companion;

    expect(code).toBe(0);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-wait-restart",
      status: "done",
    });
    expect(cap.err.join("\n")).toContain("may auto-resume when the worker restarts");
  });

  test("--wait does not count a live replacement's pre-lock startup against the grace", async () => {
    const dbPath = workspaceDbPath(dir);
    const lockPath = join(dir, ".worker.lock");
    const writeLock = () =>
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
      );
    writeLock();

    const companion = (async () => {
      const seed = new InjectedTaskStore(dbPath);
      try {
        let pending: { id: number } | undefined;
        for (let attempt = 0; attempt < 300; attempt++) {
          pending = seed.list().find((task) => task.status === "pending");
          if (pending) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (!pending) throw new Error("timed out waiting for the enqueued row");

        const claimed = seed.claimNext()!;
        rmSync(lockPath, { force: true });
        // The replacement process is alive but still doing pre-lock startup
        // (orphan recovery, worktree sweep, push probes) for longer than the
        // test's restart grace. Its marker must hold the grace open.
        writeFileSync(
          workspaceWorkerStartPath(dir),
          JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
        );
        await new Promise((resolve) => setTimeout(resolve, 600));
        writeLock();
        seed.finish(claimed.id, "done");
      } finally {
        seed.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Wait startup",
        "--wait",
        "--json",
      ],
      { ...cap.options, restartGraceMs: 300 },
    );
    await companion;

    expect(code).toBe(0);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-wait-startup",
      status: "done",
    });
  });

  test("--wait keeps a pending task during a live replacement's pre-lock startup", async () => {
    const dbPath = workspaceDbPath(dir);
    const lockPath = join(dir, ".worker.lock");
    const writeLock = () =>
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
      );
    writeLock();

    const companion = (async () => {
      const seed = new InjectedTaskStore(dbPath);
      try {
        let pending: { id: number } | undefined;
        for (let attempt = 0; attempt < 300; attempt++) {
          pending = seed.list().find((task) => task.status === "pending");
          if (pending) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (!pending) throw new Error("timed out waiting for the enqueued row");

        // The previous worker died before claiming the queued row; the
        // replacement is alive but still doing pre-lock startup for longer than
        // the test's restart grace. `--wait` must keep waiting (the row will be
        // claimed) instead of reporting a transient restart as a failure.
        rmSync(lockPath, { force: true });
        writeFileSync(
          workspaceWorkerStartPath(dir),
          JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
        );
        await new Promise((resolve) => setTimeout(resolve, 600));
        writeLock();
        const claimed = seed.claimNext()!;
        seed.finish(claimed.id, "done");
      } finally {
        seed.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Wait pending startup",
        "--wait",
        "--json",
      ],
      { ...cap.options, restartGraceMs: 300 },
    );
    await companion;

    expect(code).toBe(0);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-wait-pending-startup",
      status: "done",
    });
    expect(cap.err.join("\n")).not.toContain("The worker stopped before the task finished");
  });

  test("--wait still fails fast on a pending task when no replacement is starting", async () => {
    const dbPath = workspaceDbPath(dir);
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );

    const companion = (async () => {
      const seed = new InjectedTaskStore(dbPath);
      try {
        for (let attempt = 0; attempt < 300; attempt++) {
          if (seed.hasPending()) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        // The worker dies with the row still queued and never comes back.
        rmSync(join(dir, ".worker.lock"), { force: true });
      } finally {
        seed.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Queued dead",
        "--wait",
        "--json",
      ],
      { ...cap.options, restartGraceMs: 300 },
    );
    await companion;

    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain("The worker stopped before the task finished");
  });

  test("--wait fails after the restart grace when the worker never returns", async () => {
    const dbPath = workspaceDbPath(dir);
    const lockPath = join(dir, ".worker.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );

    const companion = (async () => {
      const seed = new InjectedTaskStore(dbPath);
      try {
        let pending: { id: number } | undefined;
        for (let attempt = 0; attempt < 300; attempt++) {
          pending = seed.list().find((task) => task.status === "pending");
          if (pending) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (!pending) throw new Error("timed out waiting for the enqueued row");

        seed.claimNext();
        // The worker dies permanently: the row stays `running` and no
        // replacement process ever takes the lock back.
        rmSync(lockPath, { force: true });
      } finally {
        seed.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Dead worker",
        "--wait",
        "--json",
      ],
      // Rounds up to the reported 1s minimum.
      { ...cap.options, restartGraceMs: 200 },
    );
    await companion;

    expect(code).toBe(1);
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!).error).toContain("did not restart within 1s");
    expect(cap.err.join("\n")).toContain("did not restart within 1s");
  });

  test("reads the body from stdin for --body-file -", async () => {
    const cap = capture();
    await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Piped",
        "--body-file",
        "-",
        "--json",
      ],
      cap.options,
    );
    const result = JSON.parse(cap.out.at(-1)!);
    const store = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      expect(store.getById(result.id)!.body).toBe("piped body\n");
    } finally {
      store.close();
    }
  });

  test("defaults to the only repo and is idempotent on the key", async () => {
    writeFileSync(
      configPath,
      WORKSPACE_TOML.replace(/\n\[\[repos\]\]\nname = "web"[\s\S]*$/, "\n"),
    );
    const cap = capture();
    const args = [
      "--workspace",
      configPath,
      "--title",
      "Bump deps",
      "--idempotency-key",
      "nightly-42",
      "--json",
    ];
    await runWorkerAdd(args, cap.options);
    const first = JSON.parse(cap.out.at(-1)!);
    expect(first.repo).toBe("backend");

    const second = capture();
    await runWorkerAdd(args, second.options);
    const dedup = JSON.parse(second.out.at(-1)!);
    expect(dedup.deduplicated).toBe(true);
    expect(dedup.id).toBe(first.id);

    const store = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      expect(store.list()).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("re-enqueues a fixed idempotency key once the previous task settled", async () => {
    const args = [
      "--workspace",
      configPath,
      "--repo",
      "backend",
      "--title",
      "Nightly docs",
      "--idempotency-key",
      "nightly-docs",
      "--json",
    ];

    const first = capture();
    await runWorkerAdd(args, first.options);
    const firstResult = JSON.parse(first.out.at(-1)!);

    const settle = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      settle.finish(settle.claimNext()!.id, "done");
    } finally {
      settle.close();
    }

    const second = capture();
    const code = await runWorkerAdd(args, second.options);
    expect(code).toBe(0);
    const secondResult = JSON.parse(second.out.at(-1)!);
    expect(secondResult.deduplicated).toBe(false);
    expect(secondResult.id).not.toBe(firstResult.id);

    const verify = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      expect(verify.list()).toHaveLength(2);
    } finally {
      verify.close();
    }
  });

  test("fails clearly for an unknown repo and lists valid names", async () => {
    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "nope", "--title", "x"],
      cap.options,
    );
    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain('Unknown repo "nope"');
    expect(cap.err.join("\n")).toContain("backend, web");
  });

  test("fails clearly when --repo is omitted with multiple repos", async () => {
    const cap = capture();
    const code = await runWorkerAdd(["--workspace", configPath, "--title", "x"], cap.options);
    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain("--repo is required");
    expect(cap.err.join("\n")).toContain("backend, web");
  });

  test("rejects an empty title and an oversized body", async () => {
    const empty = capture();
    expect(await runWorkerAdd(["--workspace", configPath, "--title", "   "], empty.options)).toBe(
      1,
    );
    expect(empty.err.join("\n")).toContain("--title is required");

    const big = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "x",
        "--body",
        "a".repeat(20_001),
      ],
      big.options,
    );
    expect(code).toBe(1);
    expect(big.err.join("\n")).toContain("Body is too large");
  });

  test("fails when the workspace has no workspace.toml", async () => {
    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", join(dir, "missing", "workspace.toml"), "--title", "x"],
      cap.options,
    );
    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain("No workspace.toml");
  });

  test("--wait fails fast when no worker is running", async () => {
    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "Wait", "--wait"],
      cap.options,
    );
    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain("--wait needs a running worker");
  });

  /** A lock taken in another PID namespace whose pid is invisible here. */
  function writeForeignNamespaceLock(): void {
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({
        pid: 999_999_999,
        timestamp: new Date().toISOString(),
        // Never equal to a real reader's namespace; off Linux the reader has
        // none, which is unverifiable too, so the result is host-independent.
        pidNamespace: "pid:[foreign-test-namespace]",
      }),
    );
  }

  test("an unverifiable worker prints the neutral line instead of 'No worker is running'", async () => {
    writeForeignNamespaceLock();
    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "Sandboxed enqueue"],
      cap.options,
    );
    expect(code).toBe(0);
    const output = [...cap.out, ...cap.err].join("\n");
    expect(output).toContain(
      "Could not verify the worker from this sandbox; the task is queued durably.",
    );
    expect(output).not.toContain("No worker is running");
  });

  test("--resume with an unverifiable worker prints the neutral line", async () => {
    const seeded = new InjectedTaskStore(workspaceDbPath(dir));
    seeded.enqueue({
      taskKey: "local-sandboxed-resume",
      repo: "backend",
      title: "Sandboxed resume",
      body: "context",
      taskFile: join(dir, "injected", "local-sandboxed-resume.md"),
    });
    seeded.finish(seeded.claimNext()!.id, "failed", "worker restarted while this task was running");
    seeded.close();
    writeForeignNamespaceLock();

    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--resume", "local-sandboxed-resume"],
      cap.options,
    );
    expect(code).toBe(0);
    const output = [...cap.out, ...cap.err].join("\n");
    expect(output).toContain("Could not verify the worker from this sandbox");
    expect(output).not.toContain("No worker is running");
  });

  test("--wait is allowed and survives the restart grace with an unverifiable worker", async () => {
    writeForeignNamespaceLock();
    const dbPath = workspaceDbPath(dir);
    // Claim the row, then settle it only after the restart grace has elapsed:
    // a waiter that treated the unverifiable lock as dead would give up first.
    const companion = (async () => {
      const store = new InjectedTaskStore(dbPath);
      try {
        let claimed: { id: number } | null = null;
        for (let attempt = 0; attempt < 300 && !claimed; attempt++) {
          if (store.hasPending()) claimed = store.claimNext();
          else await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (!claimed) throw new Error("timed out waiting for the enqueued row");
        await new Promise((resolve) => setTimeout(resolve, 400));
        store.finish(claimed.id, "done");
      } finally {
        store.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Sandboxed wait",
        "--wait",
        "--json",
      ],
      { ...cap.options, restartGraceMs: 100 },
    );
    await companion;

    expect(cap.err.join("\n")).not.toContain("--wait needs a running worker");
    expect(code).toBe(0);
    expect(JSON.parse(cap.out.at(-1)!)).toMatchObject({ status: "done" });
  });

  test("--wait still fails after the restart grace once an unverifiable worker's heartbeat goes stale", async () => {
    writeForeignNamespaceLock();
    const dbPath = workspaceDbPath(dir);
    const companion = (async () => {
      const store = new InjectedTaskStore(dbPath);
      try {
        let claimed: { id: number } | null = null;
        for (let attempt = 0; attempt < 300 && !claimed; attempt++) {
          if (store.hasPending()) claimed = store.claimNext();
          else await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (!claimed) throw new Error("timed out waiting for the enqueued row");
        // The sandboxed worker crashes: its lock stays behind but the
        // heartbeat stops, so it ages past LOCK_HEARTBEAT_STALE_MS.
        const old = new Date(Date.now() - LOCK_HEARTBEAT_STALE_MS - 1_000).toISOString();
        writeFileSync(
          join(dir, ".worker.lock"),
          JSON.stringify({
            pid: 999_999_999,
            timestamp: old,
            heartbeatAt: old,
            pidNamespace: "pid:[foreign-test-namespace]",
          }),
        );
      } finally {
        store.close();
      }
    })();

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "Sandboxed dead worker",
        "--wait",
        // A hang would surface as this timeout rather than the grace failure.
        "--wait-timeout",
        "20",
        "--json",
      ],
      { ...cap.options, restartGraceMs: 200 },
    );
    await companion;

    expect(code).toBe(1);
    expect(JSON.parse(cap.out.at(-1)!).error).toContain("did not restart within");
  });
});

describe("isReplacementWorkerStarting", () => {
  const OWN_NS = "pid:[4026531836]";
  const FOREIGN_NS = "pid:[4026532999]";
  const NOW = 1_000_000_000;
  // The colliding pid "exists" locally: a plain signal-0 probe would say alive.
  const alivePid = () => {};
  const probes = { signalPid: alivePid, readPidNamespace: () => OWN_NS, now: () => NOW };

  test("does not trust a colliding pid from another namespace once the marker is old", () => {
    const marker = {
      pid: 4,
      startedAt: NOW - LOCK_HEARTBEAT_STALE_MS - 1,
      pidNamespace: FOREIGN_NS,
    };
    expect(isReplacementWorkerStarting(marker, NOW - LOCK_HEARTBEAT_STALE_MS - 10, probes)).toBe(
      false,
    );
  });

  test("treats a recent foreign-namespace marker as a replacement without probing its pid", () => {
    const marker = { pid: 4, startedAt: NOW - 1_000, pidNamespace: FOREIGN_NS };
    const signalPid = () => {
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    };
    expect(isReplacementWorkerStarting(marker, NOW - 5_000, { ...probes, signalPid })).toBe(true);
  });

  test("probes the pid for a same-namespace or legacy marker regardless of age", () => {
    const old = NOW - 10 * LOCK_HEARTBEAT_STALE_MS;
    const dead = () => {
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    };
    for (const marker of [
      { pid: 4, startedAt: old, pidNamespace: OWN_NS },
      { pid: 4, startedAt: old },
    ]) {
      expect(isReplacementWorkerStarting(marker, old, probes)).toBe(true);
      expect(isReplacementWorkerStarting(marker, old, { ...probes, signalPid: dead })).toBe(false);
    }
  });

  test("the worker's marker records its own PID namespace", () => {
    const markerDir = mkdtempSync(join(tmpdir(), "start-marker-"));
    try {
      writeWorkerStartMarker(markerDir, 1234);
      const marker = readWorkerStartMarker(markerDir);
      expect(marker?.pid).toBe(1234);
      expect(marker?.pidNamespace).toBe(readOwnPidNamespace());
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
    }
  });

  test("ignores a marker written before the task was claimed", () => {
    const marker = { pid: 4, startedAt: NOW - 1_000, pidNamespace: OWN_NS };
    expect(isReplacementWorkerStarting(marker, NOW, probes)).toBe(false);
    expect(isReplacementWorkerStarting(null, NOW, probes)).toBe(false);
  });
});

describe("worker add harness usage-limit warning", () => {
  let dir: string;
  let configPath: string;
  const savedHarness = process.env.AGENT_HARNESS;
  const POLL_LINE = "The worker picks it up on its next poll.";

  beforeEach(() => {
    dir = join(tmpdir(), `worker-add-pause-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    configPath = join(dir, "workspace.toml");
    writeFileSync(configPath, WORKSPACE_TOML);
    // A live worker lock, so the "next poll" line is what an unpaused run prints.
    writeFileSync(
      join(dir, ".worker.lock"),
      JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }),
    );
    process.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
    delete process.env.AGENT_HARNESS;
  });

  afterEach(() => {
    delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
    if (savedHarness === undefined) delete process.env.AGENT_HARNESS;
    else process.env.AGENT_HARNESS = savedHarness;
    rmSync(dir, { recursive: true, force: true });
  });

  function setChain(raw: string): void {
    writeFileSync(join(dir, ".env"), `AGENT_HARNESS=${raw}\n`);
  }

  function setLimit(harness: string, untilMs: number): void {
    mkdirSync(workspaceStateDir(dir), { recursive: true });
    const queue = new WebhookQueue({ dbPath: workspaceDbPath(dir) });
    try {
      queue.setRateLimit(harness, untilMs);
    } finally {
      queue.close();
    }
  }

  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      options: {
        log: (message: string) => out.push(message),
        error: (message: string) => err.push(message),
        readStdin: () => "",
        waitPollIntervalMs: 20,
      },
    };
  }

  // Whole seconds keep the ISO string free of sub-second rounding surprises.
  const futureMs = () => Math.floor(Date.now() / 1000) * 1000 + 6 * 24 * 60 * 60 * 1000;

  test("warns instead of promising the next poll when the whole chain is limited", async () => {
    setChain("opencode");
    const untilMs = futureMs();
    setLimit("opencode", untilMs);

    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "x"],
      cap.options,
    );
    expect(code).toBe(0);
    const text = cap.out.join("\n");
    expect(text).toContain(
      `⏳ Every agent harness in AGENT_HARNESS (opencode) is usage-limited until ${new Date(untilMs).toISOString()}; the worker starts this task after that.`,
    );
    expect(text).toContain("Add a fallback harness (e.g. AGENT_HARNESS=opencode,codex in");
    expect(text).toContain(".env) to keep working through limits.");
    expect(text).not.toContain(POLL_LINE);

    const store = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      expect(store.getByTaskKey("local-x")?.status).toBe("pending");
    } finally {
      store.close();
    }
  });

  test("--json adds harnessPausedUntil and keeps the warning on stderr", async () => {
    setChain("opencode");
    const untilMs = futureMs();
    setLimit("opencode", untilMs);

    const cap = capture();
    const code = await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "x", "--json"],
      cap.options,
    );
    expect(code).toBe(0);
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      taskKey: "local-x",
      status: "pending",
      deduplicated: false,
      harnessPausedUntil: new Date(untilMs).toISOString(),
    });
    expect(cap.err.join("\n")).toContain("is usage-limited until");
  });

  test("uses the earliest window when every entry is limited", async () => {
    setChain("opencode,codex");
    const later = futureMs();
    const earlier = later - 3 * 24 * 60 * 60 * 1000;
    setLimit("opencode", later);
    setLimit("codex", earlier);

    const cap = capture();
    await runWorkerAdd(
      ["--workspace", configPath, "--repo", "backend", "--title", "x", "--json"],
      cap.options,
    );
    expect(JSON.parse(cap.out[0]!).harnessPausedUntil).toBe(new Date(earlier).toISOString());
    expect(cap.err.join("\n")).toContain("AGENT_HARNESS (opencode,codex)");
  });

  async function expectUnchanged(): Promise<void> {
    const human = capture();
    expect(
      await runWorkerAdd(
        ["--workspace", configPath, "--repo", "backend", "--title", "x"],
        human.options,
      ),
    ).toBe(0);
    expect(human.out.join("\n")).toContain(POLL_LINE);
    expect(human.out.join("\n")).not.toContain("usage-limited");

    const json = capture();
    expect(
      await runWorkerAdd(
        ["--workspace", configPath, "--repo", "backend", "--title", "y", "--json"],
        json.options,
      ),
    ).toBe(0);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).not.toHaveProperty("harnessPausedUntil");
    expect(json.err.join("\n")).not.toContain("usage-limited");
  }

  test("a partially limited chain keeps the output unchanged", async () => {
    setChain("opencode,codex");
    setLimit("opencode", futureMs());
    await expectUnchanged();
  });

  test("an expired window keeps the output unchanged", async () => {
    setChain("opencode");
    setLimit("opencode", Date.now() - 60_000);
    await expectUnchanged();
  });

  test("no persisted window keeps the output unchanged", async () => {
    setChain("opencode");
    await expectUnchanged();
  });

  test("an unreadable DB never fails the enqueue or adds the warning", async () => {
    setChain("opencode");
    const store = new InjectedTaskStore(workspaceDbPath(dir));
    store.close();
    // No `webhook_meta` table: the failover read fails and is swallowed.
    const cap = capture();
    expect(
      await runWorkerAdd(
        ["--workspace", configPath, "--repo", "backend", "--title", "x"],
        cap.options,
      ),
    ).toBe(0);
    expect(cap.out.join("\n")).toContain(POLL_LINE);
    expect(cap.out.join("\n")).not.toContain("usage-limited");
  });

  test("the deduplicated path shows the same warning and field", async () => {
    setChain("opencode");
    const untilMs = futureMs();
    setLimit("opencode", untilMs);
    const args = [
      "--workspace",
      configPath,
      "--repo",
      "backend",
      "--title",
      "x",
      "--idempotency-key",
      "k1",
    ];
    expect(await runWorkerAdd(args, capture().options)).toBe(0);

    const human = capture();
    expect(await runWorkerAdd(args, human.options)).toBe(0);
    expect(human.out.join("\n")).toContain("Idempotency key already used");
    expect(human.out.join("\n")).toContain("is usage-limited until");

    const json = capture();
    expect(await runWorkerAdd([...args, "--json"], json.options)).toBe(0);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).toMatchObject({
      deduplicated: true,
      harnessPausedUntil: new Date(untilMs).toISOString(),
    });
    expect(json.err.join("\n")).toContain("is usage-limited until");
  });

  test("--resume of a settled task shows the warning instead of the next-poll line", async () => {
    setChain("opencode");
    const untilMs = futureMs();
    setLimit("opencode", untilMs);
    const seeded = new InjectedTaskStore(workspaceDbPath(dir));
    seeded.enqueue({
      taskKey: "local-interrupted",
      repo: "backend",
      title: "Interrupted",
      body: "",
      taskFile: join(dir, "injected", "local-interrupted.md"),
    });
    seeded.finish(seeded.claimNext()!.id, "failed", "worker restarted");
    seeded.close();

    const human = capture();
    expect(
      await runWorkerAdd(
        ["--workspace", configPath, "--resume", "local-interrupted"],
        human.options,
      ),
    ).toBe(0);
    expect(human.out.join("\n")).toContain("Re-queued local-interrupted");
    expect(human.out.join("\n")).toContain("is usage-limited until");
    expect(human.out.join("\n")).not.toContain("resumes it on its next poll");

    // Now pending: a second --resume reports the active row with the field.
    const json = capture();
    expect(
      await runWorkerAdd(
        ["--workspace", configPath, "--resume", "local-interrupted", "--json"],
        json.options,
      ),
    ).toBe(0);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).toMatchObject({
      deduplicated: true,
      harnessPausedUntil: new Date(untilMs).toISOString(),
    });
  });

  test("--resume --json of a settled task adds harnessPausedUntil", async () => {
    setChain("opencode");
    const untilMs = futureMs();
    setLimit("opencode", untilMs);
    const seeded = new InjectedTaskStore(workspaceDbPath(dir));
    seeded.enqueue({
      taskKey: "local-again",
      repo: "backend",
      title: "Again",
      body: "",
      taskFile: join(dir, "injected", "local-again.md"),
    });
    seeded.finish(seeded.claimNext()!.id, "failed", "boom");
    seeded.close();

    const cap = capture();
    expect(
      await runWorkerAdd(
        ["--workspace", configPath, "--resume", "local-again", "--json"],
        cap.options,
      ),
    ).toBe(0);
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      deduplicated: false,
      harnessPausedUntil: new Date(untilMs).toISOString(),
    });
    expect(cap.err.join("\n")).toContain("is usage-limited until");
  });

  test("--wait with a short --wait-timeout warns that it will likely time out", async () => {
    setChain("opencode");
    const untilMs = futureMs();
    setLimit("opencode", untilMs);

    const cap = capture();
    const code = await runWorkerAdd(
      [
        "--workspace",
        configPath,
        "--repo",
        "backend",
        "--title",
        "x",
        "--wait",
        "--wait-timeout",
        "1",
        "--json",
      ],
      cap.options,
    );
    // Wait and exit-code semantics are unchanged: the row never settles.
    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain(
      "--wait-timeout (1s) ends before that reset; the wait will likely time out",
    );
    expect(cap.err.join("\n")).toContain("Timed out after 1s");
    expect(cap.out).toHaveLength(1);
    expect(JSON.parse(cap.out[0]!)).toMatchObject({
      status: "failed",
      harnessPausedUntil: new Date(untilMs).toISOString(),
    });
  });
});

describe("worker add --team", () => {
  const TEAMS_TOML = `[defaults]
tracker = "markdown"
task_query = "is:open"

[[teams]]
name = "personal"
tracker = "github"
repo = "backend"

[[teams]]
name = "web-a"
tracker = "github"
repo = "web"

[[teams]]
name = "web-b"
tracker = "github"
repo = "web"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`;
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "worker-add-team-"));
    configPath = join(dir, "workspace.toml");
    writeFileSync(configPath, TEAMS_TOML);
    process.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
  });

  afterEach(() => {
    delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
    rmSync(dir, { recursive: true, force: true });
  });

  async function add(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runWorkerAdd(["--workspace", configPath, "--title", "Task", ...args], {
      log: (message) => out.push(message),
      error: (message) => err.push(message),
    });
    return { code, out, err };
  }

  function storedTeam(): string | undefined {
    const store = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      return store.getByTaskKey("local-task")?.team;
    } finally {
      store.close();
    }
  }

  test("parses --team and rejects it alongside --resume", () => {
    expect(parseWorkerAddArgs(["--title", "x", "--team", "web-a"])).toMatchObject({
      kind: "ok",
      options: { team: "web-a" },
    });
    expect(parseWorkerAddArgs(["--resume", "local-x", "--team", "web-a"]).kind).toBe("error");
  });

  test("--help lists --team", async () => {
    const out: string[] = [];
    await runWorkerAdd(["--help"], { log: (message) => out.push(message) });
    expect(out.join("\n")).toContain("--team <name>");
  });

  test("one fixed team: enqueues without --team and names the team's credentials", async () => {
    const result = await add(["--repo", "backend"]);
    expect(result.code).toBe(0);
    expect(result.out.join("\n")).toContain('Credentials: team "personal"');
    // Resolved by the worker per run, so nothing is pinned on the row.
    expect(storedTeam()).toBeUndefined();
  });

  test("two fixed teams without --team fail at enqueue with the team names", async () => {
    const result = await add(["--repo", "web"]);
    expect(result.code).toBe(1);
    const message = result.err.join("\n");
    expect(message).toContain('Repo "web" is the fixed repo of several teams (web-a, web-b)');
    expect(message).toContain("--team <name>");
    expect(existsSync(workspaceDbPath(dir))).toBe(false);
  });

  test("--team picks one of several fixed teams and is stored on the task", async () => {
    const result = await add(["--repo", "web", "--team", "web-b"]);
    expect(result.code).toBe(0);
    expect(storedTeam()).toBe("web-b");
  });

  test("an unknown --team fails at enqueue", async () => {
    const result = await add(["--repo", "backend", "--team", "nope"]);
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain('Unknown team "nope"; valid teams: personal');
  });
});
