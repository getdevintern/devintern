/**
 * Real supervisor turns, offline (`docs/code/orchestrator.md`, "The
 * supervisor"): a `devintern worker` starts the harness CLI with its MCP config,
 * and a scripted agent (`helpers/fake-supervisor-agent.ts`) drives the plan
 * through the socket bridge back into that worker.
 */

import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { notificationRows } from "../../helpers/notification-delivery";
import { chainPlan, enqueuePlan, proposePlan, withPlanFixture } from "../../helpers/plans";
import type { PlanDoc } from "../../helpers/plans";
import type { McpStdioClient } from "../../helpers/mcp-client";
import {
  installSupervisorAgent,
  supervisorEntries,
  UNSANDBOXED_ASSISTANT_TOML,
} from "../../helpers/supervisor-script";
import { unixSocketSkipReason } from "../../helpers/unix-socket";
import { cliPath } from "../../helpers/worker";
import type { WorkerFixture } from "../../helpers/worker";
import { cliReadJson, cliRuns, pollCli, singleJson } from "../../helpers/worker-cli-state";

const cliMissing = !existsSync(cliPath);
// Every turn reaches its plan tools over the MCP bridge's Unix socket.
const noSockets = await unixSocketSkipReason();
if (noSockets && !cliMissing) {
  console.warn(`Skipping the supervisor turn tests: ${noSockets}`);
}
const socketNote = noSockets ? ` [skipped: ${noSockets}]` : "";

/** A test that runs a supervisor turn through the built CLI. */
function turnTest(name: string, fn: () => Promise<void>, timeoutMs: number): void {
  test.skipIf(cliMissing || noSockets !== undefined)(`${name}${socketNote}`, fn, timeoutMs);
}

const FAIL_MARKER = "E2EFAILONCESTEPA";
/** The supervisor passes every 5 s, so this covers at least two more passes. */
const QUIET_MS = 12_000;

const withSupervisorFixture = (
  fn: (worker: WorkerFixture, client: McpStdioClient) => Promise<void>,
) => withPlanFixture({ workspaceTomlExtra: UNSANDBOXED_ASSISTANT_TOML }, fn);

type ShownPlan = Omit<PlanDoc, "events"> & {
  events: Array<{ kind: string; actor: string; detail: Record<string, unknown> }>;
  supervisor: {
    turns: number;
    personTurns: number;
    instructions: Array<{ message: string; reply?: string; handledAt?: number }>;
  };
};

async function shown(worker: WorkerFixture, planId: string): Promise<ShownPlan> {
  return (await cliReadJson(worker, ["plans", "show", planId])) as ShownPlan;
}

function waitForPlanState(
  worker: WorkerFixture,
  planId: string,
  what: string,
  done: (plan: ShownPlan) => boolean,
): Promise<ShownPlan> {
  return pollCli(
    worker,
    what,
    async () => {
      const plan = await shown(worker, planId);
      return done(plan) ? plan : undefined;
    },
    120_000,
  );
}

const eventsOfKind = (plan: ShownPlan, kind: string) =>
  plan.events.filter((event) => event.kind === kind);

/** `a` then `b`, with `a` marked to fail its first run when asked to. */
async function enqueueChain(
  worker: WorkerFixture,
  client: McpStdioClient,
  title: string,
  failingA: boolean,
) {
  const input = chainPlan(worker.repoName, title, "");
  if (failingA) input.tasks[0]!.brief += `\n${FAIL_MARKER}\n`;
  const { planId } = await proposePlan(client, input);
  const [a, b] = (await enqueuePlan(client, planId)).tasks.map((task) => task.taskKey) as [
    string,
    string,
  ];
  return { planId, a, b };
}

/** The turn went through the harness command line the docs and harness promise. */
function expectHarnessFlags(worker: WorkerFixture): void {
  const [turn] = supervisorEntries(worker, "turn");
  expect(turn!.flags).toEqual(
    expect.arrayContaining([
      "--output-format",
      "stream-json",
      "--mcp-config",
      "--strict-mcp-config",
    ]),
  );
}

turnTest(
  "a failed task gets one supervisor turn that retries it, and the plan completes",
  () =>
    withSupervisorFixture(async (worker, client) => {
      const reason = "The fixture failure was a one-off, so a second run should pass.";
      const reply = "I re-queued a; b can follow it.";
      const { planId, a, b } = await enqueueChain(worker, client, "Retried plan", true);
      installSupervisorAgent(worker, {
        failOnceMarker: FAIL_MARKER,
        turns: [
          {
            calls: [{ tool: "get_plan" }, { tool: "retry_task", arguments: { task: "a", reason } }],
            reply,
          },
        ],
      });
      worker.start();
      await worker.waitForReady();
      const plan = await waitForPlanState(
        worker,
        planId,
        "the retried plan to complete with its report",
        (current) =>
          current.status === "completed" &&
          current.report !== undefined &&
          notificationRows(worker.dbPath).some((row) => row.group_key === `plan_report:${planId}`),
      );

      expectHarnessFlags(worker);
      expect(supervisorEntries(worker, "turn")).toHaveLength(1);
      expect(supervisorEntries(worker, "turn")[0]!.prompt).toContain("Retried plan first step");
      const [tools] = supervisorEntries(worker, "tools");
      expect(tools!.names).toEqual(expect.arrayContaining(["get_plan", "retry_task"]));
      expect(tools!.names).not.toContain("propose_plan");
      const calls = supervisorEntries(worker, "call");
      expect(calls.map((call) => [call.tool, call.isError])).toEqual([
        ["get_plan", false],
        ["retry_task", false],
      ]);
      const seen = JSON.parse(calls[0]!.text) as PlanDoc;
      expect(seen.id).toBe(planId);
      expect(seen.tasks.map((task) => [task.localId, task.status])).toEqual([
        ["a", "failed"],
        ["b", "pending"],
      ]);

      expect(plan.supervisor).toMatchObject({ turns: 1, personTurns: 0 });
      expect(eventsOfKind(plan, "supervisor_turn")).toHaveLength(1);
      expect(eventsOfKind(plan, "supervisor_retry").map((event) => event.detail)).toEqual([
        { taskKey: a, localId: "a", reason },
      ]);
      expect(eventsOfKind(plan, "supervisor_turn_done").map((event) => event.detail)).toEqual([
        { turn: 1, applied: 1, asked: 0, refused: 0, reason: reply },
      ]);
      // The rules asked about the blocked dependent; the restart closed that question.
      expect(plan.questions.filter((question) => question.status === "open")).toEqual([]);

      const aRuns = await cliRuns(worker, a);
      expect(aRuns.map((run) => run.status)).toEqual(["failed", "succeeded"]);
      const bRuns = await cliRuns(worker, b);
      expect(bRuns.map((run) => run.status)).toEqual(["succeeded"]);
      expect(bRuns[0]!.startedAt).toBeGreaterThanOrEqual(aRuns[1]!.finishedAt!);
      expect(plan.report).toMatchObject({ outcome: "completed" });

      await Bun.sleep(QUIET_MS);
      expect(supervisorEntries(worker, "turn")).toHaveLength(1);
      expect(
        notificationRows(worker.dbPath).filter((row) => row.kind === "plan_report"),
      ).toHaveLength(1);
    }),
  240_000,
);

turnTest(
  "a refused cancel_task cancels nothing and becomes one question for a person",
  () =>
    withSupervisorFixture(async (worker, client) => {
      const { planId, b } = await enqueueChain(worker, client, "Refused plan", true);
      installSupervisorAgent(worker, {
        failOnceMarker: FAIL_MARKER,
        turns: [
          {
            calls: [{ tool: "cancel_task", arguments: { task: "b", reason: "no longer needed" } }],
            reply: "I asked about cancelling b.",
          },
        ],
      });
      worker.start();
      await worker.waitForReady();
      await waitForPlanState(worker, planId, "the supervisor turn to end", (plan) =>
        plan.events.some((event) => event.kind === "supervisor_turn_done"),
      );
      await Bun.sleep(QUIET_MS);

      const [call] = supervisorEntries(worker, "call");
      expect(call).toMatchObject({ tool: "cancel_task", isError: true });
      expect(call!.text).toContain("a question was raised for a person instead");
      expect(supervisorEntries(worker, "turn")).toHaveLength(1);
      const plan = await shown(worker, planId);
      const asked = plan.questions.filter((question) => question.askedBy !== "rules");
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ status: "open", askedBy: `supervisor:${planId}` });
      expect(asked[0]!.question).toContain("`cancel_task` (task: b");
      expect(eventsOfKind(plan, "action_refused")).toHaveLength(1);
      expect(eventsOfKind(plan, "supervisor_turn_done")[0]!.detail).toMatchObject({
        applied: 0,
        refused: 1,
      });
      expect(plan.status).toBe("active");
      expect(plan.tasks.map((task) => task.status)).toEqual(["failed", "pending"]);
      expect(await cliRuns(worker, b)).toHaveLength(0);
      expect(worker.injectedRows().find((row) => row.task_key === b)?.status).toBe("pending");
    }),
  180_000,
);

turnTest(
  "ask_question shows its recommendation in the CLI and the inbox; an invalid one keeps the question",
  () =>
    withSupervisorFixture(async (worker, client) => {
      const { planId } = await enqueueChain(worker, client, "Asked plan", true);
      const options = ["Retry a", "Drop b"];
      const recommendation = { option: "Retry a", reason: "The failure looks like a one-off." };
      const ask = (question: string, recommendedOption: string) => ({
        tool: "ask_question",
        arguments: {
          planId,
          question,
          options,
          recommendedOption,
          recommendationReason: recommendation.reason,
        },
      });
      installSupervisorAgent(worker, {
        failOnceMarker: FAIL_MARKER,
        turns: [
          {
            calls: [ask("How to go on?", "Retry a"), ask("And after that?", "Something else")],
            reply: "I asked how to go on.",
          },
        ],
      });
      worker.start();
      await worker.waitForReady();
      const plan = await waitForPlanState(worker, planId, "the supervisor turn to end", (current) =>
        current.events.some((event) => event.kind === "supervisor_turn_done"),
      );

      const calls = supervisorEntries(worker, "call");
      expect(calls.map((call) => call.isError)).toEqual([false, false]);
      expect(calls[1]!.text).toContain("recommendedOption must be one of the options");
      const asked = plan.questions.filter((question) => question.askedBy !== "rules");
      expect(asked).toMatchObject([
        { question: "How to go on?", status: "open", options, recommendation },
        { question: "And after that?", status: "open", options },
      ]);
      expect(asked[1]).not.toHaveProperty("recommendation");

      const listed = await worker.runCli(["worker", "plans", "questions", planId]);
      expect(listed.exitCode, listed.stderr).toBe(0);
      expect(listed.stdout).toContain(
        `      - Drop b\n      Recommended: Retry a\n      Why: ${recommendation.reason}\n`,
      );
      expect(listed.stdout.match(/Recommended:/g)).toHaveLength(1);
      const inbox = notificationRows(worker.dbPath).find(
        (row) => row.group_key === `plan_question:${asked[0]!.id}`,
      );
      expect(inbox?.body).toBe(
        `How to go on?\nRecommended: Retry a\nWhy: ${recommendation.reason}`,
      );
    }),
  180_000,
);

turnTest(
  "CLI instruct starts a turn with the message and stores the reply; refusals start none",
  () =>
    withSupervisorFixture(async (worker, client) => {
      const message = "Tell b to keep the greeting on one line (E2EINSTRUCTMARKER).";
      const reply = "I updated b's brief so the greeting stays on one line.";
      const draft = (await proposePlan(client, chainPlan(worker.repoName, "Draft plan", "")))
        .planId;
      const { planId, a } = await enqueueChain(worker, client, "Instructed plan", false);
      installSupervisorAgent(worker, {
        turns: [
          {
            calls: [
              {
                tool: "update_task",
                arguments: {
                  task: "b",
                  brief: `${chainPlan("", "", "").tasks[1]!.brief}\nKeep the greeting on one line.`,
                  reason: "Asked by the person",
                },
              },
            ],
            reply,
          },
        ],
      });
      // `a` stays running, so the plan stays active and nothing but the instruction needs a turn.
      const gate = join(worker.root, "agent-gate");
      worker.env.E2E_AGENT_GATE = gate;
      worker.start();
      await worker.waitForReady();
      await pollCli(worker, "a to be running", async () =>
        worker.agentTimeline().some((event) => event.event === "start") ? true : undefined,
      );

      const instruct = async (id: string, text: string, exitCode: number) => {
        const result = await worker.runCli([
          "worker",
          "plans",
          "instruct",
          id,
          "--message",
          text,
          "--json",
        ]);
        expect(result.exitCode, result.stderr).toBe(exitCode);
        return singleJson(result);
      };
      expect(await instruct(draft, message, 1)).toMatchObject({
        errorCode: "conflict",
        message: expect.stringContaining("is draft"),
      });
      expect(await instruct(planId, "   ", 1)).toMatchObject({ errorCode: "invalid_arguments" });
      expect((await worker.runCli(["worker", "plans", "pause", planId])).exitCode).toBe(0);
      expect(await instruct(planId, message, 1)).toMatchObject({
        errorCode: "conflict",
        message: expect.stringContaining("is paused"),
      });
      expect((await worker.runCli(["worker", "plans", "resume", planId])).exitCode).toBe(0);
      await Bun.sleep(QUIET_MS);
      expect(supervisorEntries(worker, "turn")).toEqual([]);
      for (const id of [draft, planId]) {
        expect((await shown(worker, id)).supervisor.instructions).toEqual([]);
      }

      expect(await instruct(planId, message, 0)).toMatchObject({ planId, status: "recorded" });
      const plan = await waitForPlanState(
        worker,
        planId,
        "the instruction reply",
        (current) => current.supervisor.instructions[0]?.reply !== undefined,
      );
      expectHarnessFlags(worker);
      expect(supervisorEntries(worker, "turn")).toHaveLength(1);
      expect(supervisorEntries(worker, "turn")[0]!.prompt).toContain(message);
      expect(supervisorEntries(worker, "call")).toMatchObject([
        { tool: "update_task", isError: false },
      ]);
      expect(plan.supervisor).toMatchObject({
        turns: 0,
        personTurns: 1,
        instructions: [{ message, reply, handledAt: expect.any(Number) }],
      });
      expect(plan.questions).toEqual([]);
      expect((await cliRuns(worker, a)).map((run) => run.status)).toEqual(["in_progress"]);

      writeFileSync(gate, "open\n");
      await waitForPlanState(worker, planId, "the plan to complete", (current) => {
        return current.status === "completed";
      });
      expect(supervisorEntries(worker, "turn")).toHaveLength(1);
    }),
  240_000,
);
