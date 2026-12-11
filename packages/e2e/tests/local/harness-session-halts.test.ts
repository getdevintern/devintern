/**
 * Agent sessions that halt before delivery are handed back to a human.
 *
 * Drives the built CLI as claude-code (the fixture's `AGENT_HARNESS`) with the
 * deterministic agent, the offline fake Jira and a local bare remote
 * (`runAgentSession` in `packages/code/src/lib/agent/run-harness.ts`):
 *
 * - an agent that ends on open questions posts them once and records the
 *   attempt, so the retry gate holds the unchanged ticket;
 * - a max-turns diagnostic, on stdout or on stderr alone, posts an
 *   incomplete-implementation comment and moves the ticket back to To Do;
 * - neither is recorded as succeeded, and a one-shot run commits and pushes
 *   nothing;
 * - a worker reports the halted run through `worker runs --json` and saves the
 *   partial edit as a WIP commit on the task branch.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import {
  createOfflineJira,
  prepareJiraWorkspace,
  seedJiraScenario,
  statusesFor,
} from "../../helpers/offline-jira";
import { WorkerFixture } from "../../helpers/worker";
import type { FakeJiraTracker } from "../../providers/fake-jira";

const QUESTIONS_REASON = "agent needs input to continue; handed back to a human";
const MAX_TURNS_REASON = "agent reached the max turns limit; handed back to a human";
const INPUT_NEEDED_MARKER = "The agent needs input";
const INCOMPLETE_COMMENT_MARKER = "Implementation Incomplete";
const MAX_TURNS_LINE = "Error: Reached max turns (500)";
const QUESTIONS = [
  "Which option do you prefer for the greeting?",
  "Should the greeting stay in English?",
  "Should the greeting include the user name?",
];

/** One offline Jira ticket and the workspace the built CLI runs it in. */
interface Scenario {
  tracker: FakeJiraTracker;
  run: FixtureWorkspace;
  key: string;
  statuses: ReturnType<typeof statusesFor>;
  /** Comments seeded before any run. */
  seededComments: number;
}

async function withJiraScenario(body: (scenario: Scenario) => Promise<void>): Promise<void> {
  const tracker = createOfflineJira();
  const run = new FixtureWorkspace();
  try {
    const seed = await seedJiraScenario(tracker);
    const statuses = statusesFor(tracker);
    await prepareJiraWorkspace(run, tracker, seed, statuses);
    const key = seed.issue.key;
    const seededComments = (await tracker.listComments(key)).length;
    await body({ tracker, run, key, statuses, seededComments });
    expect(tracker.unexpectedRequests).toEqual([]);
  } finally {
    try {
      await tracker.cleanup();
    } finally {
      run.dispose();
    }
  }
}

/** Comments the runs added on top of the seeded ones. */
async function postedComments({ tracker, key, seededComments }: Scenario): Promise<string[]> {
  return (await tracker.listComments(key)).slice(seededComments).map((comment) => comment.body);
}

function incompleteReport(run: FixtureWorkspace, key: string): string {
  return readFileSync(
    join(run.env.DEVINTERN_OUTPUT_DIR!, key.toLowerCase(), "implementation-summary-incomplete.md"),
    "utf8",
  );
}

/** The run escalated with `reason`, and its partial edit stayed local and uncommitted. */
async function expectHandedBack({ run, key }: Scenario, reason: string): Promise<void> {
  const records = run.runRecords({ allTasks: true });
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    task_key: key,
    tracker: "jira",
    status: "escalated",
    outcome_reason: reason,
    pr_url: null,
  });

  const baseSha = await run.git("rev-parse", run.base);
  const branch = run.recordedBranch(key);
  expect(branch).toBeDefined();
  expect(await run.git("rev-parse", branch!)).toBe(baseSha);
  expect(await run.git("status", "--porcelain", "--", "src")).toContain("src/greeting.ts");
  expect(await run.git("ls-remote", "--heads", "origin")).toBe(
    `${baseSha}\trefs/heads/${run.base}`,
  );
}

test.skipIf(!existsSync(cliPath))(
  "open questions hand the run back, post them once, and hold the ticket until --force",
  async () => {
    await withJiraScenario(async (scenario) => {
      const { tracker, run, key, statuses } = scenario;

      const halted = await run.runTask({
        taskRef: key,
        skipComments: false,
        agentMode: "questions",
      });
      expect(halted.exitCode).toBe(0);
      expect(halted.stdout).toContain("Agent is asking questions");
      expect(halted.stdout).not.toContain("Creating pull request");
      await expectHandedBack(scenario, QUESTIONS_REASON);

      const comments = await postedComments(scenario);
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain(INPUT_NEEDED_MARKER);
      for (const question of QUESTIONS) expect(comments[0]).toContain(question);
      const report = incompleteReport(run, key);
      for (const question of QUESTIONS) expect(report).toContain(question);
      // Unlike the incomplete and max-turns halts, the ticket is not moved back.
      expect(await tracker.getStatus(key)).toBe(statuses.inProgressStatus);

      // The unchanged ticket is skipped: no agent, run, comment or transition.
      const transitions = [...tracker.transitions];
      const skipped = await run.runTask({
        taskRef: key,
        skipComments: false,
        agentMode: "questions",
      });
      expect(skipped.exitCode).toBe(0);
      expect(skipped.stdout).toContain(`Skipping ${key}`);
      expect(skipped.stdout).toContain("--force");
      expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["questions"]);
      expect(run.runRecords({ allTasks: true })).toHaveLength(1);
      expect(await postedComments(scenario)).toEqual(comments);
      expect(tracker.transitions).toEqual(transitions);

      // --force unlocks it. Drop the partial edit first, as the answering human would.
      await run.git("checkout", "--", "src/greeting.ts");
      const forced = await run.runTask({
        taskRef: key,
        skipComments: false,
        agentMode: "implement",
        force: true,
      });
      expect(forced.exitCode).toBe(0);
      expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual([
        "questions",
        "implement",
      ]);
      expect(run.runRecords({ allTasks: true }).map((record) => record.status)).toEqual([
        "escalated",
        "succeeded",
      ]);
      const delivered = run.recordedBranch(key);
      expect(delivered).toBeDefined();
      expect(await run.remoteSha(delivered!)).toBe(await run.git("rev-parse", "HEAD"));
    });
  },
  240_000,
);

for (const variant of [
  { mode: "max-turns", stream: "stdout" },
  { mode: "max-turns-stderr", stream: "stderr alone" },
] as const) {
  test.skipIf(!existsSync(cliPath))(
    `a max-turns diagnostic on ${variant.stream} hands the run back and returns the ticket to To Do`,
    async () => {
      await withJiraScenario(async (scenario) => {
        const { tracker, run, key, statuses } = scenario;

        const halted = await run.runTask({
          taskRef: key,
          skipComments: false,
          agentMode: variant.mode,
        });
        expect(halted.exitCode).toBe(0);
        expect(halted.stdout).toContain(`Matched output: ${MAX_TURNS_LINE}`);
        expect(halted.stdout).not.toContain("Creating pull request");
        await expectHandedBack(scenario, MAX_TURNS_REASON);

        const comments = await postedComments(scenario);
        expect(comments).toHaveLength(1);
        expect(comments[0]).toContain(INCOMPLETE_COMMENT_MARKER);
        // Jira replaces agent output under 50 characters with a generic
        // "completed successfully" sentence, so the stderr-only comment does not
        // carry the diagnostic (see the coverage row). Only the report does.
        if (variant.mode === "max-turns") expect(comments[0]).toContain(MAX_TURNS_LINE);
        const report = incompleteReport(run, key);
        if (variant.mode === "max-turns-stderr") expect(report.trim()).toBe(MAX_TURNS_LINE);
        else expect(report).toContain(`I started editing src/greeting.ts.\n${MAX_TURNS_LINE}`);

        expect(tracker.transitions).toEqual([
          { key, status: statuses.inProgressStatus },
          { key, status: statuses.todoStatus },
        ]);
        expect(await tracker.getStatus(key)).toBe(statuses.todoStatus);
        expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual([variant.mode]);
      });
    },
    120_000,
  );
}

test.skipIf(!existsSync(cliPath))(
  "worker reports an open-questions halt in its run history and does not ask again",
  async () => {
    const marker = `E2EHALT${crypto.randomUUID().replace(/-/g, "").toUpperCase()}`;
    const tracker = createOfflineJira({ wallClock: true });
    let worker: WorkerFixture | undefined;
    try {
      worker = new WorkerFixture({
        tracker: "jira",
        workerTaskArgs: "--create-pr --skip-clarity-check",
        workspaceTomlExtra: [
          `task_query = ${JSON.stringify(`text ~ "${marker}"`)}`,
          "poll_interval = 1",
        ].join("\n"),
        env: { ...tracker.environment(), E2E_AGENT_MODE: "questions" },
      });
      const issue = await tracker.createTicket({
        title: "Expand the greeting",
        body: `# Expand the greeting\n\nChange the greeting to Hello, world!\n\n${marker}\n`,
      });
      await worker.prepare();
      worker.start();
      await worker.waitForReady();
      // The question comment bumps the ticket, so a later poll picks it up
      // again and the retry gate must be what stops it.
      await worker.waitForOutput(
        new RegExp(`\\[poll:jira\\] ${issue.key} skipped \\(previous attempt reported incomplete`),
        60_000,
        "the halted ticket to be gated on a later poll",
      );

      const result = await worker.runCli(["worker", "runs", "--json"]);
      expect(result.exitCode).toBe(0);
      const { runs } = JSON.parse(result.stdout) as {
        runs: Array<{ taskKey: string; status: string; outcomeReason: string }>;
      };
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        taskKey: issue.key,
        status: "escalated",
        // The worker appends where it preserved the partial work locally.
        outcomeReason: expect.stringContaining(QUESTIONS_REASON),
      });
      expect(worker.agentInvocations().map((invocation) => invocation.mode)).toEqual(["questions"]);
      const comments = await tracker.listComments(issue.key);
      expect(comments).toHaveLength(1);
      expect(comments[0]?.body).toContain(INPUT_NEEDED_MARKER);
      expect(runs[0]).not.toHaveProperty("prUrl");
      // Unlike a one-shot run, a worker saves a handed-back run's partial edit
      // as a WIP commit on the task branch ("Unfinished work is saved").
      const branch = `feature/${issue.key.toLowerCase()}`;
      expect(await worker.branchCommitCount(branch)).toBe(1);
      expect(await worker.branchFile(branch, "src/greeting.ts")).toContain("Hello, partial");
      expect(tracker.unexpectedRequests).toEqual([]);
    } finally {
      try {
        await worker?.dispose();
      } finally {
        await tracker.cleanup();
      }
    }
  },
  120_000,
);
