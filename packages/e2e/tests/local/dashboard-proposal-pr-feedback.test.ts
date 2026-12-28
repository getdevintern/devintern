/**
 * "Send to DevIntern": applying a `pr_feedback` proposal over the dashboard API
 * of a running worker, on a PR that the same worker opened, fully offline.
 *
 * Production behavior under test (`packages/code/src/lib`):
 * `proposals/pr-feedback.ts`, `proposals/apply.ts`, `assistant/routes.ts`,
 * `workspace/fleet-events.ts` (`createDashboardFeedbackDispatcher`) and
 * `review/dashboard-feedback.ts` (the reply on the PR).
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { ProposalWorker } from "../../helpers/dashboard-proposals";
import { wireGitHubWorker } from "../../helpers/github-worker-wiring";
import { containsSecret } from "../../helpers/notification-delivery";
import { cliPath } from "../../helpers/worker";
import { FAKE_GITHUB_LOGIN } from "../../providers/fake-github-pulls";
import { FakeGitHubWorkerPulls } from "../../providers/fake-github-worker-pulls";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Several ticks of the 1s polling and mention sweep. */
const QUIET_MS = 4_000;
const BOT_MENTION = `@${FAKE_GITHUB_LOGIN}`;

const cleanups: Array<() => Promise<void> | void> = [];
afterEachCleanup(async () => {
  const failures: string[] = [];
  for (const cleanup of cleanups.splice(0)) {
    try {
      await cleanup();
    } catch (error) {
      failures.push((error as Error).message);
    }
  }
  if (failures.length > 0) throw new Error(`Cleanup failed:\n${failures.join("\n")}`);
});

/** A worker on the fake GitHub that has opened PR #7 for one ad-hoc task. */
async function startWithAgentPr(pollIntervalSeconds: number) {
  let github!: FakeGitHubWorkerPulls;
  let gitLog = "";
  let gate = "";
  let promptFile = "";
  const proposals = await ProposalWorker.create({
    pageChatTools: true,
    workspaceTomlExtra: `poll_interval = ${pollIntervalSeconds}`,
    afterPrepare: (worker) => {
      github = new FakeGitHubWorkerPulls(worker.remote, worker.baseBranch);
      cleanups.push(() => github.stop());
      // A `Bot` token user gives the mention sweep a bot name to match.
      github.userType = "Bot";
      gitLog = wireGitHubWorker(worker, github);
      gate = join(worker.root, "agent-gate");
      promptFile = join(worker.root, "agent-prompts.txt");
      writeFileSync(gate, "");
      Object.assign(worker.env, { E2E_AGENT_GATE: gate, E2E_AGENT_PROMPT_FILE: promptFile });
    },
  });
  // Registered before `start`, so the worker is stopped before the fake.
  cleanups.push(() => proposals.dispose());
  await proposals.start();
  const { worker } = proposals;
  const detail = () =>
    `${worker.tail()}\nrequests: ${JSON.stringify(github.requests.slice(-25))}\nunexpected: ${JSON.stringify(github.unexpectedRequests)}`
      .replaceAll(github.token, "[redacted]")
      .replaceAll(encodeURIComponent(github.token), "[redacted]");
  const task = await worker.addTask({
    title: "Expand the greeting",
    body: "Change the greeting to Hello, world! and run bun test.",
  });
  expect((await worker.waitForSettled(task.id)).task.status, detail()).toBe("done");
  const branch = `feature/${task.task_key}`;
  expect(github.created?.head, detail()).toBe(branch);
  const head = () =>
    Bun.spawnSync(["git", `--git-dir=${worker.remote}`, "rev-parse", `refs/heads/${branch}`])
      .stdout.toString()
      .trim();
  return {
    proposals,
    worker,
    github,
    branch,
    head,
    detail,
    reviewRuns: () => worker.agentInvocations().filter((i) => i.mode === "review").length,
    writes: () => github.requests.filter((r) => r.method !== "GET"),
    prompts: () => readFileSync(promptFile, "utf8"),
    gitLines: () => readFileSync(gitLog, "utf8").split("\n"),
    closeGate: () => rmSync(gate),
    openGate: () => writeFileSync(gate, ""),
    propose: (body: string, prNumber = github.number) =>
      proposals.propose("propose_pr_feedback", {
        repo: worker.repoName,
        prNumber,
        body,
        rationale: "e2e",
      }),
    expectNoLeak: () => {
      // Booleans, so a failure cannot print the token.
      expect(containsSecret(proposals.clientOutput, [github.token])).toBe(false);
      expect(containsSecret(worker.logs, [github.token])).toBe(false);
      expect(github.unexpectedRequests, detail()).toEqual([]);
    },
  };
}

cliTest(
  "e2e-dashboard-proposal-pr-feedback: an applied request runs once, pushes to the PR and replies; the optional comment starts nothing",
  async () => {
    const pr = await startWithAgentPr(1);
    const { proposals, worker, github } = pr;
    const first = await pr.propose("E2E_REVIEW_GREETING E2EPROMPTMARKERORIGINAL");
    const headBefore = pr.head();
    const writesBefore = pr.writes().length;

    pr.closeGate();
    const edited = "E2E_REVIEW_GREETING: greet the reviewer. E2EPROMPTMARKEREDITED";
    const applied = await proposals.decide(first, "apply", { body: edited });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.status).toBe("dispatched");
    await worker.waitFor("the gated follow-up run", () => pr.reviewRuns() || undefined);
    // The agent is still held: nothing has been posted or pushed yet.
    expect(pr.writes().slice(writesBefore), pr.detail()).toEqual([]);
    expect(pr.head()).toBe(headBefore);
    pr.openGate();

    await worker.waitFor("the reply on the PR", () => github.comments.length || undefined, 60_000);
    const headAfter = pr.head();
    expect(headAfter).not.toBe(headBefore);
    await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${headBefore} ${headAfter}`.quiet();
    const pushes = pr.gitLines().filter((line) => line.startsWith("push "));
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes.filter((line) => /--force|\s-f\b/.test(line))).toEqual([]);
    expect(await worker.branchFile(pr.branch, "src/greeting.ts")).toBe(
      'export const greeting = "Hello, reviewer!";',
    );
    expect(pr.prompts()).toContain("E2EPROMPTMARKEREDITED");
    expect(pr.prompts()).not.toContain("E2EPROMPTMARKERORIGINAL");
    const reply = github.comments[0]!.body;
    expect(reply).toContain("Addressed feedback requested from the DevIntern dashboard by");
    expect(reply).toContain(`> ${edited}`);

    expect(await proposals.decide(first, "apply", { body: edited })).toEqual(applied);

    const request = `${BOT_MENTION} E2E_REVIEW_QUESTION: why is this a constant?`;
    const second = await pr.propose(request);
    pr.closeGate();
    const sent = await proposals.decide(second, "apply", { body: request, alsoPostComment: true });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    await worker.waitFor("the second follow-up run", () => pr.reviewRuns() === 2 || undefined);
    // The plain comment is there before the run finished, with the mention defused.
    expect(github.comments, pr.detail()).toHaveLength(2);
    const comment = github.comments[1]!.body;
    expect(comment).toContain(`@\u200b${FAKE_GITHUB_LOGIN} E2E_REVIEW_QUESTION`);
    expect(comment).not.toContain(BOT_MENTION);
    expect(comment).toContain("Requested from the DevIntern dashboard by");
    // The fake's feed is filled by hand: show the sweep what GitHub would, posted by a person.
    github.addFeedIssueComment(comment);
    pr.openGate();
    await worker.waitFor("the second reply", () => github.comments.length === 3 || undefined);
    github.addFeedIssueComment(github.comments[2]!.body);
    expect(github.comments[2]!.body).not.toContain(BOT_MENTION);
    expect(await proposals.decide(second, "apply")).toEqual(sent);

    const sweeps = () => github.writes("GET", "/issues/comments").length;
    const sweepsBefore = sweeps();
    await Bun.sleep(QUIET_MS);
    expect(sweeps(), pr.detail()).toBeGreaterThan(sweepsBefore + 1);
    expect(pr.reviewRuns(), pr.detail()).toBe(2);
    expect(github.comments, pr.detail()).toHaveLength(3);
    expect(pr.head()).toBe(headAfter);

    // Positive control: the same sweep does act on a real mention.
    github.addFeedIssueComment(`${BOT_MENTION} E2E_REVIEW_QUESTION: control`);
    await worker.waitFor("the control mention run", () => pr.reviewRuns() === 3 || undefined);
    await worker.waitFor("the control answer", () => github.comments.length === 4 || undefined);
    pr.expectNoLeak();
  },
  180_000,
);

cliTest(
  "e2e-dashboard-proposal-pr-feedback: a merged or closed PR, a foreign PR and the CLI are refused without a push or a post",
  async () => {
    // A long interval keeps the worker from recording the closure first, so
    // Apply has to find the state on GitHub itself.
    const pr = await startWithAgentPr(3600);
    const { proposals, worker, github } = pr;
    const request = "E2E_REVIEW_GREETING: greet the reviewer.";
    const id = await pr.propose(request);
    const headBefore = pr.head();
    const writesBefore = pr.writes().length;
    const withComment = { body: request, alsoPostComment: true };

    const foreign = await proposals.tool<{ ok: boolean; errors?: string[] }>(
      "propose_pr_feedback",
      {
        repo: worker.repoName,
        prNumber: github.number + 1,
        body: request,
        rationale: "e2e",
      },
    );
    expect(foreign.ok).toBe(false);
    expect(foreign.errors?.join(" ")).toContain("is not an open DevIntern PR");

    const cli = await worker.runCli(["worker", "proposals", "apply", id]);
    expect(cli.exitCode).not.toBe(0);
    expect(cli.stdout + cli.stderr).toContain("apply this proposal from the dashboard");
    expect(containsSecret(cli.stdout + cli.stderr, [github.token])).toBe(false);

    for (const state of ["merged", "closed"] as const) {
      github.pullState = state;
      const refused = await proposals.decide(id, "apply", withComment);
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(refused.body.error).toContain(`is already ${state}`);
      expect((await proposals.show(id)).status).toBe("pending");
    }
    expect(pr.writes().slice(writesBefore), pr.detail()).toEqual([]);
    expect(pr.reviewRuns()).toBe(0);
    expect(pr.head()).toBe(headBefore);

    // Positive control: the same proposal is sent once the PR is open again.
    github.pullState = "open";
    const applied = await proposals.decide(id, "apply", withComment);
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    await worker.waitFor(
      "the comment and the reply",
      () => github.comments.length === 2 || undefined,
      60_000,
    );
    expect(pr.head()).not.toBe(headBefore);
    expect(pr.reviewRuns()).toBe(1);
    pr.expectNoLeak();
  },
  180_000,
);
