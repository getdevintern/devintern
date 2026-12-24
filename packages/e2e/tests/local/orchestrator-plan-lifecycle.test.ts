/**
 * Orchestrator plans end to end, offline (`docs/code/orchestrator.md`): a real
 * `devintern worker` with the deterministic agent, driven through
 * `devintern mcp`, and once through the `devintern worker plans` subcommands.
 *
 * Dependency mode: the fixture repo is a local bare remote, so plan tasks wait
 * for the merge (`merged`). Tasks run without `--create-pr`, and a dependency
 * that succeeded with nothing to deliver counts as satisfied
 * (`docs/code/delegation-dependencies.md`). That settles offline with no code
 * host fake and no stacking.
 *
 * Only the supervisor's deterministic path runs: `conformance_review = false`,
 * no task fails, and no question is answered, so no supervisor turn starts.
 */

import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listNotifications, waitForDashboardHealth } from "../../helpers/dashboard";
import { toolJson, toolText } from "../../helpers/mcp-client";
import { notificationRows } from "../../helpers/notification-delivery";
import {
  chainPlan,
  enqueuePlan,
  getPlan,
  planBrief,
  proposePlan,
  waitForPlan,
  withPlanFixture,
} from "../../helpers/plans";
import type { PlanDoc, PlanQuestionDoc } from "../../helpers/plans";
import { freePort } from "../../helpers/webhook-server";
import { cliPath } from "../../helpers/worker";
import {
  cliQueue,
  cliReadJson,
  cliRun,
  cliRuns,
  pollCli,
  singleJson,
  waitForSettledRun,
} from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

const CONTRACT_MARKER = "E2EPROMPTMARKERCONTRACT";
const CONTRACT = `Keep the greeting in one place. ${CONTRACT_MARKER}`;

cliTest(
  "plan lifecycle: enqueue once, run in dependency order, complete, and report once",
  async () => {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    await withPlanFixture({ dashboard: { port } }, async (worker, client) => {
      // Slow enough that `a` is observably running while `b` waits.
      worker.env.E2E_AGENT_DELAY_MS = "3000";
      const proposed = await proposePlan(
        client,
        chainPlan(worker.repoName, "Greeting rollout", CONTRACT),
      );
      expect(proposed).toMatchObject({ status: "draft", warnings: [] });
      const { planId } = proposed;
      expect((await cliQueue(worker)).items).toHaveLength(0);

      const enqueued = await enqueuePlan(client, planId);
      expect(enqueued).toMatchObject({ status: "active", alreadyEnqueued: false });
      expect(enqueued.tasks.map((task) => task.localId)).toEqual(["a", "b"]);
      const [a, b] = enqueued.tasks.map((task) => task.taskKey) as [string, string];

      const again = await enqueuePlan(client, planId);
      expect(again).toMatchObject({ alreadyEnqueued: true, tasks: enqueued.tasks });
      expect((await cliQueue(worker)).items.map((item) => item.taskKey).sort()).toEqual(
        [a, b].sort(),
      );

      for (const taskKey of [a, b]) {
        const task = toolJson<{ body: string }>(await client.callTool("get_task", { taskKey }));
        expect(task.body).toContain(`## Shared contract for plan Greeting rollout\n\n${CONTRACT}`);
      }

      // Completion is the worker's job: without one the plan stays active.
      expect(await waitForPlan(client, { planId, timeoutSeconds: 1 })).toMatchObject({
        reason: "timeout",
        timedOut: true,
        status: "active",
      });

      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, { describe: () => worker.tail() });

      await pollCli(worker, "b to wait on a running a", async () => {
        const item = (await cliQueue(worker)).items.find((entry) => entry.taskKey === b);
        return item?.dependencyState === "waiting" && item.dependencyReason?.includes("running")
          ? item
          : undefined;
      });
      expect(await cliRuns(worker, b)).toHaveLength(0);

      // The worker must publish on its own. `wait_for_plan` also publishes a
      // missing report, so only read-only surfaces run until both exist.
      const published = await pollCli(
        worker,
        "the worker to report the completed plan",
        async () => {
          const shown = (await cliReadJson(worker, ["plans", "show", planId])) as PlanDoc;
          // The notification is written after the report, so wait for both.
          const notified = notificationRows(worker.dbPath).some(
            (row) => row.group_key === `plan_report:${planId}`,
          );
          return shown.report && notified ? shown : undefined;
        },
        150_000,
      );
      expect(published).toMatchObject({ status: "completed", report: { outcome: "completed" } });

      const waited = await waitForPlan(client, { planId, timeoutSeconds: 60 });
      expect(waited).toMatchObject({ reason: "completed", timedOut: false, status: "completed" });

      const [aRun] = await waitForSettledRun(worker, a);
      const [bRun] = await waitForSettledRun(worker, b);
      expect(aRun!.status).toBe("succeeded");
      expect(bRun!.status).toBe("succeeded");
      expect(bRun!.startedAt).toBeGreaterThanOrEqual((await cliRun(worker, aRun!.id)).finishedAt!);
      // The contract reached both agent prompts, not only the stored briefs.
      const invocations = worker.agentInvocations() as Array<{ promptMarkers?: string[] }>;
      expect(
        invocations.filter((entry) => entry.promptMarkers?.includes(CONTRACT_MARKER)),
      ).toHaveLength(2);

      const plan = await getPlan(client, planId);
      expect(plan).toMatchObject({
        status: "completed",
        progress: { total: 2, done: 2, settled: 2 },
        supervisor: { turns: 0, addedTasks: 0, maxAddedTasks: 10 },
        questions: [],
        report: { outcome: "completed" },
      });
      const report = plan.report!.markdown;
      for (const text of [
        "# Plan report: Greeting rollout",
        "Greet the whole world (Greeting rollout).",
        "### a: Greeting rollout first step",
        "### b: Greeting rollout second step",
      ]) {
        expect(report).toContain(text);
      }
      expect(published.report!.markdown).toBe(report);
      expect(waited.report).toBe(report);

      // A second plan completing proves the supervisor made later passes.
      const later = await proposePlan(client, {
        title: "Later plan",
        goal: "Give the supervisor more passes.",
        contract: "",
        tasks: [{ localId: "only", title: "Later step", brief: planBrief("later") }],
      });
      await enqueuePlan(client, later.planId);
      expect(await waitForPlan(client, { planId: later.planId, timeoutSeconds: 90 })).toMatchObject(
        { reason: "completed" },
      );

      const after = await getPlan(client, planId);
      expect(after.report).toEqual(plan.report!);
      expect(after.events.filter((event) => event.kind === "report_written")).toHaveLength(1);
      const inbox = await listNotifications(baseUrl, { limit: 100 });
      const reports = inbox.notifications.filter(
        (entry) => entry.groupKey === `plan_report:${planId}`,
      );
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        kind: "plan_report",
        severity: "normal",
        count: 1,
        title: 'Plan "Greeting rollout" is complete',
        body: report,
      });
    });
  },
  300_000,
);

cliTest(
  "a cancelled dependency blocks its dependent and asks; cancel_plan settles and reports once",
  () =>
    withPlanFixture({}, async (worker, client) => {
      const { planId } = await proposePlan(
        client,
        chainPlan(worker.repoName, "Blocked plan", CONTRACT),
      );
      // The worker is not running yet, so `a` stays pending until cancelled.
      const [a, b] = (await enqueuePlan(client, planId)).tasks.map((task) => task.taskKey) as [
        string,
        string,
      ];
      expect(
        toolJson(await client.callTool("cancel_task", { taskKey: a, reason: "e2e" })),
      ).toMatchObject({ taskKey: a, outcome: "cancelled" });

      worker.start();
      await worker.waitForReady();
      const blocked = await pollCli<PlanDoc>(
        worker,
        "b to be blocked with a question",
        async () => {
          const plan = await getPlan(client, planId);
          const task = plan.tasks.find((entry) => entry.localId === "b");
          return task?.dependencyState === "blocked" && plan.questions.length > 0
            ? plan
            : undefined;
        },
      );
      expect(blocked.status).toBe("active");
      expect(blocked.supervisor).toMatchObject({ state: "waiting_for_answer", turns: 0 });
      expect(blocked.tasks).toMatchObject([
        { localId: "a", status: "cancelled" },
        { localId: "b", status: "pending", blockedBy: ["a"] },
      ]);

      const { questions } = toolJson<{ questions: PlanQuestionDoc[] }>(
        await client.callTool("list_plan_questions", { planId }),
      );
      expect(questions).toHaveLength(1);
      const [question] = questions;
      expect(question).toMatchObject({
        status: "open",
        askedBy: "rules",
        taskKey: a,
        options: ["Retry a", "Run the dependents without it", "Cancel the plan"],
      });
      expect(question!.question).toContain("was cancelled");
      expect(blocked.questions.map((entry) => entry.id)).toEqual([question!.id]);
      const notified = () =>
        notificationRows(worker.dbPath)
          .filter((row) => row.kind.startsWith("plan_"))
          .map((row) => `${row.kind} x${row.count}`)
          .sort();
      await pollCli(worker, "the blocked notifications", async () =>
        notified().length === 2 ? true : undefined,
      );
      expect(notified()).toEqual(["plan_blocked x1", "plan_question x1"]);
      expect(await cliRuns(worker, b)).toHaveLength(0);
      expect(worker.agentInvocations()).toEqual([]);

      const cancelled = toolJson(
        await client.callTool("cancel_plan", { planId, reason: "e2e stop" }),
      );
      expect(cancelled).toMatchObject({ status: "cancelled", cancelled: [b], running: [] });
      const plan = await getPlan(client, planId);
      expect(plan).toMatchObject({ status: "cancelled", report: { outcome: "cancelled" } });
      expect(plan.tasks.map((task) => task.status)).toEqual(["cancelled", "cancelled"]);
      expect(plan.report!.markdown).toContain("Cancelled because: e2e stop");

      // Both waits return long before their timeout. The question is still
      // open, so only a wait that skips it reports `cancelled` as the reason.
      const started = Date.now();
      const first = await waitForPlan(client, { planId, timeoutSeconds: 60 });
      const skipped = await waitForPlan(client, {
        planId,
        timeoutSeconds: 60,
        afterQuestionId: question!.id,
      });
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(first).toMatchObject({ status: "cancelled", report: plan.report!.markdown });
      expect(skipped).toMatchObject({ reason: "cancelled", report: plan.report!.markdown });

      toolJson(await client.callTool("cancel_plan", { planId }));
      const again = await getPlan(client, planId);
      expect(again.report).toEqual(plan.report!);
      expect(again.events.filter((event) => event.kind === "report_written")).toHaveLength(1);
      expect(notified()).toEqual(["plan_blocked x1", "plan_question x1", "plan_report x1"]);
      expect(worker.agentInvocations()).toEqual([]);
    }),
  180_000,
);

cliTest(
  "plans dismiss closes an open question; a second dismiss and an unknown id fail",
  () =>
    withPlanFixture({}, async (worker, client) => {
      const { planId } = await proposePlan(
        client,
        chainPlan(worker.repoName, "Dismissed plan", CONTRACT),
      );
      const [a] = (await enqueuePlan(client, planId)).tasks.map((task) => task.taskKey);
      toolJson(await client.callTool("cancel_task", { taskKey: a!, reason: "e2e" }));
      worker.start();
      await worker.waitForReady();
      const blocked = await pollCli<PlanDoc>(worker, "the blocked question", async () => {
        const plan = await getPlan(client, planId);
        return plan.questions.length > 0 ? plan : undefined;
      });
      const id = blocked.questions[0]!.id;

      const help = await worker.runCli(["worker", "plans", "--help"]);
      expect(help.stdout).toContain("plans dismiss <planId> <questionId> [--reason <text>]");

      const dismissed = await worker.runCli([
        "worker",
        "plans",
        "dismiss",
        planId,
        String(id),
        "--reason",
        "not needed",
        "--json",
      ]);
      expect(dismissed.exitCode).toBe(0);
      expect(singleJson(dismissed)).toEqual({
        planId,
        questionId: id,
        status: "answered",
        dismissed: true,
        answeredBy: "dismissed:cli",
      });

      const listed = await worker.runCli([
        "worker",
        "plans",
        "questions",
        planId,
        "--status",
        "all",
      ]);
      expect(listed.stdout).toContain(`#${id} [dismissed]`);
      expect(listed.stdout).toContain("Reason: not needed");

      const again = await worker.runCli(["worker", "plans", "dismiss", planId, String(id)]);
      expect(again.exitCode).toBe(1);
      expect(again.stderr).toContain(`question ${id} was already dismissed`);

      const unknown = await worker.runCli(["worker", "plans", "dismiss", planId, "999999"]);
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stderr).toContain(`question 999999 not found on ${planId}`);

      const viaMcp = await client.callTool("dismiss_plan_question", { planId, questionId: id });
      expect(toolText(viaMcp)).toContain(`question ${id} was already dismissed`);
    }),
  180_000,
);

cliTest(
  "propose_plan rejections store nothing; direct delegation off refuses enqueue_plan",
  () =>
    withPlanFixture(
      { workspaceTomlExtra: "[mcp]\nallow_direct_delegation = false" },
      async (worker, client) => {
        const base = chainPlan(worker.repoName, "Refused plan", "Keep it small.");
        const [first, second] = base.tasks;
        const rejections: Array<[string, Record<string, unknown>]> = [
          [
            'repo "no-such-repo" is not registered',
            { ...base, tasks: [{ ...first, repo: "no-such-repo" }] },
          ],
          [
            'dependsOn "missing" is not a task in this plan',
            { ...base, tasks: [{ ...first, dependsOn: ["missing"] }] },
          ],
          [
            "Dependency cycle: a → b → a",
            { ...base, tasks: [{ ...first, dependsOn: ["b"] }, second] },
          ],
          [
            // The brief alone fits; the appended contract pushes it over.
            "over the 20000 limit",
            {
              ...base,
              contract: "c".repeat(200),
              tasks: [{ ...first, brief: "x".repeat(19_900) }],
            },
          ],
        ];
        for (const [message, input] of rejections) {
          const result = await client.callTool("propose_plan", input);
          expect(result.isError, message).toBe(true);
          expect(toolText(result)).toContain("The plan was not stored");
          expect(toolText(result)).toContain(message);
        }
        expect(toolJson<{ plans: unknown[] }>(await client.callTool("list_plans"))).toEqual({
          plans: [],
        });

        const thin = await proposePlan(client, {
          ...base,
          tasks: [{ ...first, brief: "Fix the greeting." }],
        });
        expect(thin.status).toBe("draft");
        expect(thin.warnings).toHaveLength(2);
        expect(thin.warnings[0]).toContain("the brief is short");
        expect(thin.warnings[1]).toContain("no Acceptance or Verification section");

        const refused = await client.callTool("enqueue_plan", { planId: thin.planId });
        expect(refused.isError).toBe(true);
        expect(toolText(refused)).toContain("allow_direct_delegation");
        expect((await getPlan(client, thin.planId)).status).toBe("draft");
        expect((await cliQueue(worker)).items).toHaveLength(0);
        expect(worker.injectedRows()).toEqual([]);
      },
    ),
  120_000,
);

cliTest(
  "CLI plan: propose, enqueue with direct delegation off, and wait to the end",
  () =>
    withPlanFixture(
      { workspaceTomlExtra: "[mcp]\nallow_direct_delegation = false" },
      async (worker) => {
        const plans = async <T>(args: string[], exitCode = 0): Promise<T> => {
          const result = await worker.runCli(["worker", "plans", ...args, "--json"]);
          expect(result.exitCode, `${args.join(" ")}\n${result.stderr}`).toBe(exitCode);
          return singleJson<T>(result);
        };
        const file = join(worker.root, "plan.json");
        writeFileSync(file, JSON.stringify(chainPlan(worker.repoName, "CLI plan", CONTRACT)));

        const { planId, ...proposed } = await plans<{ planId: string }>([
          "propose",
          "--file",
          file,
        ]);
        expect(proposed).toEqual({ ok: true, status: "draft", warnings: [] });

        // A draft cannot be waited on, and a mistyped action names the valid ones.
        expect(await plans(["wait", planId], 1)).toMatchObject({
          errorCode: "invalid_arguments",
          message: expect.stringContaining(`devintern worker plans enqueue ${planId}`),
          nextSteps: [{ id: "show-plan" }, { id: "enqueue" }, { id: "help" }],
        });
        expect(await plans(["enque", planId], 1)).toMatchObject({
          errorCode: "invalid_arguments",
          message: expect.stringContaining("Valid actions: show, propose, enqueue"),
        });

        // Flags may precede the action.
        expect(await plans(["--workspace", worker.workspaceDir, "enqueue", planId])).toMatchObject({
          status: "active",
          alreadyEnqueued: false,
          tasks: [{ localId: "a" }, { localId: "b" }],
        });
        expect(await plans(["wait", planId, "--timeout", "1"])).toMatchObject({
          reason: "timeout",
          timedOut: true,
          status: "active",
        });

        worker.start();
        await worker.waitForReady();
        expect(await plans(["wait", planId, "--timeout", "150"])).toMatchObject({
          reason: "completed",
          timedOut: false,
          progress: { total: 2, done: 2 },
          report: expect.stringContaining("# Plan report: CLI plan"),
        });

        expect(await plans(["instruct", planId, "--message", "retry a"], 1)).toMatchObject({
          errorCode: "conflict",
          nextSteps: [expect.objectContaining({ id: "show-plan" })],
        });
      },
    ),
  240_000,
);
