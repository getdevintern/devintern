/**
 * Automatic retries of a plan task after a temporary failure, offline
 * (`docs/code/orchestrator.md`, the rules table and `max_auto_retries`). The
 * agent stops on a provider 503; the worker's clock is moved past the backoff.
 */

import { expect } from "bun:test";
import { chainPlan, enqueuePlan, proposePlan } from "../../helpers/plans";
import type { McpStdioClient } from "../../helpers/mcp-client";
import { installShiftedClock, supervisedLocalTest } from "../../helpers/supervised-local-plans";
import { eventsOf, waitForShownPlan } from "../../helpers/supervised-pr-plans";
import { installSupervisorAgent, supervisorEntries } from "../../helpers/supervisor-script";
import type { WorkerFixture } from "../../helpers/worker";
import { cliQueue, cliRuns } from "../../helpers/worker-cli-state";

const FAIL_MARKER = "E2EFAILSTEPA";
const TEMPORARY_ERROR = "API Error: 503 Service Unavailable";
/** The supervisor passes every 5 s, so this covers at least two more passes. */
const QUIET_MS = 12_000;

/** `b` depends on `a`, and `a` carries {@link FAIL_MARKER}. */
async function enqueueChain(worker: WorkerFixture, client: McpStdioClient, title: string) {
  const input = chainPlan(worker.repoName, title, "");
  input.tasks[0]!.brief += `\n${FAIL_MARKER}\n`;
  const { planId } = await proposePlan(client, input);
  const [a, b] = (await enqueuePlan(client, planId)).tasks.map((task) => task.taskKey);
  return { planId, a: a!, b: b! };
}

const runStatuses = async (worker: WorkerFixture, key: string) =>
  (await cliRuns(worker, key)).map((run) => run.status);

supervisedLocalTest(
  "e2e-orchestrator-temporary-failure-retry: a 503 is retried after its wait, without a turn or a question",
  { runsTurns: false },
  async (worker, client) => {
    const moveClockTo = installShiftedClock(worker);
    const { planId, a, b } = await enqueueChain(worker, client, "Flaky plan");
    installSupervisorAgent(worker, {
      failOnceMarker: FAIL_MARKER,
      failureMessage: TEMPORARY_ERROR,
      turns: [],
    });
    const startedAt = Date.now();
    worker.start();
    await worker.waitForReady();

    const scheduled = await waitForShownPlan(worker, planId, "the retry", (plan) => {
      return eventsOf(plan, "retry_scheduled").length > 0;
    });
    const [retry] = eventsOf(scheduled, "retry_scheduled");
    expect(retry!.detail).toMatchObject({ taskKey: a, localId: "a" });
    expect(retry!.detail.reason).toContain(TEMPORARY_ERROR);
    expect(retry!.detail.reason).toContain("retry 1 of 3 in 60s");
    const notBefore = retry!.detail.notBefore as number;
    expect(notBefore).toBeGreaterThanOrEqual(startedAt + 60_000);
    expect(notBefore).toBeLessThanOrEqual(Date.now() + 60_000);

    // Positive control: the queue runs other work while `a` waits.
    const probe = await worker.addTask({ title: "Probe", body: "Greet the world." });
    expect((await worker.waitForSettled(probe.id, 90_000)).task.status).toBe("done");
    // Close to the end of the wait, and still not started.
    moveClockTo(notBefore - 20_000);
    await Bun.sleep(QUIET_MS);
    expect(await runStatuses(worker, a)).toEqual(["failed"]);
    expect(await cliRuns(worker, b)).toEqual([]);
    const queued = (await cliQueue(worker)).items.find((item) => item.taskKey === a);
    expect(queued).toMatchObject({ notBefore });

    moveClockTo(notBefore + 1_000);
    const plan = await waitForShownPlan(worker, planId, "the plan to complete", (current) => {
      // The report is stored just after the status flips.
      return current.status === "completed" && current.report !== undefined;
    });
    expect(await runStatuses(worker, a)).toEqual(["failed", "succeeded"]);
    expect(await runStatuses(worker, b)).toEqual(["succeeded"]);
    expect((await cliRuns(worker, a))[1]!.startedAt).toBeGreaterThanOrEqual(notBefore);
    expect(eventsOf(plan, "retry_scheduled")).toHaveLength(1);
    expect(plan.questions).toEqual([]);
    for (const kind of ["needs_judgment", "dependents_blocked", "supervisor_turn"]) {
      expect(eventsOf(plan, kind), kind).toEqual([]);
    }
    expect(supervisorEntries(worker, "turn")).toEqual([]);
    expect(plan.report?.outcome).toBe("completed");
    expect(plan.report?.markdown).toContain("retry 1 of 3 in 60s");
  },
);

for (const limit of [1, 0]) {
  supervisedLocalTest(
    `e2e-orchestrator-auto-retry-limit: max_auto_retries = ${limit} stops at ${limit} and hands over`,
    { orchestrator: `max_auto_retries = ${limit}`, runsTurns: true },
    async (worker, client) => {
      const moveClockTo = installShiftedClock(worker);
      const { planId, a, b } = await enqueueChain(worker, client, `Retries ${limit}`);
      installSupervisorAgent(worker, {
        failOnceMarker: FAIL_MARKER,
        failureMessage: TEMPORARY_ERROR,
        // More failures than runs: the cause persists.
        failures: limit + 5,
        turns: [{ calls: [], reply: "I leave a to you." }],
      });
      worker.start();
      await worker.waitForReady();

      if (limit > 0) {
        const scheduled = await waitForShownPlan(worker, planId, "the retry", (plan) => {
          return eventsOf(plan, "retry_scheduled").length > 0;
        });
        expect(eventsOf(scheduled, "needs_judgment")).toEqual([]);
        moveClockTo(
          (eventsOf(scheduled, "retry_scheduled")[0]!.detail.notBefore as number) + 1_000,
        );
      }
      const handed = await waitForShownPlan(worker, planId, "the turn to end", (plan) => {
        return eventsOf(plan, "supervisor_turn_done").length > 0;
      });
      // Past the longest backoff: nothing else is waiting to be retried.
      moveClockTo(Date.now() + 60 * 60_000);
      await Bun.sleep(QUIET_MS);

      expect(await runStatuses(worker, a)).toEqual(Array(limit + 1).fill("failed"));
      expect(await cliRuns(worker, b)).toEqual([]);
      expect(eventsOf(handed, "retry_scheduled")).toHaveLength(limit);
      expect(eventsOf(handed, "dependents_blocked").map((event) => event.detail)).toMatchObject([
        { taskKey: a, localId: "a", blocked: ["b"] },
      ]);
      const usedUp = `Temporary failure that kept happening after ${limit} automatic retries`;
      expect(eventsOf(handed, "needs_judgment").map((event) => event.detail)).toMatchObject([
        { taskKey: a, trigger: "failure", reason: expect.stringContaining(usedUp) },
      ]);
      const turns = supervisorEntries(worker, "turn");
      expect(turns).toHaveLength(1);
      expect(turns[0]!.prompt).toContain(usedUp);
      expect(turns[0]!.prompt).toContain(TEMPORARY_ERROR);
    },
  );
}
