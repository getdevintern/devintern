/**
 * Bitbucket Cloud PR delivery by the built CLI, fully offline.
 *
 * `origin` is `https://bitbucket.org/e2e-ws/fixture.git`, rewritten onto a
 * local bare repository, and `FakeBitbucket` answers
 * `https://api.bitbucket.org` through a fetch preload. All other HTTP(S) goes
 * to a recording proxy that refuses it, so each test can assert there was no
 * unexpected egress.
 */

import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { throwCleanupFailures } from "../../helpers/cleanup";
import type { CleanupFailure } from "../../helpers/cleanup";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { installGitlabGitRewrite } from "../../helpers/gitlab-worker-follow-up";
import { checkedCommand, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { WorkerFixture } from "../../helpers/worker";
import { FakeBitbucket } from "../../providers/fake-bitbucket";

const PRELOAD = resolve(import.meta.dir, "../../helpers/bitbucket-api-redirect-preload.cjs");
const PR_ROUTE = "/2.0/repositories/e2e-ws/fixture/pullrequests";

/** Environment that points a CLI process at the fake and refuses other egress. */
function offlineEnvironment(
  bitbucket: FakeBitbucket,
  proxy: RecordingProxy,
): Record<string, string> {
  return {
    ...proxyEnvironment(proxy.url),
    BUN_OPTIONS: `--preload ${PRELOAD}`,
    E2E_BITBUCKET_API_URL: bitbucket.url,
  };
}

/** Run every cleanup step, then report all the ones that failed. */
async function cleanUp(steps: Array<[string, () => unknown]>): Promise<void> {
  const failures: CleanupFailure[] = [];
  for (const [resource, step] of steps) {
    try {
      await step();
    } catch (error) {
      failures.push({ resource, error });
    }
  }
  throwCleanupFailures("Bitbucket offline cleanup failed", failures);
}

/**
 * Assert the token, plain or URL-encoded, is in none of `texts` and in no file
 * under `root` (run-record database, task output, logs, git config).
 */
function expectNoTokenLeak(token: string, root: string, ...texts: string[]): void {
  const secrets = [token, encodeURIComponent(token)];
  for (const secret of secrets) {
    for (const text of texts) expect(text.includes(secret)).toBe(false);
  }
  const leaked = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => {
      const content = readFileSync(path);
      return secrets.some((secret) => content.includes(secret));
    });
  expect(leaked).toEqual([]);
}

interface Delivery {
  run: FixtureWorkspace;
  bitbucket: FakeBitbucket;
  proxy: RecordingProxy;
}

/** A one-shot fixture checkout whose `origin` is the fake's Bitbucket repository. */
async function withDelivery(scenario: (delivery: Delivery) => Promise<void>): Promise<void> {
  const run = new FixtureWorkspace("BITBUCKET_TOKEN");
  let bitbucket: FakeBitbucket | undefined;
  let proxy: RecordingProxy | undefined;
  try {
    bitbucket = new FakeBitbucket();
    proxy = await startRecordingProxy();
    const remote = join(run.root, "remote.git");
    await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
    await run.prepare(remote, "unused-git-token", {});
    installGitlabGitRewrite(
      { root: run.root, remote, env: run.env },
      Bun.which("git") ?? "git",
      bitbucket.remoteUrl,
    );
    await run.git("remote", "set-url", "origin", bitbucket.remoteUrl);
    Object.assign(run.env, offlineEnvironment(bitbucket, proxy));
    await scenario({ run, bitbucket, proxy });
  } finally {
    await cleanUp([
      ["fake Bitbucket server", () => bitbucket?.stop()],
      ["recording proxy", () => proxy?.close()],
      [run.root, () => run.dispose()],
    ]);
  }
}

/** The pushed head holds exactly the fake agent's edit on top of the base. */
async function expectPushedImplementation(run: FixtureWorkspace): Promise<void> {
  const sha = await run.remoteSha(run.head);
  expect(sha).toBe(await run.git("rev-parse", run.head));
  expect(await run.git("diff", "--name-only", `${run.base}...${sha}`)).toBe("src/greeting.ts");
}

test.skipIf(!existsSync(cliPath))(
  "Bitbucket: a task run pushes the branch and opens one pull request",
  async () => {
    await withDelivery(async ({ run, bitbucket, proxy }) => {
      const result = await run.runTask({ apiToken: bitbucket.token });
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`✅ Pull request created: ${bitbucket.pullRequestUrl}`);
      await expectPushedImplementation(run);

      expect(bitbucket.requests).toEqual([
        {
          method: "POST",
          path: PR_ROUTE,
          status: 201,
          bearerMatched: true,
          body: {
            title: `[${run.taskKey}] Expand the greeting`,
            description: expect.stringContaining("Expand the greeting"),
            source: { branch: { name: run.head } },
            destination: { branch: { name: run.base } },
            close_source_branch: false,
          },
        },
      ]);
      expect(run.runRecords()).toMatchObject([
        { status: "succeeded", pr_url: bitbucket.pullRequestUrl },
      ]);
      expect(proxy.requests()).toEqual([]);
      expectNoTokenLeak(bitbucket.token, run.root, output);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "Bitbucket: without BITBUCKET_TOKEN the branch is pushed and no pull request is requested",
  async () => {
    await withDelivery(async ({ run, bitbucket, proxy }) => {
      const result = await run.runTask();
      const message =
        "Bitbucket client not configured. Please set BITBUCKET_TOKEN environment variable.";

      // The process exits 0; the failed delivery is reported in the output and
      // the run record.
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`PR creation failed: ${message}`);
      expect(result.stdout).not.toContain("Pull request created");
      await expectPushedImplementation(run);
      expect(bitbucket.requests).toEqual([]);
      expect(run.runRecords()).toMatchObject([
        {
          status: "failed",
          pr_url: null,
          outcome_reason: `pushed but PR creation failed: ${message}`,
        },
      ]);
      expect(proxy.requests()).toEqual([]);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "Bitbucket: an API rejection is reported with its message and keeps the pushed branch",
  async () => {
    await withDelivery(async ({ run, bitbucket, proxy }) => {
      bitbucket.rejectionMessage = "There is already an open pull request for this branch.";
      const result = await run.runTask({ apiToken: bitbucket.token });
      const output = `${result.stdout}\n${result.stderr}`;
      const message = `Bitbucket PR creation failed: ${bitbucket.rejectionMessage}`;

      expect(result.exitCode).toBe(0);
      expect(output).toContain(message);
      expect(result.stdout).not.toContain("Pull request created");
      await expectPushedImplementation(run);
      // A 400 is final: one attempt, no retry.
      expect(bitbucket.requests).toMatchObject([
        { method: "POST", path: PR_ROUTE, status: 400, bearerMatched: true },
      ]);
      expect(run.runRecords()).toMatchObject([
        {
          status: "failed",
          pr_url: null,
          outcome_reason: `pushed but PR creation failed: ${message}`,
        },
      ]);
      expect(proxy.requests()).toEqual([]);
      expectNoTokenLeak(bitbucket.token, run.root, output);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "Bitbucket: a worker task opens the pull request and records its URL",
  async () => {
    const worker = new WorkerFixture({ rootPrefix: "devintern-e2e-bitbucket-worker-" });
    let bitbucket: FakeBitbucket | undefined;
    let proxy: RecordingProxy | undefined;
    try {
      bitbucket = new FakeBitbucket();
      proxy = await startRecordingProxy();
      await worker.prepare();
      const tomlPath = join(worker.workspaceDir, "workspace.toml");
      const toml = readFileSync(tomlPath, "utf8");
      await Bun.write(
        tomlPath,
        toml.replace(`remote = "${worker.remote}"`, `remote = "${bitbucket.remoteUrl}"`),
      );
      installGitlabGitRewrite(worker, Bun.which("git") ?? "git", bitbucket.remoteUrl);
      Object.assign(worker.env, offlineEnvironment(bitbucket, proxy), {
        BITBUCKET_TOKEN: bitbucket.token,
      });

      const added = await worker.addTask({
        title: "Expand the greeting",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      worker.start();
      await worker.waitForReady();
      const { task, runs } = await worker.waitForSettled(added.id);
      const branch = `feature/${added.task_key}`;

      expect(task.status, worker.tail()).toBe("done");
      expect(runs).toMatchObject([
        { status: "succeeded", branch, pr_url: bitbucket.pullRequestUrl },
      ]);
      expect(await worker.branchFile(branch, "src/greeting.ts")).toContain("Hello, world!");
      expect(bitbucket.requests).toMatchObject([
        {
          method: "POST",
          path: PR_ROUTE,
          status: 201,
          bearerMatched: true,
          body: {
            source: { branch: { name: branch } },
            destination: { branch: { name: worker.baseBranch } },
            close_source_branch: false,
          },
        },
      ]);
      expect(proxy.requests()).toEqual([]);
      await worker.stop();
      expectNoTokenLeak(bitbucket.token, worker.root, worker.logs);
    } finally {
      await cleanUp([
        [worker.root, () => worker.dispose()],
        ["fake Bitbucket server", () => bitbucket?.stop()],
        ["recording proxy", () => proxy?.close()],
      ]);
    }
  },
  90_000,
);
