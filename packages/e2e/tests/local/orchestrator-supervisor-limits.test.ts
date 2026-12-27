/**
 * What bounds a supervisor turn and what it may change, offline
 * (`docs/code/orchestrator.md`, "The supervisor" and "Pause, resume, and
 * limits"): the per-task turn cap, a brief rewrite with an added dependency,
 * and a turn that hits a usage limit. A real `devintern worker` runs the
 * scripted turns of `helpers/fake-supervisor-agent.ts` behind a refusing proxy.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  chainPlan,
  enqueuePlan,
  planBrief,
  proposePlan,
  withPlanFixture,
} from "../../helpers/plans";
import type { McpStdioClient } from "../../helpers/mcp-client";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import { eventsOf, waitForShownPlan } from "../../helpers/supervised-pr-plans";
import type { ShownPlan } from "../../helpers/supervised-pr-plans";
import {
  installSupervisorAgent,
  supervisorEntries,
  UNSANDBOXED_ASSISTANT_TOML,
} from "../../helpers/supervisor-script";
import { unixSocketSkipReason } from "../../helpers/unix-socket";
import { cliPath } from "../../helpers/worker";
import type { WorkerFixture, WorkerFixtureOptions } from "../../helpers/worker";
import { cliQueue, cliReadJson, cliRuns, pollCli } from "../../helpers/worker-cli-state";

const cliMissing = !existsSync(cliPath);
// Every turn reaches its plan tools over the MCP bridge's Unix socket.
const noSockets = await unixSocketSkipReason();
if (noSockets && !cliMissing) {
  console.warn(`Skipping the supervisor limit tests: ${noSockets}`);
}
const socketNote = noSockets ? ` [skipped: ${noSockets}]` : "";

const FAIL_MARKER = "E2EFAILSTEPA";
/** The supervisor passes every 5 s, so this covers at least two more passes. */
const QUIET_MS = 12_000;

interface LimitFixtureOptions extends WorkerFixtureOptions {
  /** Extra `[orchestrator]` keys. */
  orchestrator?: string;
}

/** A plan fixture whose worker reaches no network; skipped without a CLI build or sockets. */
function turnTest(
  name: string,
  { orchestrator = "", ...options }: LimitFixtureOptions,
  fn: (worker: WorkerFixture, client: McpStdioClient) => Promise<void>,
): void {
  const run = async () => {
    const proxy = await startRecordingProxy();
    try {
      // The plan fixture ends on its own `[orchestrator]` table, so the extra keys go first.
      const workspaceTomlExtra = `${orchestrator}\n\n${UNSANDBOXED_ASSISTANT_TOML}`;
      await withPlanFixture({ ...options, workspaceTomlExtra }, async (worker, client) => {
        Object.assign(worker.env, proxyEnvironment(proxy.url));
        await fn(worker, client);
        expect(proxy.requests()).toEqual([]);
      });
    } finally {
      await proxy.close();
    }
  };
  test.skipIf(cliMissing || noSockets !== undefined)(`${name}${socketNote}`, run, 300_000);
}

/** A one-task plan whose task carries {@link FAIL_MARKER}. */
async function enqueueFailing(worker: WorkerFixture, client: McpStdioClient, title: string) {
  const input = chainPlan(worker.repoName, title, "");
  const task = input.tasks[0]!;
  task.brief += `\n${FAIL_MARKER}\n`;
  const { planId } = await proposePlan(client, { ...input, tasks: [task] });
  const key = (await enqueuePlan(client, planId)).tasks[0]!.taskKey;
  return { planId, key };
}

const retryA = (reason: string) => ({ tool: "retry_task", arguments: { task: "a", reason } });

const runStatuses = async (worker: WorkerFixture, key: string) =>
  (await cliRuns(worker, key)).map((run) => run.status);

const supervisorOf = (plan: ShownPlan) =>
  plan.supervisor as ShownPlan["supervisor"] & { personTurns: number };

turnTest(
  "e2e-orchestrator-supervisor-turn-cap: past max_turns_per_task it asks, and an answer starts a turn",
  { orchestrator: "max_turns_per_task = 1" },
  async (worker, client) => {
    const answer = "Run it once more, the fixture is fixed now (E2EANSWERMARKER).";
    const { planId, key } = await enqueueFailing(worker, client, "Capped plan");
    // The retried run fails only once the turn that retried it has ended.
    const failureGate = join(worker.root, "fail-gate");
    installSupervisorAgent(worker, {
      failOnceMarker: FAIL_MARKER,
      failures: 2,
      failureGate,
      turns: [
        { calls: [retryA("first retry")], reply: "I re-queued a." },
        { calls: [retryA("asked by the person")], reply: "I re-queued a again." },
      ],
    });
    worker.start();
    await worker.waitForReady();

    await waitForShownPlan(worker, planId, "the first turn to end", (plan) => {
      return eventsOf(plan, "supervisor_turn_done").length === 1;
    });
    writeFileSync(failureGate, "open\n");
    const capped = await waitForShownPlan(worker, planId, "the turn cap", (plan) => {
      return eventsOf(plan, "supervisor_capped").length > 0;
    });
    await Bun.sleep(QUIET_MS);
    expect(supervisorEntries(worker, "turn")).toHaveLength(1);
    expect(await runStatuses(worker, key)).toEqual(["failed", "failed"]);
    expect(eventsOf(capped, "supervisor_capped").map((event) => event.detail)).toEqual([
      {
        taskKey: key,
        reason: "reached the task's limit of 1 supervisor turns; asked a question instead",
      },
    ]);
    const open = capped.questions.filter((question) => question.status === "open");
    expect(open).toMatchObject([{ askedBy: "rules", taskKey: key }]);
    expect(open[0]!.question).toContain(
      "reached the task's limit of 1 supervisor turns (set in [orchestrator])",
    );
    expect(capped.status).toBe("active");
    expect(supervisorOf(capped)).toMatchObject({ turns: 1, personTurns: 0 });

    const answered = await worker.runCli([
      "worker",
      "plans",
      "answer",
      planId,
      String(open[0]!.id),
      "--answer",
      answer,
    ]);
    expect(answered.exitCode, answered.stderr).toBe(0);
    const plan = await waitForShownPlan(worker, planId, "the plan to complete", (current) => {
      return current.status === "completed";
    });

    const turns = supervisorEntries(worker, "turn");
    expect(turns).toHaveLength(2);
    expect(turns[0]!.prompt).not.toContain("E2EANSWERMARKER");
    expect(turns[1]!.prompt).toContain(answer);
    expect(supervisorEntries(worker, "call").map((call) => call.isError)).toEqual([false, false]);
    expect(await runStatuses(worker, key)).toEqual(["failed", "failed", "succeeded"]);
    // The answer's turn is the person's: it is not charged to either limit.
    expect(supervisorOf(plan)).toMatchObject({ turns: 1, personTurns: 1 });
    expect(eventsOf(plan, "supervisor_capped")).toHaveLength(1);
  },
);

turnTest(
  "e2e-orchestrator-supervisor-plan-repair: a rewritten brief and an added dependency reach the run",
  // Two slots, so only the added dependency keeps `b` from starting next to `c`.
  { maxConcurrency: 2, maxConcurrencyPerRepo: 2 },
  async (worker, client) => {
    const input = chainPlan(worker.repoName, "Repaired plan", "");
    const [a, b] = input.tasks as [(typeof input.tasks)[number], (typeof input.tasks)[number]];
    a.brief += `\n${FAIL_MARKER}\n`;
    b.brief += "\nE2EOLDBRIEFB\n";
    const c = {
      ...b,
      localId: "c",
      title: "Repaired plan third step",
      brief: `${planBrief("third")}\nE2EHOLDSTEPC\n`,
    };
    const { planId } = await proposePlan(client, { ...input, tasks: [a, b, c] });
    const [aKey, bKey, cKey] = (await enqueuePlan(client, planId)).tasks.map(
      (task) => task.taskKey,
    ) as [string, string, string];

    const newBrief = `${planBrief("rewritten")}\nE2ENEWBRIEFB\n`;
    const rewrite = (task: string, brief: string) => ({
      tool: "update_task",
      arguments: { task, brief, reason: `rewrite ${task}` },
    });
    const depend = (task: string, dependsOn: string) => ({
      tool: "add_plan_dependency",
      arguments: { task, dependsOn, reason: `${task} needs ${dependsOn}` },
    });
    installSupervisorAgent(worker, {
      failOnceMarker: FAIL_MARKER,
      turns: [
        {
          calls: [
            rewrite("b", newBrief),
            depend("b", "c"),
            depend("c", "b"),
            rewrite("a", `${planBrief("too late")}\nE2EREWRITEA\n`),
            retryA("the failure was a one-off"),
          ],
          reply: "I repaired the plan.",
        },
      ],
    });
    const prompts = join(worker.root, "agent-prompts.txt");
    const gate = join(worker.root, "agent-gate");
    worker.env.E2E_AGENT_PROMPT_FILE = prompts;
    worker.env.E2E_AGENT_GATE = gate;
    worker.env.E2E_AGENT_GATE_MARKER = "E2EHOLDSTEPC";
    worker.start();
    await worker.waitForReady();

    // `a` succeeded on its retry and `c` is held: `b` has a free slot and waits for `c` alone.
    await pollCli(worker, "a to succeed while c runs", async () => {
      const statuses = await Promise.all([runStatuses(worker, aKey), runStatuses(worker, cKey)]);
      return statuses.join("|") === "failed,succeeded|in_progress" ? true : undefined;
    });
    await Bun.sleep(QUIET_MS);
    expect(await cliRuns(worker, bKey)).toEqual([]);
    const queued = (await cliQueue(worker)).items.find((item) => item.taskKey === bKey);
    expect(new Set(queued?.dependsOn)).toEqual(new Set([aKey, cKey]));
    expect(queued?.dependencyState).toBe("waiting");
    expect(queued?.dependencyReason).toContain(cKey);

    const calls = supervisorEntries(worker, "call");
    expect(calls.map((call) => [call.tool, call.isError])).toEqual([
      ["update_task", false],
      ["add_plan_dependency", false],
      ["add_plan_dependency", true],
      ["update_task", true],
      ["retry_task", false],
    ]);
    expect(calls[2]!.text).toContain("that would make a cycle");
    expect(calls[3]!.text).toContain("only a pending task can change");

    writeFileSync(gate, "open\n");
    const plan = await waitForShownPlan(worker, planId, "the plan to complete", (current) => {
      return current.status === "completed";
    });
    const [bRun] = await cliRuns(worker, bKey);
    const [cRun] = await cliRuns(worker, cKey);
    expect(bRun!.status).toBe("succeeded");
    expect(cRun!.status).toBe("succeeded");
    expect(bRun!.startedAt).toBeGreaterThanOrEqual(cRun!.finishedAt!);

    const sent = readFileSync(prompts, "utf8");
    expect(sent).toContain("E2ENEWBRIEFB");
    expect(sent).toContain("Hello, world! (rewritten)");
    expect(sent).not.toContain("E2EOLDBRIEFB");
    expect(sent).not.toContain("Hello, world! (second)");
    // Positive control for the refused rewrite: the retried `a` got its original
    // brief (its first run fails before the prompt is recorded).
    expect(sent.split("Hello, world! (first)")).toHaveLength(2);
    expect(sent).not.toContain("E2EREWRITEA");

    expect(plan.tasks.map((task) => task.localId)).toEqual(["a", "b", "c"]);
    const full = (await cliReadJson(worker, ["plans", "show", planId])) as {
      tasks: Array<{ dependsOn: string[] }>;
    };
    expect(full.tasks.map((task) => task.dependsOn)).toEqual([[], ["a", "c"], ["a"]]);
    expect(eventsOf(plan, "supervisor_update_task").map((event) => event.detail)).toEqual([
      { taskKey: bKey, localId: "b", reason: "rewrite b" },
    ]);
    expect(eventsOf(plan, "supervisor_add_dependency").map((event) => event.detail)).toEqual([
      { taskKey: bKey, localId: "b", dependsOn: "c", reason: "b needs c" },
    ]);
    // Neither refusal is a question for a person.
    expect(eventsOf(plan, "action_refused")).toEqual([]);
    expect(eventsOf(plan, "supervisor_turn_done").map((event) => event.detail)).toEqual([
      { turn: 1, applied: 3, asked: 0, refused: 0, reason: "I repaired the plan." },
    ]);
  },
);

turnTest(
  "e2e-orchestrator-supervisor-usage-limit: a limited turn costs nothing and runs once after the limit",
  {},
  async (worker, client) => {
    const { planId, key } = await enqueueFailing(worker, client, "Limited plan");
    installSupervisorAgent(worker, {
      failOnceMarker: FAIL_MARKER,
      turns: [
        {
          calls: [],
          reply: "",
          // Longer than the test: only `clear-limit` can end the window.
          usageLimit: "Claude usage limit reached · try again in 3 hours",
        },
        { calls: [retryA("the limit is over")], reply: "I re-queued a." },
      ],
    });
    const startedAt = Date.now();
    worker.start();
    await worker.waitForReady();

    // The second event comes from a later pass, which looked at the pending work and held it.
    const waiting = await waitForShownPlan(worker, planId, "the supervisor to wait", (plan) => {
      return eventsOf(plan, "supervisor_waiting").length === 2;
    });
    await Bun.sleep(QUIET_MS);
    expect(supervisorEntries(worker, "turn")).toHaveLength(1);
    const [during, later] = eventsOf(waiting, "supervisor_waiting");
    expect(during!.detail.reason).toContain("hit its usage limit during the turn");
    expect(later!.detail.reason).toContain("Claude Code is usage-limited until");
    // A limit read from output text is unconfirmed, so it is rechecked well
    // before the stated 3 hours; it still outlasts this test by far.
    expect(during!.detail.until).toBeGreaterThan(startedAt + 5 * 60 * 1000);
    expect(supervisorOf(waiting)).toMatchObject({
      state: "usage_limited",
      turns: 0,
      personTurns: 0,
    });
    for (const kind of ["supervisor_turn", "supervisor_turn_done", "supervisor_turn_failed"]) {
      expect(eventsOf(waiting, kind), kind).toEqual([]);
    }
    expect(waiting.questions).toEqual([]);
    expect(await runStatuses(worker, key)).toEqual(["failed"]);

    const cleared = await worker.runCli(["worker", "harness", "clear-limit", "claude-code"]);
    expect(cleared.exitCode, cleared.stderr).toBe(0);
    const plan = await waitForShownPlan(worker, planId, "the plan to complete", (current) => {
      return current.status === "completed";
    });
    await Bun.sleep(QUIET_MS);

    const turns = supervisorEntries(worker, "turn");
    expect(turns).toHaveLength(2);
    // The turn after the window is about the same failure.
    expect(turns[1]!.prompt).toContain("Limited plan first step");
    expect(supervisorOf(plan)).toMatchObject({ turns: 1, personTurns: 0 });
    expect(eventsOf(plan, "supervisor_turn").map((event) => event.detail)).toMatchObject([
      { turn: 1, charged: true, localId: "a", triggers: ["failure"] },
    ]);
    expect(eventsOf(plan, "supervisor_retry")).toHaveLength(1);
    expect(await runStatuses(worker, key)).toEqual(["failed", "succeeded"]);
  },
);
