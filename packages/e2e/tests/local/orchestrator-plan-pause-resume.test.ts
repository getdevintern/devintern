/**
 * Pausing a plan's supervisor, and answering its questions from the CLI,
 * offline (`docs/code/orchestrator.md`): a real `devintern worker` with the
 * deterministic agent, `devintern worker plans`, and `devintern mcp`.
 *
 * The rules layer needs no agent turn: a cancelled dependency makes it ask a
 * question. An answer would start a supervisor turn, so the plan is paused
 * while it is answered and cancelled right after; no turn ever runs.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { toolJson } from "../../helpers/mcp-client";
import type { McpStdioClient } from "../../helpers/mcp-client";
import { notificationRows } from "../../helpers/notification-delivery";
import { chainPlan, enqueuePlan, proposePlan, withPlanFixture } from "../../helpers/plans";
import type { PlanDoc, PlanQuestionDoc } from "../../helpers/plans";
import { cliPath } from "../../helpers/worker";
import type { WorkerFixture } from "../../helpers/worker";
import { cliReadJson, cliRuns, pollCli, singleJson } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

/**
 * The supervisor passes when the worker starts and then every 5 s
 * (`PlanSupervisor.start`). Waiting this long after an un-paused plan got its
 * question covers at least two more passes.
 */
const QUIET_MS = 12_000;

type ShownPlan = PlanDoc & { paused: boolean };

/** `worker plans <args> --json`: assert the exit code and return the one JSON object. */
async function plans<T = Record<string, unknown>>(
  worker: WorkerFixture,
  args: string[],
  exitCode = 0,
): Promise<T> {
  const result = await worker.runCli(["worker", "plans", ...args, "--json"]);
  expect(result.exitCode, `${args.join(" ")}\n${result.stderr}`).toBe(exitCode);
  return singleJson<T>(result);
}

async function shown(worker: WorkerFixture, planId: string): Promise<ShownPlan> {
  return (await cliReadJson(worker, ["plans", "show", planId])) as ShownPlan;
}

/** Propose and enqueue a chain plan; returns the plan id and task keys. */
async function chain(worker: WorkerFixture, client: McpStdioClient, title: string) {
  const { planId } = await proposePlan(client, chainPlan(worker.repoName, title, ""));
  const [a, b] = (await enqueuePlan(client, planId)).tasks.map((task) => task.taskKey) as [
    string,
    string,
  ];
  return { planId, a, b };
}

async function cancelTask(client: McpStdioClient, taskKey: string): Promise<void> {
  expect(toolJson(await client.callTool("cancel_task", { taskKey, reason: "e2e" }))).toMatchObject({
    taskKey,
    outcome: "cancelled",
  });
}

function questionNotifications(worker: WorkerFixture) {
  return notificationRows(worker.dbPath).filter((row) => row.kind === "plan_question");
}

function waitForQuestion(worker: WorkerFixture, planId: string): Promise<ShownPlan> {
  return pollCli(worker, `a question on ${planId}`, async () => {
    const plan = await shown(worker, planId);
    return plan.questions.length > 0 ? plan : undefined;
  });
}

const eventKinds = (plan: PlanDoc) => plan.events.map((event) => event.kind);

cliTest(
  "a paused plan ignores a cancelled dependency until resume, then handles it once",
  () =>
    withPlanFixture({}, async (worker, client) => {
      const paused = await chain(worker, client, "Paused plan");
      // Same worker, same event, never paused: proves the supervisor is passing.
      const control = await chain(worker, client, "Control plan");
      const { planId } = paused;

      expect(await plans(worker, ["pause", planId])).toEqual({
        planId,
        paused: true,
        changed: true,
      });
      expect(await plans(worker, ["pause", planId])).toMatchObject({
        paused: true,
        changed: false,
      });
      expect(toolJson(await client.callTool("pause_plan", { planId }))).toMatchObject({
        paused: true,
        changed: false,
      });

      await cancelTask(client, paused.a);
      await cancelTask(client, control.a);
      worker.start();
      await worker.waitForReady();
      await waitForQuestion(worker, control.planId);
      await Bun.sleep(QUIET_MS);

      const quiet = await shown(worker, planId);
      expect(quiet).toMatchObject({ status: "active", paused: true, questions: [] });
      expect(eventKinds(quiet)).not.toContain("dependents_blocked");
      expect(eventKinds(quiet)).not.toContain("question_asked");
      // Only the control plan's question was notified.
      expect(questionNotifications(worker)).toHaveLength(1);

      expect(toolJson(await client.callTool("resume_plan", { planId }))).toMatchObject({
        planId,
        paused: false,
        changed: true,
      });
      await waitForQuestion(worker, planId);
      await Bun.sleep(QUIET_MS);

      const resumed = await shown(worker, planId);
      expect(resumed.paused).toBe(false);
      expect(resumed.questions).toHaveLength(1);
      expect(resumed.questions[0]).toMatchObject({
        status: "open",
        askedBy: "rules",
        taskKey: paused.a,
      });
      const kinds = eventKinds(resumed);
      expect(
        kinds.filter((kind) =>
          ["paused", "resumed", "dependents_blocked", "question_asked"].includes(kind),
        ),
      ).toEqual(["paused", "resumed", "dependents_blocked", "question_asked"]);
      expect(questionNotifications(worker).map((row) => row.group_key)).toContain(
        `plan_question:${resumed.questions[0]!.id}`,
      );
      expect(questionNotifications(worker).map((row) => row.count)).toEqual([1, 1]);
      expect(await cliRuns(worker, paused.b)).toHaveLength(0);
      expect(worker.agentInvocations()).toEqual([]);
    }),
  180_000,
);

cliTest(
  "a draft or cancelled plan cannot be paused or resumed",
  () =>
    withPlanFixture({}, async (worker, client) => {
      const draft = (await proposePlan(client, chainPlan(worker.repoName, "Draft plan", "")))
        .planId;
      const cancelled = (await chain(worker, client, "Cancelled plan")).planId;
      // Positive control: the same plan could be paused while it was active.
      expect(await plans(worker, ["pause", cancelled])).toMatchObject({ changed: true });
      await plans(worker, ["cancel", cancelled]);

      for (const planId of [draft, cancelled]) {
        for (const action of ["pause", "resume"]) {
          expect(await plans(worker, [action, planId], 1)).toMatchObject({
            errorCode: "invalid_arguments",
            message: expect.stringContaining("only an active plan can be paused or resumed"),
          });
        }
      }
      expect(await plans(worker, ["pause", "plan_missing"], 1)).toMatchObject({
        errorCode: "not_found",
      });
    }),
  120_000,
);

cliTest(
  "CLI questions, answer and cancel against a running worker",
  () =>
    withPlanFixture({}, async (worker, client) => {
      const { planId, a, b } = await chain(worker, client, "Answered plan");
      await cancelTask(client, a);
      worker.start();
      await worker.waitForReady();
      await waitForQuestion(worker, planId);

      const listed = await plans<{ questions: PlanQuestionDoc[] }>(worker, ["questions", planId]);
      expect(listed).toMatchObject({ planId });
      expect(listed.questions).toHaveLength(1);
      expect(listed.questions[0]).toMatchObject({
        status: "open",
        askedBy: "rules",
        taskKey: a,
        options: ["Retry a", "Run the dependents without it", "Cancel the plan"],
      });
      const questionId = listed.questions[0]!.id;

      // Paused, so the answer cannot start a supervisor turn before the cancel.
      // Also covers `resume` through the CLI, in both outcomes.
      expect(await plans(worker, ["pause", planId])).toMatchObject({ changed: true });
      expect(await plans(worker, ["resume", planId])).toEqual({
        planId,
        paused: false,
        changed: true,
      });
      expect(await plans(worker, ["resume", planId])).toMatchObject({ changed: false });
      expect(await plans(worker, ["pause", planId])).toMatchObject({ changed: true });

      const answer = ["--answer", "Run b without a"];
      expect(
        await plans(worker, ["answer", planId, String(questionId + 1000), ...answer], 1),
      ).toMatchObject({ errorCode: "not_found" });
      expect(await plans(worker, ["answer", planId, String(questionId), ...answer])).toEqual({
        planId,
        questionId,
        status: "answered",
        answeredBy: "cli",
      });
      expect(
        await plans(worker, ["answer", planId, String(questionId), ...answer], 1),
      ).toMatchObject({
        errorCode: "conflict",
        message: expect.stringContaining(`question ${questionId} was already answered`),
      });
      expect(await plans(worker, ["questions", planId])).toMatchObject({ questions: [] });
      expect(await plans(worker, ["questions", planId, "--status", "answered"])).toMatchObject({
        questions: [{ id: questionId, status: "answered", answer: "Run b without a" }],
      });
      expect(
        questionNotifications(worker).find((row) => row.group_key === `plan_question:${questionId}`)
          ?.resolved_at,
      ).toEqual(expect.any(Number));

      expect(await plans(worker, ["cancel", planId])).toMatchObject({
        status: "cancelled",
        cancelled: [b],
        running: [],
      });
      const plan = await shown(worker, planId);
      expect(plan.status).toBe("cancelled");
      expect(plan.tasks.map((task) => task.status)).toEqual(["cancelled", "cancelled"]);
      expect(await cliRuns(worker, b)).toHaveLength(0);
      expect(worker.agentInvocations()).toEqual([]);
    }),
  180_000,
);
