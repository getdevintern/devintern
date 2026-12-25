/**
 * Ad-hoc task dependencies: `worker add --after` and `Depends on:` lines.
 *
 * The local bare remote has no code-host platform, so the default dependency
 * mode resolves to `merged`, and the workspace omits `--create-pr`: a
 * dependency that succeeds without a PR is satisfied (`via: "no-pr"`). State is
 * read through `worker queue --json` and `worker runs … --json` only.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdAgents } from "../../helpers/agent-gate";
import type { AgentGate } from "../../helpers/agent-gate";
import type { CleanupFailure } from "../../helpers/cleanup";
import { throwCleanupFailures } from "../../helpers/cleanup";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerFixtureOptions } from "../../helpers/worker";
import {
  cliQueue,
  cliRun,
  cliRuns,
  pollCli,
  singleJson,
  waitForRunningRun,
  waitForSettledRun,
} from "../../helpers/worker-cli-state";
import type { CliQueuedItem } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

/** No `--create-pr`: a local bare remote cannot host a PR, so none is attempted. */
const NO_PR_TASK_ARGS = "--skip-clarity-check --skip-comments";

interface AddJson {
  id: number;
  taskKey: string;
  repo: string;
  status: string;
  dependsOn?: string[];
  dependencyMode?: string;
  dependencyState?: string;
  dependencyReason?: string;
}

function fixture(options: WorkerFixtureOptions = {}): WorkerFixture {
  return new WorkerFixture({ workerTaskArgs: NO_PR_TASK_ARGS, ...options });
}

async function add(worker: WorkerFixture, args: string[]): Promise<AddJson> {
  const result = await worker.runAdd([...args, "--json"]);
  expect(result.exitCode, result.stderr).toBe(0);
  return singleJson<AddJson>(result);
}

async function queuedItem(
  worker: WorkerFixture,
  taskKey: string,
): Promise<CliQueuedItem | undefined> {
  return (await cliQueue(worker)).items.find((item) => item.taskKey === taskKey);
}

/** Run cleanup steps in order, attempting every one even after a failure. */
async function cleanup(steps: Array<[string, () => Promise<void> | void]>): Promise<void> {
  const failures: CleanupFailure[] = [];
  for (const [resource, step] of steps) {
    try {
      await step();
    } catch (error) {
      failures.push({ resource, error });
    }
  }
  throwCleanupFailures("worker dependency test cleanup failed", failures);
}

cliTest(
  "worker add --after and Depends on: hold dependents until the dependency succeeds",
  async () => {
    // Free slots: only the dependency can hold B and C back.
    const worker = fixture({ maxConcurrency: 4, maxConcurrencyPerRepo: 4 });
    let gate: AgentGate | undefined;
    try {
      await worker.prepare();
      // A stays running until B and C have been seen waiting on it.
      gate = holdAgents(worker);
      const a = await add(worker, [
        "--title",
        "Chain root",
        "--body",
        "Change the greeting to Hello, world!",
      ]);
      expect(a.dependsOn).toBeUndefined();

      const b = await add(worker, [
        "--title",
        "Chain after flag",
        "--body",
        "Make the greeting friendlier.",
        "--after",
        a.taskKey,
      ]);
      expect(b.dependsOn).toEqual([a.taskKey]);
      expect(b.dependencyMode).toBe("merged");

      const c = await add(worker, [
        "--title",
        "Chain after body line",
        "--body",
        `Make the greeting friendlier.\n\n**Depends on**: ${a.taskKey}`,
      ]);
      expect(c.dependsOn).toEqual([a.taskKey]);
      expect(c.dependencyMode).toBe("merged");
      const sentinel = await add(worker, ["--title", "Independent sentinel"]);

      worker.start();
      await worker.waitForReady();

      await waitForRunningRun(worker, a.taskKey);
      const waiting = await pollCli(worker, `${b.taskKey} waiting on a running A`, async () => {
        const item = await queuedItem(worker, b.taskKey);
        return item?.dependencyState === "waiting" && item.dependencyReason?.includes("running")
          ? item
          : undefined;
      });
      expect(waiting.dependsOn).toEqual([a.taskKey]);
      expect(waiting.dependencyMode).toBe("merged");
      expect(waiting.dependencyReason).toContain(a.taskKey);
      const cWaiting = await queuedItem(worker, c.taskKey);
      expect(cWaiting?.dependencyState).toBe("waiting");
      expect(cWaiting?.dependencyReason).toContain(a.taskKey);
      // The queue is first come, first served: a started sentinel proves the
      // drain passed over B and C while A was still in progress.
      await waitForRunningRun(worker, sentinel.taskKey);
      expect(await cliRuns(worker, b.taskKey)).toHaveLength(0);
      expect(await cliRuns(worker, c.taskKey)).toHaveLength(0);
      gate.release();

      const [aRun] = await waitForSettledRun(worker, a.taskKey);
      expect(aRun!.status).toBe("succeeded");
      const aDetail = await cliRun(worker, aRun!.id);
      expect(aDetail.finishedAt).toBeDefined();

      const [bRun] = await waitForSettledRun(worker, b.taskKey);
      const [cRun] = await waitForSettledRun(worker, c.taskKey);
      expect(bRun!.status).toBe("succeeded");
      expect(cRun!.status).toBe("succeeded");
      expect(bRun!.startedAt).toBeGreaterThanOrEqual(aDetail.finishedAt!);
      expect(cRun!.startedAt).toBeGreaterThanOrEqual(aDetail.finishedAt!);
      const [sentinelRun] = await waitForSettledRun(worker, sentinel.taskKey);
      expect(sentinelRun!.status).toBe("succeeded");
      expect((await cliQueue(worker)).items).toHaveLength(0);
    } finally {
      await cleanup([
        ["agent gate", () => gate?.release()],
        ["worker fixture", () => worker.dispose()],
      ]);
    }
  },
  240_000,
);

cliTest(
  "worker add --after across two repos holds the dependent until the other repo's task succeeds",
  async () => {
    // Free slots: only the dependency can hold the dependent back.
    const worker = fixture({
      repos: ["fixture", "other"],
      maxConcurrency: 4,
      maxConcurrencyPerRepo: 4,
    });
    let gate: AgentGate | undefined;
    try {
      await worker.prepare();
      gate = holdAgents(worker);
      const root = await add(worker, [
        "--repo",
        "other",
        "--title",
        "Library root",
        "--body",
        "Change the greeting to Hello, world!",
      ]);
      const dependent = await add(worker, [
        "--repo",
        "fixture",
        "--title",
        "Website after library",
        "--body",
        "Make the greeting friendlier.",
        "--after",
        root.taskKey,
      ]);
      expect(dependent.repo).toBe("fixture");
      expect(dependent.dependsOn).toEqual([root.taskKey]);
      const sentinel = await add(worker, ["--repo", "fixture", "--title", "Independent sentinel"]);

      worker.start();
      await worker.waitForReady();
      const waiting = await pollCli(
        worker,
        `${dependent.taskKey} waiting on ${root.taskKey}`,
        async () => {
          const item = await queuedItem(worker, dependent.taskKey);
          return item?.dependencyState === "waiting" && item.dependencyReason?.includes("running")
            ? item
            : undefined;
        },
      );
      expect(waiting.dependencyReason).toBe(`other:${root.taskKey} running`);
      // As above: the drain passed over the dependent to start the sentinel.
      await waitForRunningRun(worker, sentinel.taskKey);
      expect(await cliRuns(worker, dependent.taskKey)).toHaveLength(0);
      gate.release();

      const [rootRun] = await waitForSettledRun(worker, root.taskKey);
      expect(rootRun!.status).toBe("succeeded");
      const rootDetail = await cliRun(worker, rootRun!.id);
      // Succeeded without a PR (nothing to merge): satisfied.
      const [dependentRun] = await waitForSettledRun(worker, dependent.taskKey);
      expect(dependentRun!.status).toBe("succeeded");
      expect(dependentRun!.startedAt).toBeGreaterThanOrEqual(rootDetail.finishedAt!);
    } finally {
      await cleanup([
        ["agent gate", () => gate?.release()],
        ["worker fixture", () => worker.dispose()],
      ]);
    }
  },
  240_000,
);

cliTest(
  "worker add dependency validation rejects unknown keys, accepts cross-repo keys, and ignores stray Depends on:",
  async () => {
    const worker = fixture({ repos: ["fixture", "other"] });
    try {
      await worker.prepare();
      const local = await add(worker, ["--repo", "fixture", "--title", "Local root"]);
      const foreign = await add(worker, ["--repo", "other", "--title", "Other repo root"]);
      const before = (await cliQueue(worker)).items.map((item) => item.taskKey).sort();
      expect(before).toEqual([local.taskKey, foreign.taskKey].sort());

      const unknown = await worker.runAdd([
        "--repo",
        "fixture",
        "--title",
        "After an unknown key",
        "--after",
        "local-does-not-exist",
        "--json",
      ]);
      expect(unknown.exitCode).not.toBe(0);
      expect(unknown.stderr).toContain("unknown dependency local-does-not-exist");
      expect(JSON.parse(unknown.stdout)).toMatchObject({
        error: expect.stringContaining("unknown dependency local-does-not-exist"),
        errorCode: "unknown_dependency",
        nextSteps: [
          expect.objectContaining({ command: expect.stringContaining("worker queue --json") }),
        ],
      });

      const after = (await cliQueue(worker)).items.map((item) => item.taskKey).sort();
      expect(after).toEqual(before);

      // A dependency in another registered repo is accepted and always waits
      // for its merge, even when the task itself is stacked.
      const crossRepo = await add(worker, [
        "--repo",
        "fixture",
        "--title",
        "After another repo's task",
        "--after",
        foreign.taskKey,
        "--after",
        local.taskKey,
        "--stack",
      ]);
      expect(crossRepo.dependsOn).toEqual([foreign.taskKey, local.taskKey]);
      expect(crossRepo.dependencyMode).toBe("stacked");
      const crossItem = await queuedItem(worker, crossRepo.taskKey);
      expect(crossItem?.dependencyState).toBe("waiting");
      expect(crossItem?.dependencyReason).toBe(
        `other:${foreign.taskKey} not started; ${local.taskKey} not started`,
      );
      expect(
        crossItem?.dependencyLinks?.map(({ key, repo, mode }) => ({ key, repo, mode })),
      ).toEqual([
        { key: foreign.taskKey, repo: "other", mode: "merged" },
        { key: local.taskKey, repo: "fixture", mode: "stacked" },
      ]);
      const shown = await worker.runCli(["worker", "task", "show", crossRepo.taskKey, "--json"]);
      expect(shown.exitCode, shown.stderr).toBe(0);
      const details = singleJson<{
        dependencyMode?: string;
        dependsOn: Array<{ key: string; state: string; crossRepo?: string; mode: string }>;
      }>(shown);
      expect(details.dependencyMode).toBe("stacked");
      expect(details.dependsOn).toEqual([
        expect.objectContaining({
          key: foreign.taskKey,
          state: "pending",
          crossRepo: "other",
          mode: "merged",
        }),
        expect.objectContaining({ key: local.taskKey, state: "pending", mode: "stacked" }),
      ]);
      expect(details.dependsOn[1]!.crossRepo).toBeUndefined();
      const human = await worker.runCli(["worker", "task", "show", crossRepo.taskKey]);
      expect(human.exitCode, human.stderr).toBe(0);
      expect(human.stdout).toContain(`other:${foreign.taskKey} (pending, waits for merge)`);

      // A cycle through the other repo is still refused.
      const cycle = await worker.runCli([
        "worker",
        "task",
        "update",
        foreign.taskKey,
        "--after",
        crossRepo.taskKey,
        "--json",
      ]);
      expect(cycle.exitCode).toBe(1);
      expect(cycle.stdout + cycle.stderr).toContain("dependency cycle");

      const stray = await worker.runAdd([
        "--repo",
        "fixture",
        "--title",
        "Mentions a tracker ticket",
        "--body",
        "Context only.\n\nDepends on: PROJ-12",
        "--json",
      ]);
      expect(stray.exitCode, stray.stderr).toBe(0);
      expect(stray.stderr).toContain("Ignoring 'Depends on:' PROJ-12");
      const strayJson = singleJson<AddJson>(stray);
      expect(strayJson.status).toBe("pending");
      expect(strayJson.dependsOn).toBeUndefined();
      const strayItem = await queuedItem(worker, strayJson.taskKey);
      expect(strayItem).toBeDefined();
      expect(strayItem!.dependsOn).toBeUndefined();
      expect(strayItem!.dependencyState).toBeUndefined();
    } finally {
      await cleanup([["worker fixture", () => worker.dispose()]]);
    }
  },
  120_000,
);

cliTest(
  "worker add and task update refuse a cross-repo dependency on a Bitbucket repo",
  async () => {
    const worker = fixture({ repos: ["fixture", "other"] });
    try {
      await worker.prepare();
      // The worker cannot see a Bitbucket PR merge, so a task in another repo
      // could never be released; point "other" at Bitbucket.
      const configPath = join(worker.workspaceDir, "workspace.toml");
      writeFileSync(
        configPath,
        readFileSync(configPath, "utf8").replace(
          `remote = "${worker.remoteFor("other")}"`,
          'remote = "git@bitbucket.org:acme/other.git"',
        ),
      );
      const foreign = await add(worker, ["--repo", "other", "--title", "Bitbucket root"]);
      const refused = await worker.runAdd([
        "--repo",
        "fixture",
        "--title",
        "After a Bitbucket task",
        "--after",
        foreign.taskKey,
        "--json",
      ]);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr).toContain(`cannot depend on ${foreign.taskKey} (repo other)`);
      expect(refused.stderr).toContain("cannot see Bitbucket PRs merge");
      expect(JSON.parse(refused.stdout)).toMatchObject({ errorCode: "dependency_rejected" });

      // Same-repo dependencies on the Bitbucket repo still work.
      const sameRepo = await add(worker, [
        "--repo",
        "other",
        "--title",
        "Bitbucket follow-up",
        "--after",
        foreign.taskKey,
      ]);
      expect(sameRepo.dependsOn).toEqual([foreign.taskKey]);

      const local = await add(worker, ["--repo", "fixture", "--title", "Local task"]);
      const update = await worker.runCli([
        "worker",
        "task",
        "update",
        local.taskKey,
        "--after",
        foreign.taskKey,
        "--json",
      ]);
      expect(update.exitCode).toBe(1);
      expect(update.stdout + update.stderr).toContain(`cannot depend on ${foreign.taskKey}`);
      expect((await queuedItem(worker, local.taskKey))?.dependsOn).toBeUndefined();
    } finally {
      await cleanup([["worker fixture", () => worker.dispose()]]);
    }
  },
  120_000,
);

cliTest(
  "worker add --after: a failed dependency blocks its dependent until --resume succeeds",
  async () => {
    const worker = fixture();
    const marker = "E2EFAILCHAINROOT";
    try {
      await worker.prepare();
      worker.env.E2E_FAIL_PROMPT_MARKER = marker;
      const a = await add(worker, [
        "--title",
        "Failing root",
        "--body",
        `Change the greeting to Hello, world! ${marker}`,
      ]);
      const b = await add(worker, [
        "--title",
        "After the failing root",
        "--body",
        "Make the greeting friendlier.",
        "--after",
        a.taskKey,
      ]);
      expect(b.dependsOn).toEqual([a.taskKey]);

      worker.start();
      await worker.waitForReady();
      const [aFailed] = await waitForSettledRun(worker, a.taskKey);
      expect(aFailed!.status).toBe("failed");

      const blocked = await pollCli(worker, `${b.taskKey} blocked by failed A`, async () => {
        const item = await queuedItem(worker, b.taskKey);
        return item?.dependencyState === "blocked" ? item : undefined;
      });
      expect(blocked.dependencyReason).toContain(a.taskKey);

      // A later task runs to completion, so the drain had ticks to start B.
      const sentinel = await add(worker, [
        "--title",
        "Sentinel after the block",
        "--body",
        "Make the greeting friendlier.",
      ]);
      const [sentinelRun] = await waitForSettledRun(worker, sentinel.taskKey);
      expect(sentinelRun!.status).toBe("succeeded");
      expect(await cliRuns(worker, b.taskKey)).toHaveLength(0);
      expect((await queuedItem(worker, b.taskKey))?.dependencyState).toBe("blocked");

      // The marker lives in the fake agent's environment, so drop it and
      // restart the worker before re-queueing A.
      await worker.stop();
      delete worker.env.E2E_FAIL_PROMPT_MARKER;
      const resumed = await add(worker, ["--resume", a.taskKey]);
      expect(resumed).toMatchObject({ taskKey: a.taskKey, status: "pending" });

      worker.start();
      await worker.waitForReady();
      const aRuns = await waitForSettledRun(worker, a.taskKey, 2);
      expect(aRuns).toHaveLength(2);
      expect(aRuns[1]!.status).toBe("succeeded");
      const [bRun] = await waitForSettledRun(worker, b.taskKey);
      expect(bRun!.status).toBe("succeeded");
      expect(bRun!.startedAt).toBeGreaterThanOrEqual(aRuns[1]!.finishedAt!);
    } finally {
      await cleanup([["worker fixture", () => worker.dispose()]]);
    }
  },
  300_000,
);
