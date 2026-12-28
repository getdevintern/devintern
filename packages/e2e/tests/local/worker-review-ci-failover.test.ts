/**
 * Usage-limit failover in the worker's PR follow-up runs, fully offline.
 *
 * A real `devintern worker` with an `AGENT_HARNESS=claude-code,codex` chain of
 * local stubs implements an injected task on claude-code, pushes the branch to
 * a local bare remote and opens PR #7 on the loopback GitHub fake. Only then
 * does claude-code run out of quota, so the limit lands in the follow-up run:
 *
 * - a review run continues on codex and answers the feedback exactly once;
 * - a CI repair continues on codex within a single allowed attempt;
 * - a CI repair with every harness limited is deferred, posts no "could not
 *   fix" comment, and runs once codex's limit is cleared.
 *
 * A provider that refuses claude-code's network (HTTP 403) instead of a usage
 * limit moves a review run to codex the same way.
 */

import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import {
  configureFailover,
  createProviderBlockedStub,
  createSwitchedLimitStub,
  invocationCount,
  stubDiagnostics,
} from "../../helpers/harness-stubs";

const cliTest = test.skipIf(!existsSync(cliPath));

const cleanups: Array<{ label: string; run: () => Promise<void> }> = [];
afterEachCleanup(async () => {
  const residue: string[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup.run();
    } catch (error) {
      residue.push(`${cleanup.label}: ${(error as Error).message}`);
    }
  }
  if (residue.length > 0) console.error(`Cleanup left residue:\n${residue.join("\n")}`);
});

/** Open the worker's PR on claude-code, with both harnesses switchable to "limited". */
async function openPrOnPrimary(
  options: {
    workspaceToml?: string[];
    env?: Record<string, string>;
    /** claude-code fails with a provider network refusal instead of a usage limit. */
    refusal?: boolean;
  } = {},
) {
  const fixture = new GitHubOfflineWorker(options);
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  const { worker, github } = fixture;
  const primaryLimit = join(worker.root, "claude-code-limited");
  const fallbackLimit = join(worker.root, "codex-limited");
  const stubs = configureFailover(worker, {
    primaryStub: ({ dir, invocations, agentPath }) =>
      options.refusal
        ? createProviderBlockedStub(dir, "claude-code.sh", invocations, {
            agentPath,
            flagFile: primaryLimit,
          })
        : createSwitchedLimitStub(dir, "claude-code.sh", invocations, agentPath, primaryLimit),
  });
  worker.env.CODEX_CLI_PATH = createSwitchedLimitStub(
    stubs.dir,
    "codex.sh",
    stubs.fallbackInvocations,
    join(worker.root, "agent.ts"),
    fallbackLimit,
  );

  const { branch } = await fixture.openAgentPr();
  const stubDetail = stubDiagnostics(worker, stubs);
  const redact = (text: string) =>
    [github.token, encodeURIComponent(github.token)].reduce(
      (out, secret) => out.replaceAll(secret, "[redacted]"),
      text,
    );
  const detail = () => `${redact(stubDetail())}\n${fixture.detail()}`;
  const spawns = () => ({
    primary: invocationCount(stubs.primaryInvocations),
    fallback: invocationCount(stubs.fallbackInvocations),
  });
  const modes = () => worker.agentInvocations().map((entry) => entry.mode);
  // The PR came from the primary, so the limit can only hit the follow-up run.
  expect(spawns(), detail()).toEqual({ primary: 1, fallback: 0 });
  expect(modes(), detail()).toEqual(["implement"]);

  return {
    fixture,
    worker,
    github,
    branch,
    detail,
    spawns,
    modes,
    head: fixture.remoteSha(branch)!,
    limitPrimary: () => writeFileSync(primaryLimit, ""),
    limitFallback: () => writeFileSync(fallbackLimit, ""),
    restoreFallback: () => rmSync(fallbackLimit),
  };
}

type OpenPr = Awaited<ReturnType<typeof openPrOnPrimary>>;

/** Wait for `harness` to have a persisted usage-limit window. */
function waitForLimit({ worker }: OpenPr, harness: string) {
  return worker.waitFor(`a persisted ${harness} usage-limit window`, () =>
    (worker.rateLimits()[harness] ?? 0) > Date.now() ? true : undefined,
  );
}

/** Let several polls pass, to prove that nothing more happens. */
async function quietPolls({ github, detail }: OpenPr) {
  const before = github.requests.length;
  await Bun.sleep(5_000);
  expect(github.requests.length, detail()).toBeGreaterThan(before);
}

/** The branch moved from `before` to `after` in one ordinary push of the follow-up run. */
async function expectOneFastForward(pr: OpenPr, before: string, after: string, gitLine: number) {
  const { fixture, worker, detail } = pr;
  await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${before} ${after}`.quiet();
  const pushes = fixture.gitLines(gitLine).filter((line) => line.startsWith("push "));
  expect(pushes, detail()).toHaveLength(1);
  expect(pushes[0], detail()).not.toMatch(/--force|\s-f\b|\s\+/);
}

/** Run history as `worker runs --json` prints it, oldest first. */
async function runHistory({ worker, github, detail }: OpenPr) {
  const result = await worker.runCli(["worker", "runs", "--json"]);
  expect(result.exitCode, detail()).toBe(0);
  for (const secret of [github.token, encodeURIComponent(github.token)]) {
    // Compared as booleans, so a failure does not print the token.
    expect((result.stdout + result.stderr).includes(secret)).toBe(false);
    expect(worker.logs.includes(secret)).toBe(false);
  }
  const { runs } = JSON.parse(result.stdout) as {
    runs: Array<{ id: number; origin: string; status: string; harness?: string }>;
  };
  return runs
    .sort((a, b) => a.id - b.id)
    .map(({ origin, status, harness }) => ({ origin, status, harness }));
}

/** The successful implementation run every scenario starts with. */
const IMPLEMENTED = { origin: "local", status: "succeeded", harness: "claude-code" };

const couldNotFix = ({ github }: OpenPr) =>
  github.comments.filter((comment) => comment.body.includes("could not fix"));

cliTest(
  "a review run that hits a usage limit continues on the next harness and answers once",
  async () => {
    const pr = await openPrOnPrimary();
    const { fixture, worker, github, branch, head, detail } = pr;
    const gitLine = fixture.gitLines().length;

    pr.limitPrimary();
    const review = github.addReview("CHANGES_REQUESTED", "Please greet the reviewer instead.");
    const comment = github.addReviewComment(
      "E2E_REVIEW_GREETING: greet the reviewer here.",
      "src/greeting.ts",
      review,
    );

    const headAfter = await fixture.waitForBranchHead(branch, head);
    await worker.waitFor("the worker's reaction on the review comment", () =>
      github.reactions.some((r) => r.kind === "pulls" && r.commentId === comment.id)
        ? true
        : undefined,
    );
    expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(
      'export const greeting = "Hello, reviewer!";',
    );
    await waitForLimit(pr, "claude-code");
    expect(worker.activeHarness(), detail()).toBe("codex");

    // Later polls neither repeat the feedback nor go back to the limited harness.
    await quietPolls(pr);
    expect(pr.spawns(), detail()).toEqual({ primary: 2, fallback: 1 });
    expect(pr.modes(), detail()).toEqual(["implement", "review"]);
    expect(
      github.reactions.map((r) => r.commentId),
      detail(),
    ).toEqual([comment.id]);
    expect(fixture.remoteSha(branch), detail()).toBe(headAfter);
    await expectOneFastForward(pr, head, headAfter, gitLine);
    // One history row per spawn: the limited run is deferred, never failed.
    expect(await runHistory(pr), detail()).toEqual([
      IMPLEMENTED,
      { origin: "pr_mention", status: "deferred", harness: "claude-code" },
      { origin: "pr_mention", status: "succeeded", harness: "codex" },
    ]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  180_000,
);

cliTest(
  "a review run refused by the provider's network continues on the next harness and answers once",
  async () => {
    const pr = await openPrOnPrimary({ refusal: true });
    const { fixture, worker, github, branch, head, detail } = pr;
    const gitLine = fixture.gitLines().length;

    pr.limitPrimary();
    const review = github.addReview("CHANGES_REQUESTED", "Please greet the reviewer instead.");
    const comment = github.addReviewComment(
      "E2E_REVIEW_GREETING: greet the reviewer here.",
      "src/greeting.ts",
      review,
    );

    const headAfter = await fixture.waitForBranchHead(branch, head);
    await worker.waitFor("the worker's reaction on the review comment", () =>
      github.reactions.some((r) => r.kind === "pulls" && r.commentId === comment.id)
        ? true
        : undefined,
    );
    expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(
      'export const greeting = "Hello, reviewer!";',
    );
    await quietPolls(pr);
    expect(pr.spawns(), detail()).toEqual({ primary: 2, fallback: 1 });
    expect(pr.modes(), detail()).toEqual(["implement", "review"]);
    expect(worker.activeHarness(), detail()).toBe("codex");
    // A network block is not a usage-limit window.
    expect(worker.rateLimits()["claude-code"], detail()).toBeUndefined();
    expect(worker.logs).toContain("refused the network for claude-code");
    expect(
      github.comments.filter((c) => /could not/i.test(c.body)),
      detail(),
    ).toEqual([]);
    expect(
      github.reactions.map((r) => r.commentId),
      detail(),
    ).toEqual([comment.id]);
    expect(fixture.remoteSha(branch), detail()).toBe(headAfter);
    await expectOneFastForward(pr, head, headAfter, gitLine);
    expect(await runHistory(pr), detail()).toEqual([
      IMPLEMENTED,
      { origin: "pr_mention", status: "deferred", harness: "claude-code" },
      { origin: "pr_mention", status: "succeeded", harness: "codex" },
    ]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  180_000,
);

cliTest(
  "a CI repair that hits a usage limit is delivered by the next harness within one attempt",
  async () => {
    const pr = await openPrOnPrimary({
      workspaceToml: ["ci_failure_fix = true"],
      env: { CI_FIX_MAX_ATTEMPTS: "1" },
    });
    const { fixture, worker, github, branch, head, detail } = pr;
    const gitLine = fixture.gitLines().length;

    pr.limitPrimary();
    github.failCommitStatus(head, `E2E_CI_FIX_MARKER_${crypto.randomUUID()}`);

    const headAfter = await fixture.waitForBranchHead(branch, head);
    await worker.waitForOutput(/CI fix pushed \(attempt 1\/1\)/, 30_000, "the CI fix push log");
    expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(
      'export const greeting = "Hello, CI!";',
    );
    await waitForLimit(pr, "claude-code");
    expect(worker.activeHarness(), detail()).toBe("codex");

    await quietPolls(pr);
    expect(pr.spawns(), detail()).toEqual({ primary: 2, fallback: 1 });
    expect(pr.modes(), detail()).toEqual(["implement", "ci"]);
    expect(couldNotFix(pr), detail()).toEqual([]);
    expect(fixture.remoteSha(branch), detail()).toBe(headAfter);
    await expectOneFastForward(pr, head, headAfter, gitLine);
    expect(await runHistory(pr), detail()).toEqual([
      IMPLEMENTED,
      { origin: "ci_fix", status: "deferred", harness: "claude-code" },
      { origin: "ci_fix", status: "succeeded", harness: "codex" },
    ]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  180_000,
);

cliTest(
  "a CI repair with every harness limited waits without giving up and runs after clear-limit",
  async () => {
    const pr = await openPrOnPrimary({
      workspaceToml: ["ci_failure_fix = true"],
      env: { CI_FIX_MAX_ATTEMPTS: "1" },
    });
    const { fixture, worker, github, branch, head, detail } = pr;
    const gitLine = fixture.gitLines().length;

    pr.limitPrimary();
    pr.limitFallback();
    github.failCommitStatus(head, `E2E_CI_FIX_MARKER_${crypto.randomUUID()}`);

    await worker.waitForOutput(/CI fix deferred before execution/, 60_000, "the CI fix deferral");
    await waitForLimit(pr, "claude-code");
    await waitForLimit(pr, "codex");

    // The budget is one attempt, so a deferral that spent it would escalate here.
    await quietPolls(pr);
    expect(pr.spawns(), detail()).toEqual({ primary: 2, fallback: 1 });
    expect(pr.modes(), detail()).toEqual(["implement"]);
    expect(couldNotFix(pr), detail()).toEqual([]);
    expect(fixture.remoteSha(branch), detail()).toBe(head);
    expect(
      fixture.gitLines(gitLine).filter((line) => line.startsWith("push ")),
      detail(),
    ).toEqual([]);
    expect(worker.running, detail()).toBe(true);
    expect(await runHistory(pr), detail()).toEqual([
      IMPLEMENTED,
      { origin: "ci_fix", status: "deferred", harness: "claude-code" },
      { origin: "ci_fix", status: "deferred", harness: "codex" },
    ]);

    pr.restoreFallback();
    const cleared = await worker.runCli(["worker", "harness", "clear-limit", "codex", "--json"]);
    expect(cleared.exitCode, detail()).toBe(0);
    expect(JSON.parse(cleared.stdout), detail()).toMatchObject({ cleared: true });

    const headAfter = await fixture.waitForBranchHead(branch, head);
    await worker.waitForOutput(/CI fix pushed \(attempt 1\/1\)/, 30_000, "the CI fix push log");
    expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(
      'export const greeting = "Hello, CI!";',
    );
    await quietPolls(pr);
    expect(pr.spawns(), detail()).toEqual({ primary: 2, fallback: 2 });
    expect(pr.modes(), detail()).toEqual(["implement", "ci"]);
    expect(couldNotFix(pr), detail()).toEqual([]);
    expect(fixture.remoteSha(branch), detail()).toBe(headAfter);
    await expectOneFastForward(pr, head, headAfter, gitLine);
    expect(await runHistory(pr), detail()).toEqual([
      IMPLEMENTED,
      { origin: "ci_fix", status: "deferred", harness: "claude-code" },
      { origin: "ci_fix", status: "deferred", harness: "codex" },
      { origin: "ci_fix", status: "succeeded", harness: "codex" },
    ]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  240_000,
);
