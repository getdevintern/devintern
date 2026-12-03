import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import { cancelTaskAction } from "../src/lib/workspace/cancel-task";
import type { RepoConfig } from "../src/lib/workspace/config";
import { RepoManager } from "../src/lib/workspace/repo-manager";
import { collectInjectedTaskDetails } from "../src/lib/workspace/task-show";
import type { InjectedTaskDetails } from "../src/lib/workspace/task-show";
import { runWorkerTaskCommand } from "../src/lib/workspace/task-command";
import { parseDashboardTaskPatch, updateInjectedTask } from "../src/lib/workspace/task-update";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";

const WORKSPACE_TOML = `[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "injected-task-actions-"));
  writeFileSync(workspaceConfigPath(dir), WORKSPACE_TOML);
  dbPath = workspaceDbPath(dir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function withStore<T>(fn: (store: InjectedTaskStore) => T): T {
  const store = new InjectedTaskStore(dbPath);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function seed(taskKey: string, body = "Original brief") {
  const taskFile = join(dir, `${taskKey}.md`);
  writeFileSync(taskFile, "prompt");
  return withStore(
    (store) =>
      store.enqueue({
        taskKey,
        repo: "backend",
        title: `Title of ${taskKey}`,
        body,
        taskFile,
      }).task,
  );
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
    },
  };
}

async function updateCli(taskKey: string, ...args: string[]) {
  const cap = capture();
  const code = await runWorkerTaskCommand(
    ["update", taskKey, "--workspace", workspaceConfigPath(dir), ...args],
    cap.options,
  );
  return { code, ...cap };
}

describe("InjectedTaskStore.updatePending", () => {
  test("edits a pending row and records the previous values", () => {
    seed("local-a");
    const report = withStore((store) =>
      store.updatePending("local-a", {
        title: "New title",
        body: "New brief",
        actor: "cli",
        now: 5_000,
      }),
    );
    expect(report.outcome).toBe("updated");
    expect(report.task).toMatchObject({
      title: "New title",
      body: "New brief",
      editCount: 1,
      lastEditedBy: "cli",
      lastEditedAt: 5_000,
    });
    const edits = withStore((store) => store.listEdits("local-a"));
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({
      actor: "cli",
      editedAt: 5_000,
      previousTitle: "Title of local-a",
      previousBody: "Original brief",
    });
  });

  test("a claim that wins the race reports claimed_elsewhere and saves nothing", () => {
    seed("local-a");
    withStore((store) => {
      store.claimNext();
      const report = store.updatePending("local-a", { title: "Too late", actor: "cli" });
      expect(report.outcome).toBe("claimed_elsewhere");
      expect(store.getByTaskKey("local-a")).toMatchObject({
        status: "running",
        title: "Title of local-a",
        editCount: 0,
      });
      expect(store.listEdits("local-a")).toHaveLength(0);
    });
  });

  test("a second update re-reads the row's revision (compare-and-set succeeds)", () => {
    seed("local-a");
    withStore((store) => {
      expect(store.updatePending("local-a", { title: "One", actor: "cli" }).outcome).toBe(
        "updated",
      );
      expect(store.updatePending("local-a", { title: "Two", actor: "cli" }).outcome).toBe(
        "updated",
      );
      expect(store.getByTaskKey("local-a")).toMatchObject({ title: "Two", editCount: 2 });
    });
  });

  test("settled rows report already_finished", () => {
    seed("local-a");
    withStore((store) => {
      const claimed = store.claimNext()!;
      store.finish(claimed.id, "done");
      const report = store.updatePending("local-a", { title: "No", actor: "cli" });
      expect(report.outcome).toBe("already_finished");
      expect(report.task?.status).toBe("done");
    });
  });
});

describe("edit history retention", () => {
  test("pruning a settled row also drops its edit trail", () => {
    seed("local-a");
    withStore((store) => {
      store.updatePending("local-a", { title: "Changed", actor: "cli" });
      const claimed = store.claimNext()!;
      store.finish(claimed.id, "done");
      expect(store.listEdits("local-a")).toHaveLength(1);
      expect(store.pruneSettled(0, Date.now() + 1_000)).toBe(1);
      expect(store.listEdits("local-a")).toEqual([]);
    });
  });
});

describe("worker task update", () => {
  test("re-evaluates dependency state when a dependency is added and removed", () => {
    seed("local-dep");
    seed("local-a");
    const added = withStore((store) =>
      updateInjectedTask(store, "local-a", { addAfter: ["local-dep"] }, { actor: "cli" }),
    );
    expect(added.outcome).toBe("updated");
    expect(added.task).toMatchObject({
      dependsOn: ["local-dep"],
      dependencyMode: "merged",
      dependencyState: "waiting",
    });
    expect(added.task?.dependencyReason).toContain("local-dep");

    const removed = withStore((store) =>
      updateInjectedTask(store, "local-a", { removeAfter: ["local-dep"] }, { actor: "cli" }),
    );
    expect(removed.task?.dependsOn).toEqual([]);
    expect(removed.task?.dependencyState).toBeUndefined();
  });

  test("rejects a dependency cycle and a self-dependency", () => {
    seed("local-a");
    seed("local-b");
    withStore((store) =>
      updateInjectedTask(store, "local-b", { addAfter: ["local-a"] }, { actor: "cli" }),
    );
    expect(() =>
      withStore((store) =>
        updateInjectedTask(store, "local-a", { addAfter: ["local-b"] }, { actor: "cli" }),
      ),
    ).toThrow(/dependency cycle/);
    expect(() =>
      withStore((store) =>
        updateInjectedTask(store, "local-a", { addAfter: ["local-a"] }, { actor: "cli" }),
      ),
    ).toThrow(/cannot depend on itself/);
  });

  test("an edit computed from a stale revision fails with changed and saves nothing", () => {
    seed("local-a");
    // Someone else edits the task after this caller loaded it at revision 0.
    withStore((store) =>
      updateInjectedTask(store, "local-a", { title: "Newer title" }, { actor: "dashboard" }),
    );
    const stale = withStore((store) =>
      updateInjectedTask(
        store,
        "local-a",
        { title: "Stale title" },
        { actor: "cli", expectedEditCount: 0 },
      ),
    );
    expect(stale.outcome).toBe("changed");
    expect(stale.message).toContain("retry");
    const row = withStore((store) => store.getByTaskKey("local-a"))!;
    expect(row.title).toBe("Newer title");
    expect(row.editCount).toBe(1);
  });

  test("validation runs under the write lock, so concurrent edits cannot form a cycle", () => {
    seed("local-a");
    seed("local-b");
    const store = new InjectedTaskStore(dbPath);
    const other = new Database(dbPath);
    other.run("PRAGMA busy_timeout = 0");
    let concurrentWrite: unknown;
    const original = store.dependenciesOf.bind(store);
    // While local-a's cycle check reads the graph, another process tries to
    // make local-b depend on local-a.
    store.dependenciesOf = (key: string) => {
      if (concurrentWrite === undefined) {
        try {
          other.run(
            `UPDATE injected_tasks SET depends_on = '["local-a"]', edit_count = edit_count + 1
             WHERE task_key = 'local-b'`,
          );
          concurrentWrite = "committed";
        } catch (error) {
          concurrentWrite = error;
        }
      }
      return original(key);
    };
    try {
      const report = updateInjectedTask(
        store,
        "local-a",
        { addAfter: ["local-b"] },
        { actor: "cli" },
      );
      expect(report.outcome).toBe("updated");
      expect(String(concurrentWrite)).toMatch(/locked|busy/i);
      expect(store.getByTaskKey("local-b")!.dependsOn).toEqual([]);
    } finally {
      other.close();
      store.close();
    }
    // The other edit, retried through the same path, now sees the edge.
    expect(() =>
      withStore((store) =>
        updateInjectedTask(store, "local-b", { addAfter: ["local-a"] }, { actor: "cli" }),
      ),
    ).toThrow(/dependency cycle/);
  });

  test("rejects an unknown dependency and a body over the limit", () => {
    seed("local-a");
    expect(() =>
      withStore((store) =>
        updateInjectedTask(store, "local-a", { addAfter: ["local-nope"] }, { actor: "cli" }),
      ),
    ).toThrow(/unknown dependency/);
    expect(() =>
      withStore((store) =>
        updateInjectedTask(store, "local-a", { body: "x".repeat(20_001) }, { actor: "cli" }),
      ),
    ).toThrow(/too large/);
  });

  test("rejects a dependency in an automations-only workspace like worker add", async () => {
    seed("local-dep");
    seed("local-a");
    writeFileSync(
      workspaceConfigPath(dir),
      `[workspace]\nmode = "automations_only"\n\n[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "backend"\nremote = "git@github.com:acme/backend.git"\n`,
    );
    const result = await updateCli("local-a", "--after", "local-dep", "--json");
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("cannot depend on local-dep");
    expect(result.err.join("\n")).toContain('"automations_only" opens none');
    expect(withStore((store) => store.getByTaskKey("local-a"))!.dependsOn).toEqual([]);
  });

  test("a dependency mode without a dependency warns instead of failing", async () => {
    seed("local-a");
    const direct = withStore((store) =>
      updateInjectedTask(store, "local-a", { dependencyMode: "stacked" }, { actor: "cli" }),
    );
    expect(direct.outcome).toBe("updated");
    expect(direct.warning).toContain("--stack has no effect");
    expect(direct.task?.dependencyMode).toBeUndefined();

    const result = await updateCli("local-a", "--stack", "--json");
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.err.join("\n")).toContain("--stack has no effect");
    expect(JSON.parse(result.out[0]!)).toMatchObject({
      outcome: "updated",
      warning: expect.stringContaining("--stack has no effect"),
    });
  });

  test("CLI updates title, body, dependencies, and pins a harness", async () => {
    seed("local-dep");
    seed("local-a");
    const result = await updateCli(
      "local-a",
      "--title",
      "Refined",
      "--body",
      "A better brief",
      "--after",
      "local-dep",
      "--harness",
      "claude-code",
      "--json",
    );
    expect(result.code, result.err.join("\n")).toBe(0);
    const body = JSON.parse(result.out[0]!) as {
      outcome: string;
      editCount: number;
      dependsOn: string[];
      dependencyState: string;
      agent: { harness: string };
    };
    expect(body).toMatchObject({
      outcome: "updated",
      editCount: 1,
      dependsOn: ["local-dep"],
      dependencyState: "waiting",
      agent: { harness: "claude-code" },
    });
    expect(withStore((store) => store.getByTaskKey("local-a"))).toMatchObject({
      title: "Refined",
      body: "A better brief",
      agent: { harness: "claude-code" },
    });
  });

  test("CLI refuses a running row with a clear state message", async () => {
    seed("local-a");
    withStore((store) => store.claimNext());
    const result = await updateCli("local-a", "--title", "No");
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("claimed by the worker");
  });

  test("dashboard PATCH fields parse like the CLI", () => {
    const parsed = parseDashboardTaskPatch({
      title: "New",
      after: ["local-dep"],
      removeAfter: [],
      dependencyMode: "stacked",
      harness: "claude-code",
      effort: "high",
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.fields).toMatchObject({
        title: "New",
        addAfter: ["local-dep"],
        dependencyMode: "stacked",
        agent: { harness: "claude-code", effort: "high" },
      });
    }
    expect(parseDashboardTaskPatch({ dependencyMode: "nope" }).ok).toBe(false);
    expect(parseDashboardTaskPatch({ effort: "extreme" }).ok).toBe(false);
  });
});

describe("worker task show", () => {
  async function show(taskKey: string) {
    const cap = capture();
    const code = await runWorkerTaskCommand(
      ["show", taskKey, "--json", "--workspace", workspaceConfigPath(dir)],
      cap.options,
    );
    return {
      code,
      ...cap,
      body: cap.out[0] ? (JSON.parse(cap.out[0]) as InjectedTaskDetails) : undefined,
    };
  }

  test("prints the full body, edit history, dependencies, agent, and resumable reason", async () => {
    seed("local-dep");
    const longBody = `${"line\n".repeat(500)}end`;
    seed("local-a", longBody);
    withStore((store) =>
      updateInjectedTask(
        store,
        "local-a",
        { addAfter: ["local-dep"], agent: { harness: "claude-code" } },
        { actor: "cli" },
      ),
    );
    const result = await show("local-a");
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.body).toMatchObject({
      taskKey: "local-a",
      body: longBody,
      editCount: 1,
      agent: { harness: "claude-code" },
      resumable: false,
      resumableReason: "task is pending",
    });
    expect(result.body?.edits).toHaveLength(1);
    expect(result.body?.edits[0]?.previousBody).toBe(longBody);
    expect(result.body?.dependsOn).toEqual([
      expect.objectContaining({ key: "local-dep", state: "pending" }),
    ]);
  });

  test("a settled task carries the result of its latest run", async () => {
    seed("local-done");
    withStore((store) => {
      const claimed = store.claimNext()!;
      const runs = new RunStore(dbPath);
      try {
        const runId = runs.createRun({
          origin: "local",
          tracker: "local",
          repo: "backend",
          taskKey: "local-done",
          branch: "feature/local-done",
        });
        runs.setRunPr(runId, { url: "https://github.com/acme/backend/pull/5", prNumber: 5 });
        runs.finishRun(runId, "succeeded");
      } finally {
        runs.close();
      }
      store.finish(claimed.id, "done");
    });
    const result = await show("local-done");
    expect(result.code, result.err.join("\n")).toBe(0);
    expect(result.body?.result).toMatchObject({
      outcome: "pr_opened",
      prUrl: "https://github.com/acme/backend/pull/5",
      prNumber: 5,
      branch: "feature/local-done",
      verification: [],
    });

    const pending = await show("local-done-missing");
    expect(pending.code).toBe(1);
  });

  test("a pending task has no result", async () => {
    seed("local-waiting");
    const result = await show("local-waiting");
    expect(result.body).not.toHaveProperty("result");
  });

  test("unknown keys exit non-zero", async () => {
    const result = await show("local-nope");
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("No ad-hoc task");
  });
});

describe("resumable after a running cancellation", () => {
  function git(cwd: string, command: string): string {
    return execSync(`git ${command}`, { cwd, encoding: "utf8" }).trim();
  }

  test("a preserved branch with commits is resumable", async () => {
    const origin = join(dir, "origin");
    mkdirSync(origin, { recursive: true });
    git(origin, "init -b main");
    git(origin, 'config user.name "Fixture User"');
    git(origin, 'config user.email "fixture@example.com"');
    writeFileSync(join(origin, "README.md"), "# Fixture\n");
    git(origin, "add .");
    git(origin, 'commit -m "Initial commit"');

    const repo: RepoConfig = {
      name: "backend",
      remote: `file://${origin}`,
      defaultBranch: "main",
      env: {},
    };
    const manager = new RepoManager(dir);
    await manager.ensureBareClone(repo);
    const worktree = await manager.createTaskWorktree(repo, "local-a");
    git(worktree, "checkout -b feature/local-a");
    git(worktree, 'config user.name "Fixture User"');
    git(worktree, 'config user.email "fixture@example.com"');
    writeFileSync(join(worktree, "work.txt"), "landed work\n");
    git(worktree, "add .");
    git(worktree, 'commit -m "landed work"');

    seed("local-a");
    withStore((store) => {
      store.claimNext();
    });
    const runs = new RunStore(dbPath);
    const runId = runs.createRun({
      origin: "local",
      tracker: "local",
      repo: "backend",
      taskKey: "local-a",
    });
    runs.setRunBranch(runId, "feature/local-a");
    const store = new InjectedTaskStore(dbPath);
    try {
      const report = await cancelTaskAction({
        store,
        workspaceDir: dir,
        taskKey: "local-a",
        actor: "cli",
        waitMs: 5_000,
      });
      expect(report.outcome).toBe("cancelled");
      expect(runs.getRun(runId)).toMatchObject({
        status: "abandoned",
        branch: "feature/local-a",
      });

      const details = await collectInjectedTaskDetails(store, dir, "local-a");
      expect(details?.status).toBe("cancelled");
      expect(details?.resumable).toBe(true);
      expect(details?.resumableReason).toContain("feature/local-a");
    } finally {
      store.close();
      runs.close();
    }
  });
});
