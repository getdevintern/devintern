import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DashboardData } from "../src/lib/observability/dashboard-api";
import { handleClearHarnessLimit } from "../src/lib/observability/dashboard-harness";
import {
  handleGetTask,
  handleResumeTask,
  handleUpdateTask,
} from "../src/lib/observability/dashboard-tasks";
import type { InjectedTaskDetails } from "../src/lib/workspace/task-show";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";

const WORKSPACE_TOML = `[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`;

let dir: string;
let dbPath: string;
let data: DashboardData;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dashboard-task-actions-"));
  writeFileSync(workspaceConfigPath(dir), WORKSPACE_TOML);
  dbPath = workspaceDbPath(dir);
  data = new DashboardData({ dbPath, workingDir: dir, workspaceDir: dir, logDirs: [] });
});

afterEach(() => {
  data.close();
  rmSync(dir, { recursive: true, force: true });
});

function seed(taskKey: string, body = "Brief", repo = "backend") {
  const taskFile = join(dir, `${taskKey}.md`);
  writeFileSync(taskFile, "prompt");
  const store = new InjectedTaskStore(dbPath);
  try {
    return store.enqueue({
      taskKey,
      repo,
      title: `Title of ${taskKey}`,
      body,
      taskFile,
    }).task;
  } finally {
    store.close();
  }
}

describe("PATCH /api/tasks/:key", () => {
  test("updates a pending task and re-evaluates dependencies", () => {
    seed("local-dep");
    seed("local-a");
    const response = handleUpdateTask(data, "local-a", {
      title: "Refined",
      after: ["local-dep"],
      dependencyMode: "merged",
      harness: "claude-code",
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      taskKey: "local-a",
      outcome: "updated",
      editCount: 1,
      dependsOn: ["local-dep"],
      dependencyState: "waiting",
    });
  });

  test("accepts a dependency in another repo and removes it again", () => {
    seed("local-web-dep", "Brief", "web");
    seed("local-a");
    const added = handleUpdateTask(data, "local-a", { after: ["local-web-dep"] });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      outcome: "updated",
      dependsOn: ["local-web-dep"],
      dependencyState: "waiting",
    });
    expect((added.body as { dependencyReason?: string }).dependencyReason).toContain(
      "web:local-web-dep",
    );

    const removed = handleUpdateTask(data, "local-a", { removeAfter: ["local-web-dep"] });
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ outcome: "updated" });
    const store = new InjectedTaskStore(dbPath);
    try {
      expect(store.getByTaskKey("local-a")?.dependsOn ?? []).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("validates input and refuses a claimed row", () => {
    seed("local-a");
    const store = new InjectedTaskStore(dbPath);
    try {
      store.claimNext();
    } finally {
      store.close();
    }
    const claimed = handleUpdateTask(data, "local-a", { title: "Late" });
    expect(claimed.status).toBe(409);
    expect((claimed.body as { outcome: string }).outcome).toBe("claimed_elsewhere");

    expect(handleUpdateTask(data, "local-a", { dependencyMode: "nope" }).status).toBe(400);
    expect(handleUpdateTask(data, "local-a", { effort: "extreme" }).status).toBe(400);
    expect(handleUpdateTask(data, "local-missing", { title: "x" }).status).toBe(404);
  });
});

describe("GET /api/tasks/:key", () => {
  test("returns the full body, edit history, and resumable flag", async () => {
    const body = `${"detail\n".repeat(1_000)}end`;
    seed("local-a", body);
    const updated = handleUpdateTask(data, "local-a", { title: "New title" });
    expect(updated.status).toBe(200);
    const response = await handleGetTask(data, "local-a");
    expect(response.status).toBe(200);
    const details = response.body as InjectedTaskDetails;
    expect(details).toMatchObject({
      taskKey: "local-a",
      body,
      editCount: 1,
      resumable: false,
    });
    expect(details.edits[0]?.previousTitle).toBe("Title of local-a");
    expect((await handleGetTask(data, "local-missing")).status).toBe(404);
  });

  test("treats a legacy database without the edit-history table as an empty history", async () => {
    seed("local-old");
    const raw = new Database(dbPath);
    try {
      raw.run("DROP TABLE IF EXISTS injected_task_edits");
    } finally {
      raw.close();
    }
    // A fresh DashboardData so its read-only store is not already cached.
    const legacy = new DashboardData({
      dbPath,
      workingDir: dir,
      workspaceDir: dir,
      logDirs: [],
    });
    try {
      const response = await handleGetTask(legacy, "local-old");
      expect(response.status).toBe(200);
      const details = response.body as InjectedTaskDetails;
      expect(details.taskKey).toBe("local-old");
      expect(details.edits).toEqual([]);
      expect(details.editCount).toBe(0);
    } finally {
      legacy.close();
    }
  });
});

describe("POST /api/harnesses/:name/clear-limit", () => {
  test("clears the persisted window without a worker", async () => {
    const queue = new WebhookQueue({ dbPath });
    try {
      queue.setRateLimit("codex", Date.now() + 60_000);
      const response = await handleClearHarnessLimit(data, "codex", undefined);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        harness: "codex",
        cleared: true,
        workerRunning: false,
      });
      expect(queue.getAllRateLimits().codex).toBeUndefined();
    } finally {
      queue.close();
    }
  });

  test("validates the harness and --until", async () => {
    expect((await handleClearHarnessLimit(data, "not-a-harness", undefined)).status).toBe(400);
    expect((await handleClearHarnessLimit(data, "codex", { until: "soon" })).status).toBe(400);
  });
});

describe("POST /api/tasks/:key/resume", () => {
  test("re-queues a settled task so the worker resumes its branch", () => {
    seed("local-a");
    const store = new InjectedTaskStore(dbPath);
    try {
      const claimed = store.claimNext()!;
      store.finish(claimed.id, "done");
    } finally {
      store.close();
    }
    const response = handleResumeTask(data, "local-a", "dashboard:local");
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ taskKey: "local-a", status: "pending" });
    const check = new InjectedTaskStore(dbPath);
    try {
      expect(check.getByTaskKey("local-a")!.status).toBe("pending");
    } finally {
      check.close();
    }
    expect(handleResumeTask(data, "local-missing", "dashboard:local").status).toBe(404);
  });

  test("refuses a task cancelled before it ran, like `worker add --resume`", () => {
    seed("local-a");
    const store = new InjectedTaskStore(dbPath);
    try {
      store.cancel("local-a", { actor: "cli", reason: "wrong repo" });
    } finally {
      store.close();
    }
    const response = handleResumeTask(data, "local-a", "dashboard:local");
    expect(response.status).toBe(409);
    expect((response.body as { error: string }).error).toContain("cancelled before it ran");
    const check = new InjectedTaskStore(dbPath);
    try {
      expect(check.getByTaskKey("local-a")!.status).toBe("cancelled");
    } finally {
      check.close();
    }
  });
});
