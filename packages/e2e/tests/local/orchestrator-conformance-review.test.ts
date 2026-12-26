/**
 * Conformance review verdicts, offline (`docs/code/orchestrator.md`,
 * "Conformance review"): a real `devintern worker` opens a PR on the GitHub
 * fake, reads its diff through the stub `gh`, and starts the scripted agent
 * (`helpers/fake-supervisor-agent.ts`) as the reviewer and, on gaps, as the
 * supervisor. Plans have one task, so no paired interface review runs.
 */

import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { chainPrPlan, withGitHubPlanFixture } from "../../helpers/github-plans";
import type { GitHubPlanFixture } from "../../helpers/github-plans";
import { notificationRows } from "../../helpers/notification-delivery";
import { enqueuePlan, getPlan, getPlanTask, proposePlan } from "../../helpers/plans";
import type { PlanDoc } from "../../helpers/plans";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import {
  installSupervisorAgent,
  supervisorEntries,
  UNSANDBOXED_ASSISTANT_TOML,
} from "../../helpers/supervisor-script";
import type { SupervisorScript } from "../../helpers/supervisor-script";
import { unixSocketSkipReason } from "../../helpers/unix-socket";
import { cliPath } from "../../helpers/worker";
import { cliReadJson, pollCli } from "../../helpers/worker-cli-state";

const cliMissing = !existsSync(cliPath);
// The reviewer reaches its read-only plan tool over the MCP bridge's Unix socket.
const noSockets = await unixSocketSkipReason();
if (noSockets && !cliMissing) {
  console.warn(`Skipping the conformance review tests: ${noSockets}`);
}
const socketNote = noSockets ? ` [skipped: ${noSockets}]` : "";

/** The supervisor passes every 5 s, so this covers at least two more passes. */
const QUIET_MS = 12_000;

const DIFF_END_MARKER = "E2EDIFFENDMARKER";
/** About 300 KB, far over what a prompt or one pipe buffer holds, marked near its end. */
const LARGE_DIFF = [
  "diff --git a/src/stack-alpha.ts b/src/stack-alpha.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/stack-alpha.ts",
  "@@ -0,0 +1 @@",
  '+export const stack = "ALPHA";',
  "diff --git a/src/table.ts b/src/table.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/table.ts",
  "@@ -0,0 +1,6002 @@",
  ...Array.from({ length: 6_000 }, (_, row) => `+export const row${row} = "value of row ${row}";`),
  `+export const end = "${DIFF_END_MARKER}";`,
  "+export const last = true;",
  "",
].join("\n");

type ShownPlan = Omit<PlanDoc, "events" | "tasks"> & {
  events: Array<{ kind: string; actor: string; detail: Record<string, unknown> }>;
  tasks: Array<PlanDoc["tasks"][number] & { decisions?: unknown }>;
};

interface ReviewFixture extends GitHubPlanFixture {
  /** Run a one-task plan to its report, starting the worker if needed; returns it with its PR. */
  runPlan: (title: string) => Promise<ReviewedPlan>;
}

interface ReviewedPlan {
  planId: string;
  taskKey: string;
  prUrl: string;
  plan: ShownPlan;
}

const eventsOf = (plan: ShownPlan, kind: string) => plan.events.filter((e) => e.kind === kind);

/** A test on a prepared worker whose agent follows `script` and whose `gh` serves {@link LARGE_DIFF}. */
function reviewTest(
  name: string,
  script: SupervisorScript,
  fn: (fixture: ReviewFixture) => Promise<void>,
): void {
  const run = async () => {
    const proxy = await startRecordingProxy();
    try {
      // `conformance_review` is not set: its default applies.
      await withGitHubPlanFixture(
        { workspaceTomlTables: UNSANDBOXED_ASSISTANT_TOML },
        async (fixture) => {
          const { worker, github } = fixture;
          Object.assign(worker.env, proxyEnvironment(proxy.url));
          installSupervisorAgent(worker, script);
          fixture.serveDiff(LARGE_DIFF);
          await fn({ ...fixture, runPlan: (title) => runPlan(fixture, title) });
          expect(github.unexpectedRequests).toEqual([]);
          expect(proxy.requests()).toEqual([]);
        },
      );
    } finally {
      await proxy.close();
    }
  };
  test.skipIf(cliMissing || noSockets !== undefined)(`${name}${socketNote}`, run, 240_000);
}

async function runPlan(fixture: GitHubPlanFixture, title: string): Promise<ReviewedPlan> {
  const { worker, client, github } = fixture;
  const input = chainPrPlan(worker.repoName, title);
  const { planId } = await proposePlan(client, { ...input, tasks: input.tasks.slice(0, 1) });
  const taskKey = (await enqueuePlan(client, planId)).tasks[0]!.taskKey;
  // The worker refuses to start without a tracker query until something is queued.
  if (!worker.running) {
    worker.start();
    await worker.waitForReady();
  }
  const pr = await fixture.waitForPr(taskKey);
  const plan = await pollCli(
    worker,
    `the report of ${title}`,
    async () => {
      const shown = (await cliReadJson(worker, ["plans", "show", planId])) as ShownPlan;
      return shown.report ? shown : undefined;
    },
    90_000,
  );
  return { planId, taskKey, prUrl: `https://github.com/${github.slug}/pull/${pr.number}`, plan };
}

/**
 * After a quiet period: one review per PR, each of the whole diff read with the
 * repository's token, by an agent that could only read, and nothing left behind.
 */
async function expectReviewed(fixture: GitHubPlanFixture, reviewed: ReviewedPlan[]) {
  const { worker, client } = fixture;
  await Bun.sleep(QUIET_MS);
  expect(fixture.ghCalls()).toEqual(
    reviewed.map(({ prUrl }) => ({
      args: ["pr", "diff", prUrl],
      repoToken: true,
      workerToken: false,
    })),
  );
  const reviews = supervisorEntries(worker, "turn", "reviews");
  const diffs = supervisorEntries(worker, "diff", "reviews");
  expect(reviews).toHaveLength(reviewed.length);
  expect(diffs).toHaveLength(reviewed.length);
  for (const [index, { planId, prUrl, plan }] of reviewed.entries()) {
    const { prompt } = reviews[index]!;
    expect(prompt).toContain(prUrl);
    expect(prompt).toContain("- The greeting reads Hello, world!");
    // The diff is only in the file, so no part of it is cut to fit a prompt.
    expect(prompt).not.toContain(DIFF_END_MARKER);
    const { path, content } = diffs[index]!;
    expect(path).toBe(join(worker.workspaceDir, "orchestrator", planId, "pr.diff"));
    expect(content.slice(-200)).toContain(DIFF_END_MARKER);
    // Compared as a boolean: a failure would print the whole diff.
    expect(content === LARGE_DIFF).toBe(true);
    const turnDir = dirname(path);
    expect(existsSync(turnDir) ? readdirSync(turnDir) : []).toEqual([]);

    expect(plan).toMatchObject({
      status: "completed",
      questions: [],
      report: { outcome: "completed" },
    });
    // The report was not written early: nothing happened to the plan after it.
    const settled = await getPlan(client, planId);
    expect(settled.events.map((e) => e.kind)).toEqual(plan.events.map((e) => e.kind));
    // Over MCP the plan only counts met items; the task on its own has the CLI's full verdict.
    const { items, ...verdict } = plan.tasks[0]!.conformance as typeof GAPS;
    const open = items.filter((item) => item.status !== "met");
    expect(settled.tasks[0]!.conformance).toEqual({
      ...verdict,
      met: items.length - open.length,
      items: open,
    });
    const single = await getPlanTask(client, planId, "a");
    expect(single.tasks).toEqual(plan.tasks);
    expect(single.events.filter((event) => event.kind === "conformance_verdict")).toEqual(
      eventsOf(plan, "conformance_verdict"),
    );
    expect(settled.report).toEqual(plan.report);
    expect(eventsOf(plan, "conformance_skipped")).toEqual([]);
  }
  for (const { names } of supervisorEntries(worker, "tools", "reviews")) {
    expect(names).toEqual(["get_plan"]);
  }
  fixture.expectNoTokens(
    JSON.stringify([reviews, reviewed.map(({ plan }) => plan), notificationRows(worker.dbPath)]),
  );
}

const GAPS = {
  verdict: "gaps",
  items: [
    { requirement: "The stack file is added", status: "met", evidence: "src/stack-alpha.ts" },
    {
      requirement: "The greeting reads Hello, world!",
      status: "missing",
      evidence: "no hunk touches src/greeting.ts",
    },
  ],
};
const UNMET = `missing: ${GAPS.items[1]!.requirement} (${GAPS.items[1]!.evidence})`;
const ACCEPT_REASON = "The greeting is out of scope for this fixture change.";

reviewTest(
  "e2e-orchestrator-conformance-gaps-turn: a gaps verdict starts one supervisor turn that settles it",
  {
    reviews: [{ calls: [], reply: JSON.stringify(GAPS) }],
    turns: [
      {
        calls: [{ tool: "accept_verdict", arguments: { task: "a", reason: ACCEPT_REASON } }],
        reply: "I accepted the gap.",
      },
    ],
  },
  async (fixture) => {
    const { worker } = fixture;
    const reviewed = await fixture.runPlan("Gaps plan");
    await expectReviewed(fixture, [reviewed]);
    const { plan, taskKey, prUrl } = reviewed;

    const turns = supervisorEntries(worker, "turn");
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toContain(`The conformance review of a (${prUrl}) found gaps:`);
    expect(turns[0]!.prompt).toContain(UNMET);
    expect(supervisorEntries(worker, "call")).toMatchObject([
      { tool: "accept_verdict", isError: false },
    ]);

    // The timeline, the task, and the report agree on the verdict and what became of it.
    const base = { taskKey, localId: "a" };
    expect(eventsOf(plan, "conformance_verdict")).toMatchObject([
      { actor: "conformance", detail: { ...base, prUrl, ...GAPS } },
    ]);
    expect(eventsOf(plan, "supervisor_turn")).toMatchObject([
      { detail: { ...base, triggers: ["conformance_gaps"] } },
    ]);
    expect(eventsOf(plan, "supervisor_accept_verdict").map((e) => e.detail)).toEqual([
      { ...base, reason: ACCEPT_REASON, verdict: "gaps" },
    ]);
    expect(plan.supervisor.turns).toBe(1);
    expect(plan.tasks).toMatchObject([
      { conformance: { ...GAPS, prUrl }, decisions: [{ kind: "accepted", reason: ACCEPT_REASON }] },
    ]);
    const report = plan.report!.markdown;
    expect(report).toContain(`- Conformance: gaps\n  - ${UNMET}\n`);
    expect(report).toContain(`accept verdict a: ${ACCEPT_REASON}`);
    expect(report).not.toContain("unresolved conformance findings");
  },
);

const CONFORMS = {
  verdict: "conforms",
  items: [
    { requirement: "The table is complete", status: "met", evidence: `src/table.ts: row5999` },
  ],
};

reviewTest(
  "e2e-orchestrator-conformance-conforms: a conforms verdict is recorded and starts no turn",
  {
    reviews: [
      {
        // Tools the supervisor has and a reviewer must not.
        calls: [
          { tool: "amend_contract", arguments: { contract: "E2EREWRITTEN", reason: "no" } },
          { tool: "ask_question", arguments: { question: "May I?" } },
        ],
        reply: JSON.stringify(CONFORMS),
      },
    ],
    turns: [],
  },
  async (fixture) => {
    const { worker } = fixture;
    const reviewed = await fixture.runPlan("Conforming plan");
    await expectReviewed(fixture, [reviewed]);
    const { plan, prUrl } = reviewed;

    expect(
      supervisorEntries(worker, "call", "reviews").map(({ tool, isError }) => [tool, isError]),
    ).toEqual([
      ["amend_contract", true],
      ["ask_question", true],
    ]);
    expect(JSON.stringify(plan)).not.toContain("E2EREWRITTEN");
    expect(eventsOf(plan, "conformance_verdict")).toMatchObject([
      { actor: "conformance", detail: { localId: "a", prUrl, ...CONFORMS } },
    ]);
    expect(plan.tasks).toMatchObject([{ conformance: { ...CONFORMS, prUrl } }]);
    expect(plan.report!.markdown).toContain("- Conformance: conforms\n");
    expect(plan.supervisor.turns).toBe(0);
    expect(supervisorEntries(worker, "turn")).toEqual([]);
  },
);

const UNUSABLE = [
  {
    title: "Prose plan",
    reply: "The pull request looks good to me.",
    error: "the answer was not a JSON object",
  },
  {
    title: "Unknown verdict plan",
    reply: JSON.stringify({ ...CONFORMS, verdict: "approved" }),
    error: "verdict: ",
  },
];

reviewTest(
  "e2e-orchestrator-conformance-unusable-answer: prose or an unknown verdict leaves the task not reviewed",
  { reviews: UNUSABLE.map(({ reply }) => ({ calls: [], reply })), turns: [] },
  async (fixture) => {
    const reviewed: ReviewedPlan[] = [];
    // One after the other, so each plan gets its own answer.
    for (const { title } of UNUSABLE) reviewed.push(await fixture.runPlan(title));
    await expectReviewed(fixture, reviewed);

    for (const [index, { plan, prUrl }] of reviewed.entries()) {
      const failed = eventsOf(plan, "conformance_failed");
      expect(failed).toMatchObject([{ actor: "conformance", detail: { localId: "a", prUrl } }]);
      expect(String(failed[0]!.detail.reason)).toStartWith(
        `the reviewer's answer was not usable: ${UNUSABLE[index]!.error}`,
      );
      expect(eventsOf(plan, "conformance_verdict")).toEqual([]);
      expect(plan.tasks[0]).not.toHaveProperty("conformance");
      expect(plan.report!.markdown).toContain("- Conformance: not reviewed\n");
      expect(plan.supervisor.turns).toBe(0);
    }
    expect(supervisorEntries(fixture.worker, "turn")).toEqual([]);
  },
);
