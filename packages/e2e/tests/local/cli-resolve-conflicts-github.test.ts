/**
 * Standalone `devintern resolve-conflicts <GitHub PR URL>` options, offline.
 *
 * Mirrors `cli-resolve-conflicts.test.ts` (GitLab): the built CLI runs from
 * the seeded checkout against the loopback GitHub PR fake and a local bare
 * repository whose base branch conflicts with the PR branch. Covers a stale
 * `--expected-head` / `--expected-base` (deferred, no agent, no push),
 * `--no-push`, and the default merge-and-push with current guards.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubStandaloneScenario } from "../../helpers/github-standalone-scenario";
import {
  AGENT_BRANCH,
  BASE_BRANCH,
  BASE_CONFLICT_GREETING,
  agentInvocations,
  commitParents,
  isAncestor,
  mergesCleanly,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";

const cliTest = test.skipIf(!existsSync(cliPath));

const MERGED_GREETING = 'export const greeting = "Hello, merged!";\n';
const STALE_SHA = "0".repeat(40);

let scenario: GitHubStandaloneScenario | undefined;

afterEachCleanup(() => {
  scenario?.dispose();
  scenario = undefined;
});

cliTest(
  "resolve-conflicts (GitHub): stale guards defer, --no-push stays local, current guards merge and push",
  async () => {
    const s = new GitHubStandaloneScenario();
    scenario = s;
    await s.open("conflict");
    const { gitBin, remote } = s;
    const url = s.github.prUrl;
    const headBefore = revParse(gitBin, remote, AGENT_BRANCH);
    const baseTip = revParse(gitBin, remote, BASE_BRANCH);
    expect(mergesCleanly(gitBin, remote, baseTip, headBefore)).toBe(false);
    // GitHub's `base.sha` (the base branch tip) is what `--expected-base` is compared with.
    const writes = () => s.github.requests.filter((r) => r.method !== "GET");

    // A stale head or base defers (exit 2) before the agent or any push.
    for (const [flag, message] of [
      ["--expected-head", "Deferred: PR head changed before execution"],
      ["--expected-base", "Deferred: PR base changed before execution"],
    ] as const) {
      const result = await s.run(["resolve-conflicts", url, flag, STALE_SHA]);
      expect(result.exitCode, s.output(result)).toBe(2);
      expect(result.stdout, s.output(result)).toContain(message);
    }
    expect(agentInvocations(s.invocationsPath)).toEqual([]);
    expect(revParse(gitBin, remote, AGENT_BRANCH)).toBe(headBefore);
    expect(writes()).toEqual([]);

    // --no-push resolves and commits locally; the remote branch is unchanged.
    const noPush = await s.run(["resolve-conflicts", "--no-push", url]);
    expect(noPush.exitCode, s.output(noPush)).toBe(0);
    expect(agentInvocations(s.invocationsPath)).toEqual([{ mode: "conflict" }]);
    expect(revParse(gitBin, remote, AGENT_BRANCH)).toBe(headBefore);
    expect(writes()).toEqual([]);

    // Current guards: merge the base into the branch and push without
    // rewriting history (a merge commit on top of the old head).
    const result = await s.run([
      "resolve-conflicts",
      url,
      "--expected-head",
      headBefore,
      "--expected-base",
      baseTip,
    ]);
    expect(result.exitCode, s.output(result)).toBe(0);
    expect(agentInvocations(s.invocationsPath)).toEqual([
      { mode: "conflict" },
      { mode: "conflict" },
    ]);
    const headAfter = revParse(gitBin, remote, AGENT_BRANCH);
    expect(commitParents(gitBin, remote, headAfter)).toEqual([headBefore, baseTip]);
    expect(isAncestor(gitBin, remote, headBefore, headAfter)).toBe(true);
    expect(mergesCleanly(gitBin, remote, baseTip, headAfter)).toBe(true);
    expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toBe(MERGED_GREETING);
    expect(revParse(gitBin, remote, BASE_BRANCH)).toBe(baseTip);
    expect(showFile(gitBin, remote, BASE_BRANCH, "src/greeting.ts")).toBe(BASE_CONFLICT_GREETING);
    expect(s.github.unexpectedRequests).toEqual([]);
    for (const r of [result, noPush]) expect(s.output(r)).not.toContain(s.github.token);
    // The only GitHub write is the outcome comment on the PR.
    expect(writes()).toEqual([
      expect.objectContaining({
        method: "POST",
        path: `/repos/${s.github.slug}/issues/${s.github.number}/comments`,
      }),
    ]);
    expect(s.github.comments).toHaveLength(1);
    expect(s.github.comments[0]?.body).toContain("devintern resolved them and pushed the merge");
  },
  300_000,
);
