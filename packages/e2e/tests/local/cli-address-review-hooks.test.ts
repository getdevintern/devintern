/**
 * Git hook repair and the retry budget in `devintern address-review`, offline.
 *
 * The built CLI runs from the seeded checkout against the loopback GitHub PR
 * fake and a local bare repository. A real `pre-commit` or `pre-push` hook,
 * installed in the checkout's common Git directory after seeding (the review
 * worktree copies it from there), rejects the greeting while it carries the
 * marker the deterministic agent plants in its review edit.
 */

import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubStandaloneScenario } from "../../helpers/github-standalone-scenario";
import {
  AGENT_BRANCH,
  agentInvocations,
  commitParents,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";
import { AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";

const cliTest = test.skipIf(!existsSync(cliPath));

const REVIEW_GREETING = 'export const greeting = "Hello, reviewer!";\n';

type HookName = "pre-commit" | "pre-push";

let scenario: GitHubStandaloneScenario | undefined;

afterEachCleanup(() => {
  scenario?.dispose();
  scenario = undefined;
});

/**
 * Seed a PR with one inline review comment, then install a hook that rejects
 * the marker and logs every verdict. `run` executes `address-review` with the
 * agent planting the marker in its review edit.
 */
async function openWithHook(hook: HookName, hookFix: "fix" | "noop" | "edit", hookRetries: number) {
  scenario = new GitHubStandaloneScenario();
  const s = scenario;
  await s.open();
  const review = s.github.addReview("CHANGES_REQUESTED", "Please address the inline note.");
  const { id: commentId } = s.github.addReviewComment(
    "Please greet the reviewer instead of the world. E2E_REVIEW_GREETING",
    "src/greeting.ts",
    review,
  );

  // The fixture disables hooks through an env override that would outrank the
  // review worktree's config, so drop it and let the product resolve hooks.
  if (s.env.GIT_CONFIG_KEY_2 !== "core.hooksPath") {
    throw new Error("Fixture no longer pins core.hooksPath in GIT_CONFIG_KEY_2");
  }
  s.env.GIT_CONFIG_KEY_2 = "e2e.hooksEnabled";

  const marker = `E2EHOOKMARKER${randomBytes(6).toString("hex").toUpperCase()}`;
  const log = join(s.root, "hook.log");
  // pre-commit judges what is staged; pre-push judges the commit being pushed.
  const revision = hook === "pre-commit" ? "" : "HEAD";
  writeFileSync(
    join(s.seed, ".git/hooks", hook),
    [
      "#!/bin/sh",
      `if git show ${revision}:src/greeting.ts | grep -q '${marker}'; then`,
      `  echo reject >> "${log}"`,
      `  echo 'E2E ${hook} hook rejected src/greeting.ts' >&2`,
      "  exit 1",
      "fi",
      `echo pass >> "${log}"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  return {
    s,
    marker,
    commentId,
    headBefore: revParse(s.gitBin, s.remote, AGENT_BRANCH),
    verdicts: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    agentModes: () => agentInvocations(s.invocationsPath).map((entry) => entry.mode),
    run: () =>
      s.run(["address-review", s.github.prUrl], {
        HOOK_RETRIES: String(hookRetries),
        E2E_HOOK_MARKER: marker,
        E2E_HOOK_MARKER_MODE: "review",
        E2E_HOOK_FIX: hookFix,
        E2E_HOOK_FIX_GREETING: "Hello, reviewer!",
      }),
  };
}

/** Every patch of every commit on any ref of the bare remote. */
function remoteHistory(s: GitHubStandaloneScenario): string {
  const log = Bun.spawnSync([s.gitBin, "-C", s.remote, "log", "--all", "-p"], { env: s.env });
  expect(log.exitCode, log.stderr.toString()).toBe(0);
  return log.stdout.toString();
}

/** One marker-free commit on the PR branch, and the usual reaction as the only write. */
function expectRepairDelivered(run: Awaited<ReturnType<typeof openWithHook>>): void {
  const { s, marker, commentId, headBefore } = run;
  const head = revParse(s.gitBin, s.remote, AGENT_BRANCH);
  expect(commitParents(s.gitBin, s.remote, head)).toEqual([headBefore]);
  expect(showFile(s.gitBin, s.remote, AGENT_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);
  const history = remoteHistory(s);
  expect(history).toContain("Hello, reviewer!");
  expect(history).not.toContain(marker);
  expect(s.github.reactions).toEqual([{ kind: "pulls", commentId, content: "hooray" }]);
  expect(s.github.workerReplies()).toEqual([]);
  expect(s.github.requests.filter((r) => r.method !== "GET")).toHaveLength(1);
  expect(s.github.unexpectedRequests).toEqual([]);
}

/** Nothing reached the remote, and the comment was neither answered nor reacted to. */
function expectNothingDelivered(run: Awaited<ReturnType<typeof openWithHook>>): void {
  const { s, marker, headBefore } = run;
  expect(revParse(s.gitBin, s.remote, AGENT_BRANCH)).toBe(headBefore);
  expect(remoteHistory(s)).not.toContain(marker);
  expect(s.github.requests.filter((r) => r.method !== "GET")).toEqual([]);
  expect(s.github.reactions).toEqual([]);
  expect(s.github.workerReplies()).toEqual([]);
  expect(s.github.unexpectedRequests).toEqual([]);
}

cliTest(
  "address-review repairs a rejecting pre-push hook and pushes the repaired commit",
  async () => {
    const run = await openWithHook("pre-push", "fix", 2);
    const result = await run.run();
    const output = run.s.output(result);

    expect(result.exitCode, output).toBe(0);
    expect(result.stdout).toContain("Git pre-push hook failed (attempt 1/3)");
    expect(result.stdout).not.toContain("Git pre-push hook failed (attempt 2/3)");
    expect(run.agentModes()).toEqual(["review", "hook-fix"]);
    // Rejected once, then passed (the fix verification and the real push).
    const [first, ...rest] = run.verdicts();
    expect(first).toBe("reject");
    expect(rest.length).toBeGreaterThan(0);
    expect(rest.every((verdict) => verdict === "pass")).toBe(true);
    expectRepairDelivered(run);
    expect(run.s.leaksToken(result)).toBe(false);
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "address-review repairs a rejecting pre-commit hook before anything is pushed",
  async () => {
    const run = await openWithHook("pre-commit", "fix", 2);
    const result = await run.run();
    const output = run.s.output(result);

    expect(result.exitCode, output).toBe(0);
    expect(result.stdout).toContain("Git hook failed (attempt 1/3)");
    expect(result.stdout).not.toContain("Git hook failed (attempt 2/3)");
    expect(run.agentModes()).toEqual(["review", "hook-fix"]);
    expect(run.verdicts()).toEqual(["reject", "pass"]);
    expectRepairDelivered(run);
    expect(run.s.leaksToken(result)).toBe(false);
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "address-review stops at the hook retry budget without pushing or reacting",
  async () => {
    const run = await openWithHook("pre-commit", "noop", 2);
    const result = await run.run();
    const output = run.s.output(result);

    expect(result.exitCode, output).not.toBe(0);
    expect(result.stdout).toContain("Git hook failed (attempt 2/3)");
    expect(result.stdout).toContain("Max retries (2) exceeded for git hook fixes");
    expect(run.agentModes()).toEqual(["review", "hook-fix", "hook-fix"]);
    expect(run.verdicts()).toEqual(["reject", "reject", "reject"]);
    expectNothingDelivered(run);
    expect(run.s.leaksToken(result)).toBe(false);
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "address-review uses the whole budget on a pre-push hook no fix turn repairs",
  async () => {
    const run = await openWithHook("pre-push", "edit", 2);
    const result = await run.run();
    const output = run.s.output(result);

    expect(result.exitCode, output).not.toBe(0);
    expect(result.stdout).toContain("Git pre-push hook failed (attempt 2/3)");
    expect(result.stdout).toContain("Max retries (2) exceeded for git hook fixes");
    expect(run.agentModes()).toEqual(["review", "hook-fix", "hook-fix"]);
    expect(run.verdicts()).toEqual(["reject", "reject", "reject"]);
    expectNothingDelivered(run);
    expect(run.s.leaksToken(result)).toBe(false);
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "address-review gives up on a pre-push hook after a fix turn that changes nothing",
  async () => {
    const run = await openWithHook("pre-push", "noop", 2);
    const result = await run.run();
    const output = run.s.output(result);

    expect(result.exitCode, output).not.toBe(0);
    expect(result.stdout).toContain("Could not fix git pre-push hook errors automatically");
    expect(result.stdout).toContain("The repair turn changed no files or commits");
    expect(run.agentModes()).toEqual(["review", "hook-fix"]);
    expect(run.verdicts()).toEqual(["reject", "reject"]);
    expectNothingDelivered(run);
    expect(run.s.leaksToken(result)).toBe(false);
  },
  AGENT_TEST_TIMEOUT_MS,
);
