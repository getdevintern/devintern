/**
 * `devintern <issue> --estimate` against GitHub Issues, fully offline. GitHub
 * has no estimation field, so the estimate is one issue comment, rewritten in
 * place (`PATCH .../issues/comments/:id`) when the issue changed since.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubIssuesScenario, STATUS } from "../../helpers/github-issues-scenario";
import { TRACKER_STATUS_SETTINGS, TRACKER_UNRELATED_LABEL } from "../../helpers/tracker-scenario";

const MARKER = "Automated Story Points Estimation";
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

test.skipIf(!existsSync(cliPath))(
  "built CLI posts one GitHub estimation comment and updates it in place on re-estimate",
  async () => {
    const scenario = new GitHubIssuesScenario([TRACKER_UNRELATED_LABEL]);
    const { github, run } = scenario;
    try {
      const labels = [TRACKER_UNRELATED_LABEL, STATUS.todo];
      // The CLI skips issues created less than 24 hours ago.
      const issue = github.createIssue("Expand the greeting", "Change the greeting.\n", labels, {
        createdAt: new Date(Date.now() - TWO_DAYS_MS).toISOString(),
      });
      await scenario.setup(TRACKER_STATUS_SETTINGS);
      const estimate = async () => {
        const result = await scenario.cli({ taskRef: String(issue), extraArgs: ["--estimate"] });
        const text = `${result.stdout}\n${result.stderr}`;
        expect(result.exitCode, text).toBe(0);
        return text;
      };
      const writes = () => github.writes().map((r) => `${r.method} ${r.path}`);
      const post = `POST /repos/${github.slug}/issues/${issue}/comments`;

      expect(await estimate()).toContain("No story points field found — skipping field update");
      const [comment, ...others] = github.issueComments(issue);
      expect(others).toEqual([]);
      expect(comment!.body).toContain(MARKER);
      expect(comment!.body).toContain("**Story Points:** 3");
      expect(writes()).toEqual([post]);

      // Unchanged issue: skipped before the agent, nothing written.
      expect(await estimate()).toContain("already estimated and not updated since");
      expect(writes()).toEqual([post]);
      expect(run.agentInvocations()).toHaveLength(1);

      github.touch(issue);
      run.env.E2E_ESTIMATE_POINTS = "5";
      expect(await estimate()).toContain("Re-estimating");
      const updated = github.issueComments(issue);
      expect(updated.map((entry) => entry.id)).toEqual([comment!.id]);
      expect(updated[0]!.body).toContain("**Story Points:** 5");
      expect(writes()).toEqual([
        post,
        `PATCH /repos/${github.slug}/issues/comments/${comment!.id}`,
      ]);

      // No label or state change, and no git delivery.
      expect(github.labelHistory(issue)).toEqual([]);
      expect(github.issueState(issue)).toBe("open");
      expect(await run.git("status", "--porcelain", "--", "src")).toBe("");
      expect(await run.git("branch", "--show-current")).toBe(run.base);
      expect(await run.git("rev-parse", "HEAD")).toBe((await run.remoteSha(run.base))!);
      expect(await run.remoteSha(`feature/${issue}`)).toBeUndefined();
      expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual([
        "estimate",
        "estimate",
      ]);
      expect(run.runRecords({ allTasks: true }).map((r) => [r.origin, r.status, r.pr_url])).toEqual(
        [
          ["estimate", "succeeded", null],
          ["estimate", "succeeded", null],
        ],
      );
      scenario.assertContained();
    } finally {
      scenario.dispose();
    }
  },
  150_000,
);
