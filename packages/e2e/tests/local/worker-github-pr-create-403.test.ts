/**
 * A worker task whose GITHUB_TOKEN may push but not open pull requests: GitHub
 * answers `POST /repos/:o/:r/pulls` with a credential-denying 403 (see
 * `packages/code/src/lib/code-host/github/pr-client.ts`). Offline: a local bare
 * remote mapped from `https://github.com/e2e-org/fixture.git` and the loopback
 * fake `providers/fake-github-worker-pulls.ts`.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";

const cliTest = test.skipIf(!existsSync(cliPath));

let fixture: GitHubOfflineWorker | undefined;
afterEachCleanup(async () => {
  await fixture?.dispose();
  fixture = undefined;
});

cliTest(
  "a 403 on PR creation fails the run once with the Pull requests: write grant hint",
  async () => {
    fixture = new GitHubOfflineWorker();
    await fixture.setup();
    const { worker, github } = fixture;
    github.createResponse = {
      status: 403,
      message: "Resource not accessible by personal access token",
    };
    const task = await worker.addTask({
      title: "Expand the greeting",
      body: "Change the greeting to Hello, world! and run bun test.",
    });
    worker.start();
    await worker.waitForReady();
    const { runs } = await worker.waitForSettled(task.id);
    const detail = () => `${JSON.stringify(runs)}\n${fixture!.detail()}`;
    const branch = `feature/${task.task_key}`;

    // The branch was pushed, no PR exists, and the run is recorded failed.
    expect(fixture.remoteSha(branch), detail()).toBeDefined();
    expect(github.created, detail()).toBeUndefined();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status, detail()).toBe("failed");
    // The failure surfaces the grant hint.
    const shown = await worker.runCli(["worker", "runs", "show", String(runs[0]?.id), "--json"]);
    const surfaced = `${runs[0]?.outcome_reason ?? ""}\n${shown.stdout}`;
    expect(surfaced, detail()).toContain("Pull requests: Read and write");
    expect(surfaced, detail()).toContain("Resource not accessible by personal access token");
    expect(surfaced).not.toContain(github.token);

    // Not retried in a loop: the worker stays idle, one create attempt in total.
    await Bun.sleep(4_000);
    expect(github.pullCreateAttempts, detail()).toHaveLength(1);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  120_000,
);
