/**
 * Enqueueing a plan from the dashboard, offline (`docs/code/orchestrator.md`,
 * "Enqueue it"): with `[mcp] allow_direct_delegation = false` an agent's
 * `enqueue_plan` is refused and the user enqueues through the dashboard API.
 *
 * The plan is enqueued, paused and resumed before the worker starts, so no
 * supervisor pass races the state assertions. No turn starts.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { DashboardFixture, dashboardWriteHeaders } from "../../helpers/dashboard";
import type { DashboardWriteResult } from "../../helpers/dashboard";
import { toolText } from "../../helpers/mcp-client";
import {
  chainPlan,
  getPlan,
  getPlanTask,
  planBrief,
  proposePlan,
  waitForPlan,
  withPlanFixture,
} from "../../helpers/plans";
import type { EnqueuedPlan } from "../../helpers/plans";
import { cliPath } from "../../helpers/worker";
import { cliQueue, cliRun, waitForSettledRun } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

const UNKNOWN_PLAN = "plan_00000000deadbeef";

/** `POST /api/plans/<path>` the way the dashboard UI sends it. */
async function post<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
): Promise<DashboardWriteResult<T>> {
  const response = await fetch(`${baseUrl}/api/plans/${path}`, {
    method: "POST",
    headers: dashboardWriteHeaders(baseUrl),
  });
  return { status: response.status, body: (await response.json()) as T };
}

/** Each task's `brief` in `GET /api/plans/:id`, by localId. */
async function shownBriefs(baseUrl: string, planId: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${baseUrl}/api/plans/${planId}`);
  const plan = (await response.json()) as { tasks: Array<{ localId: string; brief?: string }> };
  return Object.fromEntries(plan.tasks.map((task) => [task.localId, task.brief]));
}

cliTest(
  "e2e-orchestrator-dashboard-enqueue: a plan the agent may not enqueue is enqueued once, paused, resumed, and completed",
  () =>
    withPlanFixture(
      { workspaceTomlExtra: "[mcp]\nallow_direct_delegation = false" },
      async (worker, client) => {
        const { planId } = await proposePlan(
          client,
          chainPlan(worker.repoName, "Dashboard plan", ""),
        );
        const dashboard = await DashboardFixture.start(worker);
        try {
          const { baseUrl } = dashboard;
          const refused = await client.callTool("enqueue_plan", { planId });
          expect(refused.isError).toBe(true);
          expect(toolText(refused)).toContain("allow_direct_delegation");
          for (const action of ["enqueue", "pause", "resume"]) {
            expect(await post(baseUrl, `${UNKNOWN_PLAN}/${action}`)).toEqual({
              status: 404,
              body: { error: `plan ${UNKNOWN_PLAN} not found` },
            });
          }
          expect((await getPlan(client, planId)).status).toBe("draft");
          expect((await cliQueue(worker)).items).toEqual([]);

          // The page shows the briefs to approve; `get_plan` only gives one at a time.
          const drafted = { a: planBrief("first"), b: planBrief("second") };
          expect(await shownBriefs(baseUrl, planId)).toEqual(drafted);
          for (const task of (await getPlan(client, planId)).tasks) {
            expect(task).not.toHaveProperty("brief");
          }
          expect((await getPlanTask(client, planId, "a")).tasks).toMatchObject([
            { localId: "a", brief: drafted.a },
          ]);

          const first = await post<EnqueuedPlan>(baseUrl, `${planId}/enqueue`);
          expect(first).toMatchObject({
            status: 200,
            body: { planId, status: "active", alreadyEnqueued: false },
          });
          expect(first.body.tasks).toMatchObject([
            { localId: "a", dependsOn: [] },
            { localId: "b", dependsOn: ["a"] },
          ]);
          const [a, b] = first.body.tasks.map((task) => task.taskKey) as [string, string];

          expect(await shownBriefs(baseUrl, planId)).toEqual({ a: undefined, b: undefined });

          const second = await post<EnqueuedPlan>(baseUrl, `${planId}/enqueue`);
          expect(second).toEqual({ status: 200, body: { ...first.body, alreadyEnqueued: true } });
          expect((await cliQueue(worker)).items.map((item) => item.taskKey).sort()).toEqual(
            [a, b].sort(),
          );

          const supervisorState = async () => (await getPlan(client, planId)).supervisor.state;
          expect(await supervisorState()).toBe("idle");
          expect(await post(baseUrl, `${planId}/pause`)).toEqual({
            status: 200,
            body: { planId, paused: true, changed: true },
          });
          expect(await supervisorState()).toBe("paused");
          expect(await post(baseUrl, `${planId}/resume`)).toEqual({
            status: 200,
            body: { planId, paused: false, changed: true },
          });
          expect(await supervisorState()).toBe("idle");

          worker.start();
          await worker.waitForReady();
          expect(await waitForPlan(client, { planId, timeoutSeconds: 150 })).toMatchObject({
            reason: "completed",
            status: "completed",
          });

          const [aRun] = await waitForSettledRun(worker, a);
          const [bRun] = await waitForSettledRun(worker, b);
          expect([aRun!.status, bRun!.status]).toEqual(["succeeded", "succeeded"]);
          expect(bRun!.startedAt).toBeGreaterThanOrEqual(
            (await cliRun(worker, aRun!.id)).finishedAt!,
          );
          expect(worker.agentInvocations()).toHaveLength(2);
          const plan = await getPlan(client, planId);
          expect(plan).toMatchObject({
            status: "completed",
            progress: { total: 2, done: 2, settled: 2 },
            supervisor: { turns: 0 },
            questions: [],
          });
          expect(plan.events.filter((event) => event.kind === "enqueued")).toHaveLength(1);
        } finally {
          await dashboard.stop();
        }
      },
    ),
  240_000,
);
