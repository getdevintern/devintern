/**
 * Git hook repair in `webhook serve` review runs, offline.
 *
 * Webhook reviews commit and push through their own code
 * (`lib/webhook/review-git.ts`), not the `address-review` command's. A real
 * `pre-commit` or `pre-push` hook in the checkout (the review worktree copies
 * it) rejects the greeting while it carries the marker the deterministic agent
 * plants in its review edit.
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

interface HookCase {
  name: "pre-commit" | "pre-push";
  /**
   * Shell condition under which the hook rejects, given the marker check and
   * the file holding one verdict line per earlier run. Default: the marker check.
   */
  rejectWhen?: (hasMarker: string, log: string) => string;
}

/** Open a PR with a rejecting hook, deliver one review and wait for it to settle. */
async function reviewWithHook(
  hookFix: "fix" | "noop" | "edit",
  hookRetries: number,
  hook: HookCase = { name: "pre-commit" },
) {
  const s = (scenario = new GitHubWebhookScenario());
  const marker = `E2EHOOKMARKER${randomBytes(6).toString("hex").toUpperCase()}`;
  const rejection = `E2E ${hook.name} hook rejected src/greeting.ts ${randomBytes(6).toString("hex")}`;
  let log = "";
  let promptFile = "";
  await s.open({
    recordEgress: true,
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
      promptFile = env.E2E_AGENT_PROMPT_FILE = join(root, "agent-prompts.txt");
      log = join(root, "hook.log");
      writeFileSync(log, "");
      // pre-commit judges what is staged; pre-push judges the commit being pushed.
      const revision = hook.name === "pre-commit" ? "" : "HEAD";
      const hasMarker = `git show ${revision}:src/greeting.ts | grep -q '${marker}'`;
      writeFileSync(
        join(seed, ".git/hooks", hook.name),
        [
          "#!/bin/sh",
          `if ${hook.rejectWhen?.(hasMarker, log) ?? hasMarker}; then`,
          `  echo reject >> "${log}"`,
          `  echo '${rejection}' >&2`,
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
    rejection,
    commentId,
    headBefore,
    payload,
    deliveryId: accepted.deliveryId,
    head: () => revParse(gitBin, remote, AGENT_BRANCH),
    verdicts: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    /** What the review turn got, then what each hook-repair turn got. */
    prompts: () => readFileSync(promptFile, "utf8").split("# Git Hook Error - Fix Required"),
    /** `git push` runs that could update the remote. */
    publishes: () => s.pushLines().filter((line) => !line.includes("--dry-run")),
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

for (const { name, hook, failure, verdicts, pushes } of [
  {
    name: "before the push",
    hook: { name: "pre-push" },
    failure: "Pre-push hook failed during initial validation",
    // Rejected, then: the check of the repair, the second validation, the push.
    verdicts: ["reject", "pass", "pass", "pass"],
    pushes: 1,
  },
  {
    // The local validation is the hook's first run, so this one only rejects `git push`.
    name: "during the push",
    hook: {
      name: "pre-push",
      rejectWhen: (hasMarker, log) => `[ -s "${log}" ] && ${hasMarker}`,
    },
    failure: "Git pre-push hook failed during actual push",
    verdicts: ["pass", "reject", "pass", "pass"],
    pushes: 2, // the rejected one and its retry
  },
] satisfies Array<{
  name: string;
  hook: HookCase;
  failure: string;
  verdicts: string[];
  pushes: number;
}>) {
  cliTest(
    `a webhook review repairs a pre-push hook that rejects ${name} and pushes one fix`,
    async () => {
      const run = await reviewWithHook("fix", 2, hook);
      const { s } = run;
      const { gitBin, remote } = s.standalone;

      expect(s.server.stdout, s.diagnostics()).toContain(`${failure} (attempt 1/3)`);
      expect(s.server.stdout).not.toContain("(attempt 2/3)");
      expect(run.agentModes()).toEqual(["review", "hook-fix"]);
      // Only the repair turn got the hook's own output.
      const [reviewPrompt, ...repairPrompts] = run.prompts();
      expect(reviewPrompt).not.toContain(run.rejection);
      expect(repairPrompts).toHaveLength(1);
      expect(repairPrompts[0]).toContain(run.rejection);

      expect(run.verdicts()).toEqual(verdicts);
      expect(commitParents(gitBin, remote, run.head())).toEqual([run.headBefore]);
      expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toBe(
        'export const greeting = "Hello, reviewer!";\n',
      );
      expect(run.publishes(), s.diagnostics()).toHaveLength(pushes);
      expect(s.gitLines().filter((line) => line.includes("--no-verify"))).toEqual([]);
      expect(s.github.reactions).toEqual([
        { kind: "pulls", commentId: run.commentId, content: "hooray" },
      ]);
      expect(s.runs().map((r) => r.status)).toEqual(["succeeded"]);
      expect(s.github.unexpectedRequests).toEqual([]);
      expect(s.egress()).toEqual([]);
      expect(s.secretsInOutput()).toEqual([]);
    },
    180_000,
  );
}

for (const { name, hook, hookFix, repairs, verdicts, message } of [
  {
    name: "that a repair turn leaves as it was",
    hook: { name: "pre-push" },
    hookFix: "noop",
    repairs: 1,
    verdicts: ["reject", "reject"],
    message: "The repair turn changed no files or commits",
  },
  {
    name: "that no repair turn fixes, up to HOOK_RETRIES,",
    hook: { name: "pre-push" },
    hookFix: "edit",
    repairs: 2,
    verdicts: ["reject", "reject", "reject"],
    message: "Max retries (2) exceeded for pre-push hook fixes",
  },
  {
    // Passing the check after each repair makes the run validate again, so only
    // the budget ends it: odd runs of the hook reject, even ones pass.
    name: "that fails again after each repair, up to HOOK_RETRIES,",
    hook: {
      name: "pre-push",
      rejectWhen: (_, log) => `[ $(( $(wc -l < "${log}") % 2 )) -eq 0 ]`,
    },
    hookFix: "edit",
    repairs: 2,
    verdicts: ["reject", "pass", "reject", "pass", "reject"],
    message: "Max retries (2) exceeded for pre-push hook fixes",
  },
] satisfies Array<{
  name: string;
  hook: HookCase;
  hookFix: "noop" | "edit";
  repairs: number;
  verdicts: string[];
  message: string;
}>) {
  cliTest(
    `a webhook review with a pre-push hook ${name} pushes nothing and is not addressed`,
    async () => {
      const run = await reviewWithHook(hookFix, 2, hook);
      const { s } = run;

      expect(s.server.stdout, s.diagnostics()).toContain(message);
      expect(run.agentModes()).toEqual(["review", ...Array<string>(repairs).fill("hook-fix")]);
      expect(run.verdicts()).toEqual(verdicts);

      expect(run.head()).toBe(run.headBefore);
      // The repair is checked with dry runs, through the hook; nothing else was pushed.
      expect(s.pushLines()).toHaveLength(repairs);
      expect(run.publishes()).toEqual([]);
      expect(s.gitLines().filter((line) => line.includes("--no-verify"))).toEqual([]);

      expect(s.server.stdout).not.toContain("Successfully addressed review");
      expect(s.github.requests.filter((r) => r.method !== "GET")).toEqual([]);
      expect(s.runs()).toEqual([
        expect.objectContaining({ status: "failed", failure_stage: "publish" }),
      ]);
      expect(s.queuedEventStatuses()).toEqual([]);
      expect(s.github.unexpectedRequests).toEqual([]);
      expect(s.egress()).toEqual([]);
      expect(s.secretsInOutput()).toEqual([]);
    },
    180_000,
  );
}
