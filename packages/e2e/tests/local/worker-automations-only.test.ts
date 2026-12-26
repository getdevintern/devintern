/**
 * `[workspace].mode = "automations_only"` on a real `devintern worker`, offline.
 *
 * The worker gets every credential that would otherwise turn PR follow-up on:
 * `GITHUB_TOKEN`, a GitLab code-host profile pointing at a loopback
 * {@link FakeGitlabForge}, and a relay pairing to a {@link FakeRelay}. An
 * open agent MR is registered while it runs, with
 * `poll_interval = 1`. An ad-hoc `worker add` task (allowed in the mode) is
 * the observable that time passed: while it runs, a full-mode worker would
 * read the MR's discussions every second (the positive control is
 * `worker-gitlab-follow-up-opt-outs.test.ts`).
 *
 * Expected: no forge request, no relay request, no PR job or run besides the
 * ad-hoc task, no push, the ad-hoc task runs without `--create-pr`, and a
 * `worker add --after` task is refused (it would wait on a PR that never opens).
 */

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeGitlabForge } from "../../helpers/fake-gitlab-forge";
import { FakeRelay } from "../../helpers/fake-relay";
import {
  gitPushLines,
  installGitlabGitRewrite,
  registerGitlabMergeRequest,
} from "../../helpers/gitlab-worker-follow-up";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { writeRelayState } from "../../helpers/relay-state";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";

const cliTest = test.skipIf(!existsSync(cliPath));

const PROJECT_PATH = "fixture/repo";
const AGENT_BRANCH = "devintern/e2e-1-greeting";
/** Five `poll_interval = 1` ticks. */
const QUIET_WINDOW_MS = 5_000;

function revParse(gitBin: string, gitDir: string, branch: string): string {
  const result = spawnSync(gitBin, ["--git-dir", gitDir, "rev-parse", `refs/heads/${branch}`], {
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git rev-parse ${branch} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** An open agent branch whose MR a full-mode worker would poll every second. */
async function seedAgentBranch(worker: WorkerFixture, gitBin: string): Promise<void> {
  const git = (...args: string[]) => checkedCommand([gitBin, ...args], worker.seed, worker.env);
  await git("checkout", "-b", AGENT_BRANCH);
  writeFileSync(
    join(worker.seed, "src/greeting.ts"),
    'export const greeting = "Hello, branch!";\n',
  );
  await git("commit", "-am", "Branch greeting");
  await git("push", "origin", AGENT_BRANCH);
  await git("checkout", worker.baseBranch);
}

cliTest(
  "automations-only worker runs no PR follow-up or relay work despite GITHUB_TOKEN, GitLab credentials, and a relay",
  async () => {
    const gitBin = Bun.which("git");
    if (!gitBin) throw new Error("git is required for this fixture");
    const forgeToken = randomToken("glpat-e2e-");
    const relayToken = randomToken("drt_e2e");
    const githubToken = randomToken("ghp_e2e");
    let egress: RecordingProxy | undefined;
    let forge: FakeGitlabForge | undefined;
    let relay: FakeRelay | undefined;
    let worker: WorkerFixture | undefined;
    try {
      egress = await startRecordingProxy();
      relay = new FakeRelay({ token: relayToken, holdMs: 1_000 });
      worker = new WorkerFixture({
        rootPrefix: "devintern-e2e-automations-only-",
        // A disabled automation is the configured work that keeps the worker up.
        automations: [
          {
            id: "keep-alive",
            enabled: false,
            prompt: "This disabled automation only keeps the workspace worker alive.",
            cron: "0 0 1 1 *",
          },
        ],
        workspaceTomlExtra: 'poll_interval = 1\ntask_query = "status: todo"',
        env: {
          ...proxyEnvironment(egress.url),
          WORKER_RELAY_URL: relay.url,
          GITHUB_TOKEN: githubToken,
        },
      });
      await worker.prepare();
      await seedAgentBranch(worker, gitBin);
      const headSha = revParse(gitBin, worker.remote, AGENT_BRANCH);
      const baseSha = revParse(gitBin, worker.remote, worker.baseBranch);

      forge = new FakeGitlabForge({
        gitDir: worker.remote,
        gitBin,
        sourceBranch: AGENT_BRANCH,
        targetBranch: worker.baseBranch,
        token: forgeToken,
      });
      const remoteUrl = `${forge.baseUrl}/${PROJECT_PATH}.git`;
      Object.assign(worker.env, {
        DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
        GITLAB_CODE_HOST_URL: forge.baseUrl,
        GITLAB_CODE_HOST_TOKEN: forgeToken,
        DEVINTERN_REVIEW_WORKTREE_PATH: join(worker.root, "review-worktree"),
      });
      const gitLog = installGitlabGitRewrite(worker, gitBin, remoteUrl);
      const tomlPath = join(worker.workspaceDir, "workspace.toml");
      const toml = readFileSync(tomlPath, "utf8");
      if (!toml.startsWith("[workspace]\n") || !toml.includes(`remote = "${worker.remote}"`)) {
        throw new Error("generated workspace.toml did not have the expected shape");
      }
      writeFileSync(
        tomlPath,
        toml
          .replace(
            "[workspace]\n",
            '[workspace]\nmode = "automations_only"\nci_failure_fix = true\n',
          )
          .replace(`remote = "${worker.remote}"`, `remote = "${remoteUrl}"`),
      );
      writeRelayState(worker.workspaceDir, relay.url, relayToken);

      worker.start();
      await worker.waitForReady();
      await worker.waitForOutput(
        /automations-only mode: no tracker, error-monitor, relay, or PR work/,
        20_000,
        "the automations-only startup line",
      );
      const registeredAt = Date.now();
      registerGitlabMergeRequest(worker, {
        instanceUrl: forge.baseUrl,
        projectPath: PROJECT_PATH,
        branch: AGENT_BRANCH,
      });

      const task = await worker.addTask({
        title: "Expand the greeting",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      const { task: settled, runs } = await worker.waitForSettled(task.id);
      // Five full poll intervals with the MR registered: a full-mode worker
      // reads its discussions on each one.
      await worker.waitFor("five poll intervals after registering the MR", () =>
        Date.now() - registeredAt >= QUIET_WINDOW_MS ? true : undefined,
      );
      const diagnostics = [
        `task: ${JSON.stringify(settled)}`,
        `runs: ${JSON.stringify(worker.runRecords().map((run) => [run.origin, run.status]))}`,
        `forge requests: ${JSON.stringify(forge.requests)}`,
        `relay requests: ${relay.requests.length}`,
        `egress: ${JSON.stringify(egress.requests())}`,
        worker.tail(),
      ]
        .join("\n")
        .split(forgeToken)
        .join("[redacted]");

      // Ad-hoc tasks run, without --create-pr: committed locally, never pushed.
      expect(settled.status, diagnostics).toBe("done");
      expect(
        runs.map((run) => run.status),
        diagnostics,
      ).toEqual(["succeeded"]);
      expect(worker.agentInvocations(), diagnostics).toEqual([{ mode: "implement" }]);
      expect(gitPushLines(gitLog), diagnostics).toEqual([]);

      // A dependent task is refused: it would wait on a PR that never opens.
      const dependent = await worker.runAdd([
        "--repo",
        worker.repoName,
        "--title",
        "Follow-up",
        "--after",
        settled.task_key,
      ]);
      expect(dependent.exitCode, dependent.stderr).toBe(1);
      expect(dependent.stderr).toContain(
        `cannot depend on ${settled.task_key}: task dependencies need PRs, and [workspace].mode = "automations_only" opens none.`,
      );
      expect(worker.findInjectedTask({ taskKey: "local-follow-up" }), diagnostics).toBeUndefined();

      // No PR follow-up: the registered MR was never read, nothing else ran.
      expect(forge.requests, diagnostics).toEqual([]);
      expect(
        worker.runRecords().map((run) => run.origin),
        diagnostics,
      ).toEqual([runs[0]?.origin]);
      expect(revParse(gitBin, worker.remote, AGENT_BRANCH), diagnostics).toBe(headSha);
      expect(revParse(gitBin, worker.remote, worker.baseBranch), diagnostics).toBe(baseSha);
      // No relay: not even the worker identity registration.
      expect(relay.requests, diagnostics).toEqual([]);
      expect(egress.requests(), diagnostics).toEqual([]);
      expect(worker.running, diagnostics).toBe(true);
    } finally {
      await worker?.dispose();
      await relay?.cleanup();
      await forge?.stop();
      await egress?.close();
    }
  },
  180_000,
);
