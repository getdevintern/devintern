import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { startDashboardServer } from "../src/dashboard-server";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

const BRIEF =
  "## Goal\nAdd retries to the checkout client.\n\nKeep the change inside the checkout module and " +
  "follow the existing error handling style. Add tests next to the code you change and keep the " +
  "diff small enough that a reviewer can read it in one sitting without context from this chat.\n\n" +
  "## Acceptance\n- covered by a test\n";

let dir: string;
let server: ReturnType<typeof startDashboardServer>;
let base: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dashboard-plans-"));
  writeFileSync(workspaceConfigPath(dir), WORKSPACE_TOML);
  server = startDashboardServer({
    port: 0,
    dbPath: join(dir, "runs.db"),
    workingDir: dir,
    workspaceDir: dir,
    logDirs: [],
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

function proposed(): string {
  const outcome = proposePlan(
    dir,
    {
      title: "Retries",
      goal: "Retry checkout",
      contract: "Use RetryPolicy.",
      tasks: [
        { localId: "a", title: "First", brief: BRIEF, repo: "backend" },
        { localId: "b", title: "Second", brief: BRIEF, repo: "backend", dependsOn: ["a"] },
      ],
    },
    "cli",
  );
  if (!outcome.ok) throw new Error(outcome.errors.join("; "));
  return outcome.plan.id;
}

const post = (path: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify(body ?? {}),
  });

describe("plan routes", () => {
  test("lists and reads plans", async () => {
    expect(await (await fetch(`${base}/api/plans`)).json()).toEqual({ plans: [] });
    const id = proposed();
    const list = (await (await fetch(`${base}/api/plans`)).json()) as { plans: { id: string }[] };
    expect(list.plans.map((plan) => plan.id)).toEqual([id]);
    const detail = await fetch(`${base}/api/plans/${id}`);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ id, status: "draft", tasks: [{}, {}] });
    expect((await fetch(`${base}/api/plans/plan_abc123`)).status).toBe(404);
    expect((await fetch(`${base}/api/plans?status=bogus`)).status).toBe(400);
  });

  test("enqueues once, then reports it already enqueued", async () => {
    const id = proposed();
    const first = await post(`/api/plans/${id}/enqueue`);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: "active", alreadyEnqueued: false });
    const second = await post(`/api/plans/${id}/enqueue`);
    expect(await second.json()).toMatchObject({ alreadyEnqueued: true });
    const store = new InjectedTaskStore(workspaceDbPath(dir));
    try {
      expect(store.list()).toHaveLength(2);
    } finally {
      store.close();
    }
    const detail = (await (await fetch(`${base}/api/plans/${id}`)).json()) as {
      tasks: { status: string }[];
    };
    expect(detail.tasks.map((task) => task.status)).toEqual(["pending", "pending"]);
  });

  test("cancels a plan and refuses to enqueue a cancelled one", async () => {
    const id = proposed();
    const cancelled = await post(`/api/plans/${id}/cancel`, { reason: "changed my mind" });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ status: "cancelled", alreadyCancelled: false });
    expect((await post(`/api/plans/${id}/enqueue`)).status).toBe(409);
    expect((await post("/api/plans/plan_abc123/cancel")).status).toBe(404);
  });
});
