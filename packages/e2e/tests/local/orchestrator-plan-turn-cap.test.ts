/**
 * The per-plan `max_supervisor_turns` cap, offline (`docs/code/orchestrator.md`,
 * "Instruct the supervisor" and "Pause, resume, and limits"). The per-task cap
 * is in `orchestrator-supervisor-limits.test.ts`.
 */

import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { chainPlan, enqueuePlan, proposePlan } from "../../helpers/plans";
import type { McpStdioClient } from "../../helpers/mcp-client";
import { supervisedLocalTest } from "../../helpers/supervised-local-plans";
import { eventsOf, waitForShownPlan } from "../../helpers/supervised-pr-plans";
import type { ShownPlan } from "../../helpers/supervised-pr-plans";
import { installSupervisorAgent, supervisorEntries } from "../../helpers/supervisor-script";
import type { WorkerFixture } from "../../helpers/worker";
import { cliRuns } from "../../helpers/worker-cli-state";

const FAIL_MARKER = "E2EFAILSTEP";
/** The supervisor passes every 5 s, so this covers at least two more passes. */
const QUIET_MS = 12_000;

/** Independent tasks that each carry {@link FAIL_MARKER}. */
async function enqueueFailing(
  worker: WorkerFixture,
  client: McpStdioClient,
  localIds: Array<"a" | "b">,
) {
  const input = chainPlan(worker.repoName, "Capped plan", "");
  const tasks = input.tasks
    .filter((task) => localIds.includes(task.localId as "a" | "b"))
    .map(({ localId, title, brief, repo }) => ({
      localId,
      title,
      repo,
      brief: `${brief}\n${FAIL_MARKER}\n`,
    }));
  const { planId } = await proposePlan(client, { ...input, tasks });
  const keys = (await enqueuePlan(client, planId)).tasks.map((task) => task.taskKey);
  return { planId, keys };
}

const runStatuses = async (worker: WorkerFixture, key: string) =>
  (await cliRuns(worker, key)).map((run) => run.status);

const openQuestions = (plan: ShownPlan) =>
  plan.questions.filter((question) => question.status === "open");

async function plansCommand(worker: WorkerFixture, args: string[]): Promise<void> {
  const result = await worker.runCli(["worker", "plans", ...args]);
  expect(result.exitCode, result.stderr).toBe(0);
}

supervisedLocalTest(
  "e2e-orchestrator-max-supervisor-turns: with 0, a failure, an answer and an instruction only ask",
  { orchestrator: "max_supervisor_turns = 0", runsTurns: false },
  async (worker, client) => {
    const { planId, keys } = await enqueueFailing(worker, client, ["a"]);
    installSupervisorAgent(worker, { failOnceMarker: FAIL_MARKER, turns: [] });
    worker.start();
    await worker.waitForReady();

    const limit = "the plan's limit of 0 supervisor turns (set in [orchestrator])";
    const asked = (count: number) =>
      waitForShownPlan(worker, planId, `question ${count}`, (plan) => {
        return plan.questions.length >= count;
      });
    const first = await asked(1);
    expect(openQuestions(first)).toMatchObject([{ askedBy: "rules", taskKey: keys[0] }]);
    expect(first.questions[0]!.question).toContain(`reached ${limit}`);
    expect(eventsOf(first, "supervisor_capped")).toHaveLength(1);

    const answer = "Run it again (E2EANSWERMARKER).";
    await plansCommand(worker, [
      "answer",
      planId,
      String(first.questions[0]!.id),
      "--answer",
      answer,
    ]);
    const second = await asked(2);
    expect(openQuestions(second)).toHaveLength(1);
    expect(openQuestions(second)[0]!.question).toContain(`reached ${limit}`);
    expect(openQuestions(second)[0]!.question).toContain("E2EANSWERMARKER");

    await plansCommand(worker, ["instruct", planId, "--message", "Retry a (E2EINSTRUCT)."]);
    await asked(3);
    await Bun.sleep(QUIET_MS);
    const plan = await asked(3);
    expect(plan.questions).toHaveLength(3);
    const [, , third] = plan.questions;
    expect(third!.question).toContain(limit);
    expect(third!.question).toContain("Instruction: Retry a (E2EINSTRUCT).");
    expect(eventsOf(plan, "supervisor_capped")).toHaveLength(3);
    expect(eventsOf(plan, "supervisor_turn")).toEqual([]);
    expect(supervisorEntries(worker, "turn")).toEqual([]);
    expect(plan.supervisor).toMatchObject({ turns: 0, personTurns: 0 });
    expect(await runStatuses(worker, keys[0]!)).toEqual(["failed"]);
  },
);

supervisedLocalTest(
  "e2e-orchestrator-max-supervisor-turns: with 1, the second failing task asks and the answer's turn is free",
  { orchestrator: "max_supervisor_turns = 1", runsTurns: true },
  async (worker, client) => {
    const {
      planId,
      keys: [a, b],
    } = await enqueueFailing(worker, client, ["a", "b"]);
    // The second failure waits, so it cannot share the first one's turn.
    const failureGate = join(worker.root, "fail-gate");
    installSupervisorAgent(worker, {
      failOnceMarker: FAIL_MARKER,
      failures: 2,
      failureGate,
      turns: [
        { calls: [], reply: "I looked at a." },
        {
          calls: [{ tool: "retry_task", arguments: { task: "b", reason: "asked" } }],
          reply: "I re-queued b.",
        },
      ],
    });
    worker.start();
    await worker.waitForReady();

    await waitForShownPlan(worker, planId, "the first turn to end", (plan) => {
      return eventsOf(plan, "supervisor_turn_done").length === 1;
    });
    writeFileSync(failureGate, "open\n");
    await waitForShownPlan(worker, planId, "the plan cap", (plan) => {
      return eventsOf(plan, "supervisor_capped").length > 0;
    });
    await Bun.sleep(QUIET_MS);
    const capped = await waitForShownPlan(worker, planId, "the cap to hold", () => true);
    expect(supervisorEntries(worker, "turn")).toHaveLength(1);
    expect(eventsOf(capped, "supervisor_capped").map((event) => event.detail)).toEqual([
      {
        taskKey: b,
        reason: "reached the plan's limit of 1 supervisor turns; asked a question instead",
      },
    ]);
    const question = openQuestions(capped).find((entry) => entry.taskKey === b);
    expect(question?.question).toContain(
      "reached the plan's limit of 1 supervisor turns (set in [orchestrator])",
    );
    expect(capped.supervisor).toMatchObject({ turns: 1, personTurns: 0 });

    await plansCommand(worker, [
      "answer",
      planId,
      String(question!.id),
      "--answer",
      "Run b again (E2EANSWERMARKER).",
    ]);
    const after = await waitForShownPlan(worker, planId, "the answer's turn", (plan) => {
      return eventsOf(plan, "supervisor_turn_done").length === 2;
    });
    expect(supervisorEntries(worker, "turn")[1]!.prompt).toContain("E2EANSWERMARKER");
    expect(after.supervisor).toMatchObject({ turns: 1, personTurns: 1 });
    expect(eventsOf(after, "supervisor_capped")).toHaveLength(1);
    await waitForShownPlan(worker, planId, "b to succeed", (plan) => {
      return plan.tasks.find((task) => task.taskKey === b)?.status === "done";
    });
    expect(await runStatuses(worker, b!)).toEqual(["failed", "succeeded"]);
    expect(await runStatuses(worker, a!)).toEqual(["failed"]);
  },
);
