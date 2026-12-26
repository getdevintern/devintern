/**
 * Orchestrator plans whose tasks open pull requests, offline
 * (`docs/code/orchestrator.md`, "Enqueue it" and "Conformance review"): a real
 * `devintern worker` against the multi-PR GitHub fake, driven through
 * `devintern mcp`.
 *
 * No supervisor or review turn starts: every task succeeds, and the stub `gh`
 * cannot read a diff, which ends a review before its agent turn.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chainPrPlan, withGitHubPlanFixture } from "../../helpers/github-plans";
import type { GitHubPlanFixture } from "../../helpers/github-plans";
import { notificationRows } from "../../helpers/notification-delivery";
import { enqueuePlan, getPlan, NO_CONFORMANCE_TOML, proposePlan } from "../../helpers/plans";
import type { PlanDoc } from "../../helpers/plans";
import { cliPath } from "../../helpers/worker";
import { cliRuns, pollCli } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

/** The supervisor passes every 5 s, so this covers at least two more passes. */
const QUIET_MS = 12_000;

const eventsOf = (plan: PlanDoc, kind: string) => plan.events.filter((e) => e.kind === kind);

const prUrl = (github: GitHubPlanFixture["github"], number: number) =>
  `https://github.com/${github.slug}/pull/${number}`;

/** Propose and enqueue the plan, start the worker, and return the two task keys. */
async function launch(
  { worker, client }: GitHubPlanFixture,
  plan: ReturnType<typeof chainPrPlan>,
): Promise<{ planId: string; a: string; b: string }> {
  const { planId } = await proposePlan(client, plan);
  const [a, b] = (await enqueuePlan(client, planId)).tasks.map((task) => task.taskKey);
  worker.start();
  await worker.waitForReady();
  return { planId, a: a!, b: b! };
}

/** Wait for the worker's own report and its notification, then for a quiet period. */
async function waitForReport({ worker, client }: GitHubPlanFixture, planId: string) {
  const reports = () =>
    notificationRows(worker.dbPath).filter((row) => row.group_key === `plan_report:${planId}`);
  await pollCli(
    worker,
    "the plan report",
    async () => ((await getPlan(client, planId)).report && reports().length > 0 ? true : undefined),
    90_000,
  );
  await Bun.sleep(QUIET_MS);
  const plan = await getPlan(client, planId);
  expect(plan).toMatchObject({
    status: "completed",
    progress: { total: 2, done: 2, settled: 2 },
    supervisor: { turns: 0 },
    questions: [],
    report: { outcome: "completed" },
  });
  expect(eventsOf(plan, "completed")).toHaveLength(1);
  expect(eventsOf(plan, "report_written")).toHaveLength(1);
  expect(reports().map((row) => row.count)).toEqual([1]);
  // One agent run per task: neither a supervisor turn nor a reviewer started.
  expect(worker.agentInvocations().map((entry) => entry.mode)).toEqual(["implement", "implement"]);
  return { plan, report: plan.report!.markdown };
}

cliTest(
  "e2e-orchestrator-plan-merged-prs: a merged-mode dependent waits for the PR to merge, then opens its own",
  () =>
    withGitHubPlanFixture({ workspaceTomlTables: NO_CONFORMANCE_TOML }, async (fixture) => {
      const { worker, github, client } = fixture;
      const { planId, a, b } = await launch(
        fixture,
        chainPrPlan(worker.repoName, "Merged plan", "merged"),
      );

      const aPr = await fixture.waitForPr(a);
      expect(aPr).toMatchObject({ base: worker.baseBranch, state: "open" });

      const waitingOnMerge = async () => {
        const plan = await getPlan(client, planId);
        const task = plan.tasks.find((entry) => entry.localId === "b")!;
        return task.waitingReason?.includes(`${a} PR #${aPr.number} not merged`)
          ? { plan, task }
          : undefined;
      };
      await pollCli(worker, "b to wait for the merge", waitingOnMerge);
      await Bun.sleep(QUIET_MS);
      const waiting = await waitingOnMerge();
      expect(waiting?.task).toMatchObject({ status: "pending", dependencyState: "waiting" });
      expect(waiting?.plan).toMatchObject({ status: "active", questions: [] });
      expect(await cliRuns(worker, b)).toHaveLength(0);
      expect(github.prs.size).toBe(1);

      const mergeCommit = github.mergePr(aPr.number);
      const bPr = await fixture.waitForPr(b);
      expect(bPr).toMatchObject({ base: worker.baseBranch, state: "open" });
      expect(bPr.body).not.toContain("Stacked on");
      // Branched from the default branch, after A's squash commit.
      const parent = Bun.spawnSync([
        "git",
        `--git-dir=${worker.remote}`,
        "rev-parse",
        `refs/heads/feature/${b}^`,
      ]);
      expect(parent.stdout.toString().trim()).toBe(mergeCommit);

      const { plan, report } = await waitForReport(fixture, planId);
      expect(report).toContain(`- Pull request: ${prUrl(github, aPr.number)} (merged)`);
      expect(report).toContain(`- Pull request: ${prUrl(github, bPr.number)} (open)`);
      expect(report).toContain(`Review and merge ${prUrl(github, bPr.number)} (b)`);
      // `conformance_review = false`: nothing asked for a diff.
      expect(eventsOf(plan, "conformance_skipped")).toEqual([]);
      expect(fixture.ghCalls()).toEqual([]);
      expect(github.unexpectedRequests).toEqual([]);
      fixture.expectNoTokens(JSON.stringify(plan));
    }),
  300_000,
);

cliTest(
  "e2e-orchestrator-conformance-diff-unreadable: an unreadable diff skips the default review and the plan completes",
  () =>
    withGitHubPlanFixture({}, async (fixture) => {
      const { worker, github } = fixture;
      const { planId, a, b } = await launch(fixture, chainPrPlan(worker.repoName, "Reviewed plan"));
      const aPr = await fixture.waitForPr(a);
      const bPr = await fixture.waitForPr(b);
      // GitHub's default mode: b starts on a's open PR and is stacked on it.
      expect(aPr.state).toBe("open");
      expect(bPr.base).toBe(`feature/${a}`);

      const { plan, report } = await waitForReport(fixture, planId);
      const urls = [prUrl(github, aPr.number), prUrl(github, bPr.number)];
      expect(fixture.ghCalls()).toEqual(
        urls.map((url) => ({ args: ["pr", "diff", url], repoToken: true, workerToken: false })),
      );

      const skipped = eventsOf(plan, "conformance_skipped");
      expect(skipped.map((event) => event.detail?.localId)).toEqual(["a", "b"]);
      for (const [index, event] of skipped.entries()) {
        const reason = String(event.detail?.reason);
        expect(reason).toContain(`the diff of ${urls[index]} could not be read`);
        expect(reason).toContain("HTTP 403: e2e refusal for token ***");
        expect(reason).toContain(`tried GITHUB_TOKEN from repo ${worker.repoName} [repos.env]`);
      }
      expect(eventsOf(plan, "conformance_verdict")).toEqual([]);
      expect(eventsOf(plan, "conformance_failed")).toEqual([]);
      expect(plan.tasks.map((task) => task.conformance)).toEqual([undefined, undefined]);
      expect(report.match(/- Conformance: not reviewed/g)).toHaveLength(2);
      expect(github.unexpectedRequests).toEqual([]);
      fixture.expectNoTokens(
        JSON.stringify([plan, notificationRows(worker.dbPath), fixture.ghCalls()]),
      );
    }),
  300_000,
);
