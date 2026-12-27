/**
 * `sync_team_prs`: automatic base sync on a teammate's conflicting PR, fully
 * offline.
 *
 * The sandbox requirement is checked at startup. The sync itself runs with the
 * explicit `native` provider: it does not wrap the agent process but passes a
 * sandbox settings file to the Claude Code CLI, so the deterministic agent runs
 * under it on any host. On Linux the provider first probes `bwrap`, which a
 * stub answers. The test proves that the provider is applied to the agent that
 * gets the teammate's code, not that the sandbox confines it.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import { recordedArgv, writeArgvRecorder } from "../../helpers/argv-recorder";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import {
  refusedStart,
  startWithTeamPr,
  TEAM_BRANCH,
  waitForSweeps,
} from "../../helpers/github-team-pr";
import { stubExecutable } from "../../helpers/sandbox";
import { FAKE_GITHUB_LOGIN } from "../../providers/fake-github-pulls";

const cliTest = test.skipIf(!existsSync(cliPath));

const OPT_IN = ["sync_team_prs = true"];

let fixture: GitHubOfflineWorker | undefined;
afterEachCleanup(async () => {
  const open = fixture;
  fixture = undefined;
  await open?.dispose();
});

for (const { sandbox, shown } of [
  { sandbox: undefined, shown: "<unset>" },
  { sandbox: "auto", shown: "auto" },
]) {
  cliTest(
    `sync_team_prs is refused at startup with AGENT_SANDBOX ${shown}`,
    async () => {
      const { exitCode, output, agentRan } = await refusedStart({ repoToml: OPT_IN }, sandbox);
      expect(exitCode, output).toBe(1);
      expect(output).toContain("require an explicit agent sandbox provider");
      expect(output).toContain(`fixture (AGENT_SANDBOX=${shown})`);
      expect(agentRan).toBe(false);
    },
    90_000,
  );
}

cliTest(
  "a conflicting PR is synced once for a teammate, never for an outsider, and its reviews start no run",
  async () => {
    const f = (fixture = new GitHubOfflineWorker({
      workspaceToml: ['conflict_resolution = "auto"'],
      repoToml: OPT_IN,
      deriveMergeability: true,
      botUser: true,
      env: { AGENT_SANDBOX: "native", WORKER_BASE_SYNC_QUIET_SECONDS: "1" },
    }));
    const { worker } = f;
    const argvLog = join(worker.root, "agent-argv.jsonl");
    const { headSha } = await startWithTeamPr(f, { association: "CONTRIBUTOR" }, () => {
      const bin = join(worker.root, "bwrap-stub");
      mkdirSync(bin);
      stubExecutable(bin, "bwrap", "#!/bin/sh\nexit 0\n");
      const recorder = join(worker.root, "agent-recorder.ts");
      writeArgvRecorder(recorder, worker.env.AGENT_CLI_PATH!, argvLog);
      Object.assign(worker.env, {
        PATH: [bin, worker.env.PATH].join(delimiter),
        AGENT_CLI_PATH: recorder,
      });
    });
    const { github } = f;
    // Skips the runs before the PR matters: the sandbox readiness probe and the idle task.
    const startupGitCalls = f.gitLines().length;
    const startupRuns = worker.agentInvocations().length;
    const modes = () =>
      worker
        .agentInvocations()
        .slice(startupRuns)
        .map((i) => i.mode);
    const pushes = () =>
      f.gitLines(startupGitCalls).filter((l) => /(^|\s)push\s/.test(l) && l.includes(TEAM_BRANCH));

    const base = await f.commitForBase(
      "src/greeting.ts",
      'export const greeting = "Hello, base!";\n',
      "refs/e2e/base",
    );
    f.setBaseTip(base);
    await waitForSweeps(f, 5);
    expect(github.pr.mergeableState, f.detail()).toBe("dirty");
    const skipped = "for base sync (non-team author: CONTRIBUTOR)";
    expect(worker.logs.includes(skipped), f.detail()).toBe(true);
    expect(modes(), f.detail()).toEqual([]);
    expect(pushes()).toEqual([]);

    // The same conflicting PR by a teammate.
    github.teamPr = { association: "MEMBER" };
    const synced = await f.waitForBranchHead(TEAM_BRANCH, headSha, 90_000);
    expect(await worker.branchFile(TEAM_BRANCH, "src/greeting.ts")).toBe(
      'export const greeting = "Hello, merged!";',
    );
    // One merge commit on top of the teammate's head: a fast-forward, not a rewrite.
    const parents = await Bun.$`git --git-dir=${worker.remote} log -1 --format=%P ${synced}`.text();
    expect(parents.trim().split(" ")).toEqual([headSha, base]);

    // The agent that got the teammate's code was started with the native sandbox settings.
    const resolver = recordedArgv(argvLog).filter((argv) =>
      argv.some((arg) => arg.includes("# Resolve Merge Conflicts")),
    );
    expect(resolver).toHaveLength(1);
    expect(resolver[0]![resolver[0]!.indexOf("--settings") + 1]).toMatch(
      /devintern-native-sandbox-.*sandbox-settings\.json$/,
    );

    // A teammate's PR gets no feedback runs: neither the review nor its comment is acted on.
    const review = github.addReview("CHANGES_REQUESTED", "Please change this.");
    github.addReviewComment("E2E_REVIEW_GREETING: greet the reviewer.", "src/greeting.ts", review);
    await waitForSweeps(f, 5);
    expect(github.pr.mergeableState, f.detail()).toBe("clean");
    expect(modes(), f.detail()).toEqual(["conflict"]);
    expect(f.remoteSha(TEAM_BRANCH)).toBe(synced);
    expect(pushes(), f.detail()).toHaveLength(1);
    expect(pushes()[0]).not.toMatch(/--force|\s-f\b|\s\+/);
    expect(github.workerReplies()).toEqual([]);
    expect(github.reactions).toEqual([]);

    // Positive control: the same request does start a run once it mentions the bot.
    github.addReviewComment(
      `@${FAKE_GITHUB_LOGIN} E2E_REVIEW_GREETING: greet the reviewer.`,
      "src/greeting.ts",
    );
    await worker.waitFor(
      "the mention's review run",
      () => (modes().includes("review") ? true : undefined),
      60_000,
    );
    expect(github.unexpectedRequests, f.detail()).toEqual([]);
    expect(worker.logs.includes(github.token)).toBe(false);
  },
  300_000,
);
