import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { listPlanSummaries, readPlanView } from "../src/lib/plans/plan-view";
import { PlanSupervisionStore } from "../src/lib/state/plan-supervision";
import { PlanStore } from "../src/lib/state/plans";
import { workspaceDbPath } from "../src/lib/workspace/paths";

let dir: string;
let writer: PlanStore;
let planId: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-view-snapshot-"));
  writeFileSync(join(dir, "workspace.toml"), "[workspace]\ndashboard = false\n");
  writer = new PlanStore(workspaceDbPath(dir));
  planId = writer.create({
    title: "Plan",
    goal: "Goal",
    contract: "Contract",
    createdBy: "test",
    tasks: [{ localId: "a", title: "A", brief: "Do A", repo: "backend", dependsOn: [] }],
  }).id;
  writer.transition(planId, ["draft"], "active");
});

afterEach(() => {
  writer.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Commit a question from another connection right after the reader's first
 * open-question check, as a worker writing in the middle of a read would.
 */
function askDuringRead<T>(read: () => T): T {
  const original = PlanSupervisionStore.prototype.questions;
  let asked = false;
  const spy = spyOn(PlanSupervisionStore.prototype, "questions").mockImplementation(function (
    this: PlanSupervisionStore,
    id,
    status,
  ) {
    const rows = original.call(this, id, status);
    if (!asked) {
      asked = true;
      writer.supervision().addQuestion({ planId, question: "Retry a?", askedBy: "rules" });
    }
    return rows;
  });
  try {
    return read();
  } finally {
    spy.mockRestore();
  }
}

describe("plan views read one snapshot", () => {
  test("a question asked mid-read is absent from the whole plan document", () => {
    const during = askDuringRead(() => readPlanView(dir, planId))!;
    expect(during.supervisor.state).toBe("idle");
    expect(during.questions).toEqual([]);

    const after = readPlanView(dir, planId)!;
    expect(after.supervisor.state).toBe("waiting_for_answer");
    expect(after.questions).toHaveLength(1);
  });

  test("a question asked mid-read is absent from the whole list row", () => {
    const [during] = askDuringRead(() => listPlanSummaries(dir));
    expect(during).toMatchObject({ supervisorState: "idle", openQuestions: 0 });

    const [after] = listPlanSummaries(dir);
    expect(after).toMatchObject({ supervisorState: "waiting_for_answer", openQuestions: 1 });
  });
});
