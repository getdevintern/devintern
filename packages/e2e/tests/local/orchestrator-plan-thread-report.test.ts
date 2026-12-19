/**
 * Orchestrator plans that report back to a T3 Code thread, fully offline.
 *
 * A plan proposed (or enqueued) by an agent inside a T3 Code thread records
 * `T3CODE_THREAD_ID`, `T3CODE_CLI_PATH`, and `T3CODE_HOME`. The worker's thread
 * reporter then runs `t3 thread show <id> --json` and, if the thread is not
 * archived and has no pending question, `t3 thread send <id> -` once for the
 * plan's final report or for a question. Here `T3CODE_CLI_PATH` is
 * `providers/fake-t3-cli.ts`; no real `t3` is on `PATH`. The plan's own tasks
 * send no per-task messages.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { McpStdioClient, toolJson } from "../../helpers/mcp-client";
import {
  planThreadRows,
  SEND_LOG,
  TITLE_DECOY,
  withPlanThreadFixture,
} from "../../helpers/plan-thread";
import type { PlanThreadContext } from "../../helpers/plan-thread";
import { chainPlan, enqueuePlan, getPlan, proposePlan, waitForPlan } from "../../helpers/plans";
import type { PlanDoc } from "../../helpers/plans";
import { pollCli } from "../../helpers/worker-cli-state";
import { cliPath } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const READY = { pendingRequestCount: 0, archived: false } as const;
const CONTRACT = "Keep the greeting in one place.";

/** Let the reporter (a 2 s tick) run more passes, and show nothing else was sent. */
const SETTLE_MS = 6_000;

/** Every call names the thread, show comes before send, and the child env is stripped. */
function expectOneSend(context: PlanThreadContext, threadId: string): string {
  const { t3, t3Home, diagnostics } = context;
  const calls = t3.invocations();
  expect(
    calls.map((call) => call.argv.slice(0, 3).join(" ")),
    diagnostics(),
  ).toEqual([`thread show ${threadId}`, `thread send ${threadId}`]);
  expect(calls[0]!.argv).toEqual(["thread", "show", threadId, "--json"]);
  expect(calls[1]!.argv).toEqual(["thread", "send", threadId, "-"]);
  // Only the captured home survives; the env decoy and the thread vars do not.
  for (const call of calls) expect(call.t3Env).toEqual({ T3CODE_HOME: t3Home });
  return calls[1]!.stdin;
}

async function startWorker(context: PlanThreadContext): Promise<void> {
  context.worker.start();
  await context.worker.waitForReady();
}

cliTest(
  "a plan proposed from a thread reports its completion once: show before send, redacted, capped",
  () =>
    withPlanThreadFixture(async (context) => {
      const { worker, t3, client, diagnostics } = context;
      t3.setThread("thread-plan", READY);
      const planId = await context.proposeFile(
        chainPlan(worker.repoName, `Greeting ${TITLE_DECOY}`, CONTRACT),
        context.threadEnv("thread-plan"),
      );
      // The proposer's thread is kept: enqueue from a shell without T3 variables.
      await context.plans(["enqueue", planId]);
      await startWorker(context);

      await worker.waitForOutput(SEND_LOG, 200_000, "the plan report to the thread");
      expect(
        (await waitForPlan(client, { planId, timeoutSeconds: 60 })).reason,
        diagnostics(),
      ).toBe("completed");
      await Bun.sleep(SETTLE_MS);

      const message = expectOneSend(context, "thread-plan");
      expect(message).toContain(`[DevIntern automated result] Plan ${planId}`);
      expect(message).toContain("Outcome: completed (2 of 2 tasks done)");
      expect(message).toContain("Greeting");
      expect(message).toContain("- a Greeting");
      expect(message).toContain("- b Greeting");
      expect(message.length).toBeLessThanOrEqual(4_000);
      expect(message).not.toContain(TITLE_DECOY);
      expect(message).not.toMatch(/ghp_|glpat-|xox[bp]-|Bearer |sk-[A-Za-z0-9]{10}/);
      // The tasks themselves reported nothing: one send in all, for the plan.
      expect(t3.calls("send"), diagnostics()).toHaveLength(1);
      expect(planThreadRows(worker.dbPath, planId)).toMatchObject([
        { event_key: "end", status: "sent" },
      ]);
    }),
  400_000,
);

cliTest(
  "MCP propose_plan with thread_id reports the completion once",
  () =>
    withPlanThreadFixture(async (context) => {
      const { worker, t3, diagnostics } = context;
      t3.setThread("thread-mcp", READY);
      // This MCP server has the CLI path and home but no T3CODE_THREAD_ID: only
      // the `thread_id` argument names the thread.
      const client = new McpStdioClient(worker.workspaceDir, {
        ...worker.env,
        T3CODE_CLI_PATH: t3.path,
        T3CODE_HOME: context.t3Home,
      });
      try {
        await client.initialize();
        const proposed = await proposePlan(client, {
          ...chainPlan(worker.repoName, "MCP thread plan", CONTRACT),
          thread_id: "thread-mcp",
        });
        expect(proposed.warnings).toEqual([]);
        expect(await enqueuePlan(client, proposed.planId)).toMatchObject({ status: "active" });
        await startWorker(context);
        await worker.waitForOutput(SEND_LOG, 120_000, "the plan report to the thread");
        await Bun.sleep(SETTLE_MS);
        expect(t3.calls("send"), diagnostics()).toHaveLength(1);
        const message = expectOneSend(context, "thread-mcp");
        expect(message).toContain(`Plan ${proposed.planId}`);
        expect(message).toContain("Outcome: completed (2 of 2 tasks done)");
      } finally {
        await client.close();
      }
    }),
  240_000,
);

/** Propose from a thread, cancel `a` before the worker starts, and wait for the question. */
async function planWithOpenQuestion(
  context: PlanThreadContext,
  threadId: string,
): Promise<{ planId: string; plan: PlanDoc }> {
  const { worker, client } = context;
  const planId = await context.proposeFile(
    chainPlan(worker.repoName, "Question plan", CONTRACT),
    context.threadEnv(threadId),
  );
  const [a] = (await enqueuePlan(client, planId)).tasks.map((task) => task.taskKey);
  expect(
    toolJson(await client.callTool("cancel_task", { taskKey: a, reason: "e2e" })),
  ).toMatchObject({ outcome: "cancelled" });
  await startWorker(context);
  const plan = await pollCli<PlanDoc>(worker, "the rules question", async () => {
    const current = await getPlan(client, planId);
    return current.questions.length > 0 ? current : undefined;
  });
  return { planId, plan };
}

cliTest(
  "a cancelled dependency sends one question message, no separate blocker message",
  () =>
    withPlanThreadFixture(async (context) => {
      const { worker, t3, client, diagnostics } = context;
      t3.setThread("thread-ask", READY);
      const { planId, plan } = await planWithOpenQuestion(context, "thread-ask");
      const question = plan.questions[0]!;
      await worker.waitForOutput(SEND_LOG, 60_000, "the question message");
      await Bun.sleep(SETTLE_MS);

      const message = expectOneSend(context, "thread-ask");
      expect(message).toContain(`[DevIntern automated message] Plan ${planId}`);
      expect(message).toContain("needs a decision");
      expect(message).toContain(`Question ${question.id}: ${question.question}`);
      for (const option of question.options) expect(message).toContain(`- ${option}`);
      expect(message).toContain("answer_plan_question");
      // The blocker and the question share one outbox row.
      expect(planThreadRows(worker.dbPath, planId), diagnostics()).toMatchObject([
        { event_key: `question:${question.id}`, kind: "question", status: "sent" },
      ]);

      // Cancelling ends the plan with a cancelled report, which tells the thread nothing more.
      expect(
        toolJson(await client.callTool("cancel_plan", { planId, reason: "e2e stop" })),
      ).toMatchObject({ status: "cancelled" });
      await Bun.sleep(SETTLE_MS);
      expect(t3.calls("send"), diagnostics()).toHaveLength(1);
      expect(planThreadRows(worker.dbPath, planId)).toHaveLength(1);
    }),
  240_000,
);

cliTest(
  "a question dismissed before delivery is dropped, not sent",
  () =>
    withPlanThreadFixture(async (context) => {
      const { worker, t3, diagnostics } = context;
      // The thread is waiting for the user, so the reporter holds the message.
      t3.setThread("thread-held", { pendingRequestCount: 1, archived: false });
      const { planId, plan } = await planWithOpenQuestion(context, "thread-held");
      const question = plan.questions[0]!;
      await worker.waitFor("the reporter to look at the thread", () =>
        t3.calls("show").length > 0 ? true : undefined,
      );
      expect(t3.calls("send"), diagnostics()).toHaveLength(0);

      await context.plans(["dismiss", planId, String(question.id), "--reason", "e2e"]);
      t3.setThread("thread-held", READY);
      // The retry is due after a 30 s backoff; the row is dropped, not sent.
      await worker.waitFor(
        "the held question to be dropped",
        () =>
          planThreadRows(worker.dbPath, planId).find(
            (row) => row.event_key === `question:${question.id}` && row.status === "dropped",
          ),
        90_000,
      );
      await Bun.sleep(SETTLE_MS);
      expect(t3.calls("send"), diagnostics()).toHaveLength(0);
      expect(t3.calls("show"), diagnostics()).toHaveLength(1);
    }),
  240_000,
);

cliTest(
  "enqueue --no-notify-thread opts a proposed plan out; propose --no-notify-thread records no thread",
  () =>
    withPlanThreadFixture(async (context) => {
      const { worker, t3, client, diagnostics } = context;
      t3.setThread("thread-quiet", READY);
      t3.setThread("thread-loud", READY);
      const threadEnv = context.threadEnv("thread-quiet");
      // Proposed from a thread, then opted out at enqueue.
      const optedOut = await context.proposeFile(
        chainPlan(worker.repoName, "Opted out plan", CONTRACT),
        threadEnv,
      );
      await context.plans(["enqueue", optedOut, "--no-notify-thread"]);
      // Opted out at propose: an enqueue from a thread cannot add one.
      const neverRecorded = await context.proposeFile(
        chainPlan(worker.repoName, "Never recorded plan", CONTRACT),
        threadEnv,
        ["--no-notify-thread"],
      );
      await context.plans(["enqueue", neverRecorded], context.threadEnv("thread-quiet"));
      // A plan that does report proves the reporter ran.
      const loud = await context.proposeFile(
        chainPlan(worker.repoName, "Loud plan", CONTRACT),
        context.threadEnv("thread-loud"),
      );
      await context.plans(["enqueue", loud]);

      await startWorker(context);
      await worker.waitForOutput(SEND_LOG, 200_000, "the loud plan's report");
      for (const planId of [optedOut, neverRecorded]) {
        expect(
          (await waitForPlan(client, { planId, timeoutSeconds: 120 })).reason,
          diagnostics(),
        ).toBe("completed");
      }
      await Bun.sleep(SETTLE_MS);

      const calls = t3.invocations();
      expect(calls.length, diagnostics()).toBeGreaterThan(0);
      for (const call of calls) expect(call.argv[2], diagnostics()).toBe("thread-loud");
      expect(t3.calls("send")).toHaveLength(1);
      expect(t3.calls("send")[0]!.stdin).toContain(`Plan ${loud}`);
      expect(planThreadRows(worker.dbPath, optedOut)).toEqual([]);
      expect(planThreadRows(worker.dbPath, neverRecorded)).toEqual([]);
    }),
  400_000,
);
