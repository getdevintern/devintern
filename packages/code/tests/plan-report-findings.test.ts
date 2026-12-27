/** When the final report lists a task's conformance findings as unresolved. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { buildPlanReport } from "../src/lib/plans/plan-report";
import { readPlanView } from "../src/lib/plans/plan-view";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { PlanStore } from "../src/lib/state/plans";
import { RunStore } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { workspaceDbPath } from "../src/lib/workspace/paths";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

const BRIEF =
  "## Goal\nAdd retries.\n\nChange only the files named here and keep the public API stable. " +
  "Write the code in small commits and keep the existing style of the surrounding module. " +
  "Do not touch unrelated modules, configuration, or generated files in this change.\n\n" +
  "## Acceptance\n- covered by a test\n";

/** Every event is recorded in the same millisecond, so only their order counts. */
const NOW = 1_800_000_000_000;
const PR = { api: 1, "fix-1": 2, "fix-2": 3 };
type LocalId = keyof typeof PR;
const IDS = Object.keys(PR) as LocalId[];

let dir: string;
let planId: string;
let keys: Record<string, string>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-report-findings-"));
  writeFileSync(join(dir, "workspace.toml"), WORKSPACE_TOML);
  const proposed = proposePlan(
    dir,
    {
      title: "Retries",
      goal: "Retry checkout",
      contract: "Use RetryPolicy.",
      tasks: IDS.map((localId) => ({ localId, title: localId, brief: BRIEF, repo: "backend" })),
    },
    "cli",
  );
  if (!proposed.ok) throw new Error(proposed.errors.join("; "));
  planId = proposed.plan.id;
  const enqueued = enqueuePlan({ workspaceDir: dir, planId, actor: "cli" });
  if (!enqueued.ok) throw new Error(enqueued.error);
  keys = Object.fromEntries(enqueued.tasks.map((task) => [task.localId, task.taskKey]));
  finish("api");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function event(kind: string, detail: Record<string, unknown>): void {
  const plans = new PlanStore(workspaceDbPath(dir));
  plans.appendEvent(planId, kind, "test", detail, NOW);
  plans.close();
}

function review(localId: LocalId, verdict: "conforms" | "gaps" | "violates_contract"): void {
  const status = { conforms: "met", gaps: "missing", violates_contract: "deviates" }[verdict];
  const items = [{ requirement: "uses RetryPolicy", status, evidence: "src/retry.ts" }];
  event("conformance_verdict", { taskKey: keys[localId], verdict, items });
}

const addFix = (localId: LocalId, fixes: LocalId[]) =>
  event("supervisor_add_task", { taskKey: keys[localId], localId, fixes, reason: "needed" });

const accept = (localId: LocalId, kind = "supervisor_accept_verdict") =>
  event(kind, { taskKey: keys[localId], localId });

/** Settle a task; a `done` one opened its pull request. */
function finish(localId: LocalId, status: "done" | "failed" | "cancelled" = "done"): void {
  const queue = new InjectedTaskStore(workspaceDbPath(dir));
  const runs = new RunStore(workspaceDbPath(dir));
  try {
    const row = queue.getByTaskKey(keys[localId]!)!;
    if (status === "cancelled") {
      queue.cancel(row.taskKey, { actor: "cli" });
      return;
    }
    const others = Object.values(keys).filter((key) => key !== row.taskKey);
    expect(queue.claimNext(others.map((key) => queue.getByTaskKey(key)!.id))?.id).toBe(row.id);
    const id = runs.createRun({
      origin: "local",
      tracker: "local",
      taskKey: row.taskKey,
      repo: row.repo,
    });
    if (status === "done") {
      const prNumber = PR[localId];
      runs.setRunPr(id, { url: `https://github.com/acme/backend/pull/${prNumber}`, prNumber });
    }
    runs.finishRun(id, status === "done" ? "succeeded" : "failed");
    queue.finish(row.id, status);
  } finally {
    queue.close();
    runs.close();
  }
}

function closePr(localId: LocalId, how: "merged" | "closed"): void {
  const state = new WorkerState(workspaceDbPath(dir));
  state.recordAgentPr({
    repo: "acme/backend",
    prNumber: PR[localId],
    taskKey: keys[localId]!,
  });
  state.markAgentPrClosed("acme/backend", PR[localId], how);
  state.close();
}

/** The report's conformance line of `api`, and the tasks listed with unresolved findings. */
function reported(): { api: string; unresolved: string[] } {
  const markdown = buildPlanReport(readPlanView(dir, planId, 500)!, {
    outcome: "completed",
    endedAt: NOW,
    runs: 1,
  });
  const section = markdown.split("### api: api")[1]!.split("\n### ")[0]!;
  const followUps = markdown.split("## Open follow-ups")[1]!;
  return {
    api: section.match(/^- Conformance: (.*)$/m)![1]!,
    unresolved: [...followUps.matchAll(/^- (\S+) has unresolved conformance findings/gm)].map(
      (match) => match[1]!,
    ),
  };
}

const OPEN = { api: "violates contract", unresolved: ["api"] };
const addressedBy = (fixes: string) => ({
  api: `violates contract (findings addressed by ${fixes})`,
  unresolved: [],
});

describe("findings a fix-up addressed", () => {
  test("nothing was done about the findings", () => {
    review("api", "violates_contract");
    expect(reported()).toEqual(OPEN);
  });

  test("the fix-up was delivered and not reviewed", () => {
    review("api", "violates_contract");
    addFix("fix-1", ["api"]);
    expect(reported()).toEqual(OPEN);
    finish("fix-1");
    expect(reported()).toEqual(addressedBy("fix-1"));
  });

  test("the fix-up conforms, and its PR was merged", () => {
    review("api", "violates_contract");
    addFix("fix-1", ["api"]);
    finish("fix-1");
    review("fix-1", "conforms");
    closePr("fix-1", "merged");
    expect(reported()).toEqual(addressedBy("fix-1"));
  });

  test("the fix-up's own findings count until they are accepted", () => {
    review("api", "violates_contract");
    addFix("fix-1", ["api"]);
    finish("fix-1");
    review("fix-1", "gaps");
    expect(reported()).toEqual({ ...OPEN, unresolved: ["api", "fix-1"] });
    accept("fix-1");
    expect(reported()).toEqual(addressedBy("fix-1"));
  });

  test.each(["failed", "cancelled"] as const)("a %s fix-up addresses nothing", (status) => {
    review("api", "violates_contract");
    addFix("fix-1", ["api"]);
    finish("fix-1", status);
    expect(reported()).toEqual(OPEN);
  });

  test("a fix-up whose PR was closed unmerged addresses nothing", () => {
    review("api", "violates_contract");
    addFix("fix-1", ["api"]);
    finish("fix-1");
    review("fix-1", "conforms");
    closePr("fix-1", "closed");
    expect(reported()).toEqual(OPEN);
  });

  test("a fix-up added before the current verdict addresses nothing", () => {
    review("api", "gaps");
    addFix("fix-1", ["api"]);
    finish("fix-1");
    review("api", "violates_contract");
    expect(reported()).toEqual(OPEN);
  });

  test("a follow-up that fixes another task addresses nothing", () => {
    review("api", "violates_contract");
    addFix("fix-1", []);
    finish("fix-1");
    expect(reported()).toEqual(OPEN);
  });
});

describe("several fix-ups", () => {
  test("a fix of a fix settles both", () => {
    review("api", "violates_contract");
    addFix("fix-1", ["api"]);
    finish("fix-1");
    review("fix-1", "gaps");
    addFix("fix-2", ["fix-1"]);
    expect(reported().unresolved).toEqual(["api", "fix-1"]);
    finish("fix-2");
    review("fix-2", "conforms");
    expect(reported()).toEqual(addressedBy("fix-1, fix-2"));
  });

  test("a fix of a fix does not make up for the first one's closed PR", () => {
    review("api", "violates_contract");
    addFix("fix-1", ["api"]);
    finish("fix-1");
    review("fix-1", "gaps");
    addFix("fix-2", ["fix-1"]);
    finish("fix-2");
    closePr("fix-1", "closed");
    expect(reported()).toEqual(OPEN);
  });

  test.each([["api"], ["fix-1"]] as const)("a failed fix-up is replaced by a fix of %s", (of) => {
    review("api", "violates_contract");
    addFix("fix-1", ["api"]);
    finish("fix-1", "failed");
    addFix("fix-2", [of]);
    finish("fix-2");
    expect(reported()).toEqual(addressedBy("fix-2"));
  });

  test("findings stay open when a later fix-up failed", () => {
    review("api", "violates_contract");
    addFix("fix-1", ["api"]);
    finish("fix-1");
    addFix("fix-2", ["api"]);
    finish("fix-2", "failed");
    expect(reported()).toEqual(OPEN);
  });
});

test.each(["supervisor_accept_verdict", "accept_verdict"])(
  "%s settles the verdict it was given for, not a later one",
  (kind) => {
    review("api", "violates_contract");
    accept("api", kind);
    expect(reported()).toEqual({ api: "violates contract (accepted)", unresolved: [] });
    review("api", "violates_contract");
    expect(reported()).toEqual(OPEN);
  },
);
