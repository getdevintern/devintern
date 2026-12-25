/** `work_spawned` rollups follow the PRs of delegated tasks after their runs settled. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { NotificationDispatcher } from "../src/lib/notifications/delivery/dispatcher";
import { sweepNotifications } from "../src/lib/notifications/maintenance";
import { listNotifications } from "../src/lib/notifications/store";
import type { Notification } from "../src/lib/notifications/types";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RUN_ID_ENV } from "../src/lib/state/run-outputs";
import { RunStore } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";

const REPO = "acme/web";
const DAY_MS = 24 * 60 * 60 * 1000;
const prUrl = (number: number) => `https://github.com/${REPO}/pull/${number}`;

let dir: string;
let dbPath: string;
let runs: RunStore;
let state: WorkerState;
let db: Database;
let inheritedRunId: string | undefined;

beforeEach(() => {
  inheritedRunId = process.env[RUN_ID_ENV];
  delete process.env[RUN_ID_ENV];
  dir = mkdtempSync(join(tmpdir(), "work-spawned-refresh-"));
  dbPath = join(dir, "queue.db");
  runs = new RunStore(dbPath);
  state = new WorkerState(dbPath);
  db = new Database(dbPath);
});

afterEach(() => {
  if (inheritedRunId === undefined) delete process.env[RUN_ID_ENV];
  else process.env[RUN_ID_ENV] = inheritedRunId;
  db.close();
  state.close();
  runs.close();
  rmSync(dir, { recursive: true, force: true });
});

function rollup(parent: number): Notification {
  const row = listNotifications(db, { kind: "work_spawned", limit: 200 }).notifications.find(
    (notification) => notification.runId === parent,
  );
  if (!row) throw new Error(`no rollup for run ${parent}`);
  return row;
}

/** A settled parent that delegated one task per PR, each finished with that PR. */
function delegated(prs: number[], options: { register?: boolean } = {}): number {
  const parent = runs.createRun({ origin: "scheduled", automationId: "dashboard-scout" });
  const injected = new InjectedTaskStore(dbPath);
  try {
    for (const pr of prs) {
      injected.enqueue({
        taskKey: `local-${pr}`,
        repo: "web",
        title: `Task ${pr}`,
        body: "",
        taskFile: join(dir, `${pr}.md`),
        parentRunId: parent,
      });
    }
  } finally {
    injected.close();
  }
  runs.finishRun(parent, "succeeded");
  for (const pr of prs) {
    if (options.register !== false) {
      state.recordAgentPr({ repo: REPO, prNumber: pr, taskKey: `local-${pr}` });
    }
    const child = runs.createRun({
      origin: "local",
      taskKey: `local-${pr}`,
      prNumber: pr,
      prUrl: prUrl(pr),
    });
    runs.finishRun(child, "succeeded");
  }
  return parent;
}

/** Backdate the row, mark it read, and optionally give it the text older versions left behind. */
function settleRow(parent: number, body?: string): Notification {
  db.run(
    "UPDATE notifications SET read_at = 1000, updated_at = updated_at - 60000, body = COALESCE(?, body) WHERE id = ?",
    [body ?? null, rollup(parent).id],
  );
  return rollup(parent);
}

describe("refresh when a delegated task's PR closes", () => {
  test("tells merged, open, and closed PRs apart without resurfacing the row", () => {
    const parent = delegated([1, 2, 3, 4]);
    const before = settleRow(parent);
    expect(before.body).toBe("4/4 finished: 4 PRs open");

    state.markAgentPrClosed(REPO, 1, "merged");
    expect(rollup(parent)).toEqual({ ...before, body: "4/4 finished: 1 PR merged, 3 PRs open" });
    state.markAgentPrClosed(REPO, 2, "merged");
    state.markAgentPrClosed(REPO, 3, "closed");
    expect(rollup(parent)).toEqual({
      ...before,
      body: "4/4 finished: 2 PRs merged, 1 PR open, 1 PR closed without merging",
    });
  });

  test("a close with no recorded reason does not claim the PR was unmerged", () => {
    const parent = delegated([1]);
    state.markAgentPrClosed(REPO, 1);
    expect(rollup(parent).body).toBe("1/1 finished: 1 PR closed");
    // The reconciler learns the reason later, without close side effects.
    state.recordAgentPrCloseReason(REPO, 1, "merged");
    sweepNotifications(dbPath, DAY_MS);
    expect(rollup(parent).body).toBe("1/1 finished: 1 PR merged");
  });

  test("a merge request on another host refreshes too", () => {
    const parent = delegated([1], { register: false });
    const change = {
      provider: "gitlab" as const,
      instanceUrl: "https://gitlab.test",
      projectPath: REPO,
      number: 1,
      webUrl: prUrl(1),
    };
    state.recordAgentChangeRequest(change);
    state.markAgentChangeRequestClosed(change, "merged");
    expect(rollup(parent).body).toBe("1/1 finished: 1 PR merged");
  });

  test("only the parent that delegated the task changes", () => {
    const owner = delegated([1]);
    const other = delegated([2]);
    // A stale text on the other row proves it was not touched.
    const otherBefore = settleRow(other, "untouched");
    state.markAgentPrClosed(REPO, 1, "merged");
    expect(rollup(owner).body).toBe("1/1 finished: 1 PR merged");
    expect(rollup(other)).toEqual(otherBefore);
  });

  test("a PR the registry does not know keeps the open wording", () => {
    const parent = delegated([1], { register: false });
    expect(rollup(parent).body).toBe("1/1 finished: 1 PR open");
    sweepNotifications(dbPath, DAY_MS);
    expect(rollup(parent).body).toBe("1/1 finished: 1 PR open");
  });

  test("a refresh is not delivered to channels", async () => {
    let clock = Date.now() - 1_000;
    const events: unknown[] = [];
    const config = parseWorkspaceConfig(`
[defaults]
tracker = "jira"
task_query = "labels = devintern"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[notifications.webhook]
url = "https://hooks.test/x"
min_severity = "normal"
rate_limit_minutes = 0
`);
    const dispatcher = new NotificationDispatcher(db, {
      config: () => config,
      now: () => clock,
      deps: {
        env: {},
        fetch: async (_url, init) => {
          events.push((JSON.parse(String(init.body)) as { event: unknown }).event);
          return new Response("ok");
        },
        platform: "linux",
        which: () => null,
        run: async () => ({ exitCode: 0, stderr: "" }),
        sleep: async () => {},
        retryDelaysMs: [],
      },
    });
    await dispatcher.tick();
    delegated([1]);
    clock = Date.now() + 1_000;
    await dispatcher.tick();
    // The rollup and the "Opened acme/web#1" row.
    expect(events).toEqual(["created", "created"]);

    state.markAgentPrClosed(REPO, 1, "merged");
    clock += 60_000;
    expect(await dispatcher.tick()).toMatchObject({ sent: 0, failed: 0 });
    expect(events).toHaveLength(2);
  });

  test("a failed refresh does not fail closing the PR", () => {
    delegated([1]);
    db.run(
      `CREATE TRIGGER refuse BEFORE UPDATE ON notifications
       BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    expect(() => state.markAgentPrClosed(REPO, 1, "merged")).not.toThrow();
    expect(state.listOpenAgentPrs()).toEqual([]);
  });
});

describe("maintenance sweep", () => {
  test("corrects rows written before rollups followed their PRs", () => {
    const parent = delegated([1, 2]);
    state.markAgentPrClosed(REPO, 1, "merged");
    state.markAgentPrClosed(REPO, 2, "closed");
    const stale = settleRow(parent, "2/2 finished: 2 PRs open");

    sweepNotifications(dbPath, DAY_MS);
    expect(rollup(parent)).toEqual({
      ...stale,
      body: "2/2 finished: 1 PR merged, 1 PR closed without merging",
    });
  });

  test("leaves a row alone when its delegated tasks are no longer on record", () => {
    const parent = delegated([1, 2]);
    state.markAgentPrClosed(REPO, 1, "merged");
    const before = settleRow(parent, "2/2 finished: 2 PRs open");
    db.run("DELETE FROM injected_tasks WHERE task_key = 'local-2'");
    sweepNotifications(dbPath, DAY_MS);
    expect(rollup(parent)).toEqual(before);
  });
});
