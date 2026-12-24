/**
 * Git hook repair in `webhook serve` review runs, offline.
 *
 * Webhook reviews commit and push through their own code
 * (`lib/webhook/review-git.ts`), not the `address-review` command's. A real
 * `pre-commit` hook in the checkout (the review worktree copies it) rejects the
 * greeting while it carries the marker the deterministic agent plants in its
 * review edit.
 */

import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import {
  BOT_MENTION,
  GitHubWebhookScenario,
  QUIET_PERIOD_MS,
} from "../../helpers/github-webhook-scenario";
import {
  AGENT_BRANCH,
  agentInvocations,
  commitParents,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";

const cliTest = test.skipIf(!existsSync(cliPath));

let scenario: GitHubWebhookScenario | undefined;

afterEachCleanup(async () => {
  const open = scenario;
  scenario = undefined;
  await open?.dispose();
});

/** Open a PR with a rejecting hook, deliver one review and wait for it to settle. */
async function reviewWithHook(hookFix: "fix" | "noop", hookRetries: number) {
  const s = (scenario = new GitHubWebhookScenario());
  const marker = `E2EHOOKMARKER${randomBytes(6).toString("hex").toUpperCase()}`;
  let log = "";
  await s.open({
    env: {
      HOOK_RETRIES: String(hookRetries),
      E2E_HOOK_MARKER: marker,
      E2E_HOOK_MARKER_MODE: "review",
      E2E_HOOK_FIX: hookFix,
      E2E_HOOK_FIX_GREETING: "Hello, reviewer!",
    },
    prepare: () => {
      const { env, root, seed } = s.standalone;
      // The fixture disables hooks through an env override that would outrank
      // the review worktree's config, so drop it and let the product resolve hooks.
      if (env.GIT_CONFIG_KEY_2 !== "core.hooksPath") {
        throw new Error("Fixture no longer pins core.hooksPath in GIT_CONFIG_KEY_2");
      }
      env.GIT_CONFIG_KEY_2 = "e2e.hooksEnabled";
      log = join(root, "hook.log");
      writeFileSync(
        join(seed, ".git/hooks/pre-commit"),
        [
          "#!/bin/sh",
          `if git show :src/greeting.ts | grep -q '${marker}'; then`,
          `  echo reject >> "${log}"`,
          "  echo 'E2E pre-commit hook rejected src/greeting.ts' >&2",
          "  exit 1",
          "fi",
          `echo pass >> "${log}"`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
    },
  });
  const review = s.github.addReview("CHANGES_REQUESTED", `${BOT_MENTION} please address this`);
  const { id: commentId } = s.github.addReviewComment(
    "Please greet the reviewer instead of the world. E2E_REVIEW_GREETING",
    "src/greeting.ts",
    review,
  );
  const { gitBin, remote, invocationsPath } = s.standalone;
  const headBefore = revParse(gitBin, remote, AGENT_BRANCH);
  const payload = s.reviewPayload({ reviewId: review.id });
  const accepted = await s.deliver("pull_request_review", payload);
  expect(accepted.status, s.diagnostics()).toBe(200);
  await s.waitFor("the delivery to settle", () => s.deliverySettled(accepted.deliveryId));

  return {
    s,
    marker,
    commentId,
    headBefore,
    payload,
    deliveryId: accepted.deliveryId,
    head: () => revParse(gitBin, remote, AGENT_BRANCH),
    verdicts: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    agentModes: () => agentInvocations(invocationsPath).map((entry) => entry.mode),
  };
}

cliTest(
  "a webhook review repairs a rejecting pre-commit hook and pushes one fix",
  async () => {
    const run = await reviewWithHook("fix", 2);
    const { s } = run;
    const { gitBin, remote } = s.standalone;

    expect(s.server.stdout, s.diagnostics()).toContain("Git pre-commit hook failed (attempt 1/3)");
    expect(s.server.stdout).not.toContain("Git pre-commit hook failed (attempt 2/3)");
    expect(run.agentModes()).toEqual(["review", "hook-fix"]);
    expect(run.verdicts()).toEqual(["reject", "pass"]);
    expect(commitParents(gitBin, remote, run.head())).toEqual([run.headBefore]);
    expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toBe(
      'export const greeting = "Hello, reviewer!";\n',
    );
    expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).not.toContain(run.marker);
    expect(s.pushLines(), s.diagnostics()).toHaveLength(1);
    expect(s.gitLines().filter((line) => line.includes("--no-verify"))).toEqual([]);
    expect(s.github.reactions).toEqual([
      { kind: "pulls", commentId: run.commentId, content: "hooray" },
    ]);
    expect(s.runs().map((r) => r.status)).toEqual(["succeeded"]);
    expect(s.github.unexpectedRequests).toEqual([]);
    expect(s.secretsInOutput()).toEqual([]);
  },
  180_000,
);

cliTest(
  "a webhook review stops at the hook retry budget without pushing",
  async () => {
    const run = await reviewWithHook("noop", 1);
    const { s } = run;

    expect(s.server.stdout, s.diagnostics()).toContain("Git pre-commit hook failed (attempt 1/2)");
    expect(s.server.stdout).toContain("Max retries (1) exceeded for git hook fixes");
    expect(run.agentModes()).toEqual(["review", "hook-fix"]);
    expect(run.verdicts()).toEqual(["reject", "reject"]);
    expect(run.head()).toBe(run.headBefore);
    expect(s.pushLines()).toEqual([]);
    expect(s.gitLines().filter((line) => line.includes("--no-verify"))).toEqual([]);
    expect(s.github.requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(s.runs()).toEqual([
      expect.objectContaining({ status: "failed", failure_stage: "commit" }),
    ]);
    expect(s.queuedEventStatuses()).toEqual([]);

    // Observed: the failed run still settles the delivery, so redelivering it does not retry.
    const replay = await s.deliver("pull_request_review", run.payload, run.deliveryId);
    expect(replay.body.message).toBe("Duplicate delivery");
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(run.agentModes()).toHaveLength(2);
    expect(s.github.unexpectedRequests).toEqual([]);
    expect(s.secretsInOutput()).toEqual([]);
  },
  180_000,
);
