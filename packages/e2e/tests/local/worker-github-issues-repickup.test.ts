/**
 * What happens to a polled GitHub issue after its PR: re-pickup after a human
 * edit, and a `pr_status` label the repository does not define.
 *
 * The worker's own comments and label changes move GitHub's `updated_at`, so
 * the actioned gate compares the issue's fields instead. A refusing recording
 * proxy sits in front of every non-loopback request.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { wireGitHubWorker } from "../../helpers/github-worker-wiring";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  countOccurrences,
  redactSecrets,
  releaseAll,
  tokenResidue,
  waitForPollTicks,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const STATUS = { todo: "Todo", inProgress: "In Progress", review: "In Review" } as const;
/** A status label the repository does not define. */
const MISSING = "Awaiting Review";
const TRIGGER = "e2e-ready";
const KEEP = "e2e-keep";
const BODY = "Change the greeting to Hello, world! and run bun test.";
const SKIPPED = "(already actioned; no change since the PR)";

interface Scenario {
  github: FakeGitHubIssues;
  worker: WorkerFixture;
  number: number;
  key: string;
  waitForTicks: () => Promise<void>;
  detail: () => string;
}

/** Start a worker on one published issue and wait for its first run to finish. */
async function withDeliveredIssue(
  prStatus: string,
  body: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const github = new FakeGitHubIssues([...Object.values(STATUS), TRIGGER, KEEP]);
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    const w = new WorkerFixture({
      tracker: "github",
      rootPrefix: "devintern-e2e-worker-github-repickup-",
      workerTaskArgs: "--create-pr --skip-clarity-check",
      workspaceTomlExtra: [
        `task_query = "is:open label:${TRIGGER}"`,
        "poll_interval = 1",
        "",
        `[trackers.github.projects."${github.slug}"]`,
        `todo_status = "${STATUS.todo}"`,
        `in_progress_status = "${STATUS.inProgress}"`,
        `pr_status = "${prStatus}"`,
      ].join("\n"),
      env: {
        GITHUB_REPO: github.slug,
        GITHUB_STATUS_LABELS: [...Object.values(STATUS), MISSING].join(","),
        ...proxyEnvironment(proxy.url),
      },
    });
    worker = w;
    const number = github.createIssue("Expand the greeting", BODY, [TRIGGER, KEEP, STATUS.todo]);
    const key = String(number);
    github.publish(number);
    await w.prepare();
    wireGitHubWorker(w, github);

    const detail = () =>
      redactSecrets(
        [
          `requests: ${JSON.stringify(github.requests.slice(-30))}`,
          `pulls: ${JSON.stringify(github.pulls.map((pull) => pull.head.ref))}`,
          `labels: ${JSON.stringify(github.issueLabels(number))}`,
          `runs: ${JSON.stringify(w.runRecords())}`,
          w.tail(),
        ].join("\n"),
        [github.token],
      );
    w.start();
    await w.waitForReady();
    await w.waitForOutput(
      new RegExp(`\\[poll:github\\] ${key} completed`),
      90_000,
      "the polled issue to complete",
    );
    await body({
      github,
      worker: w,
      number,
      key,
      waitForTicks: () =>
        waitForPollTicks(
          w,
          () => github.searches(`label:${TRIGGER}`),
          (request) => !request.query.includes("updated:>="),
          3,
        ),
      detail,
    });

    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(
      github.requests.filter((request) => request.status === 401),
      detail(),
    ).toEqual([]);
    expect(proxy.requests(), detail()).toEqual([]);
    const posted = github.issueComments(number).map((comment) => comment.body);
    expect(tokenResidue(w, [github.token], posted), "credential residue").toEqual([]);
    expect(w.running, detail()).toBe(true);
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake GitHub server", () => github.stop()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      [github.token],
    );
  }
  if (failure) throw failure;
}

/** Over later polls the issue is skipped as actioned: no run, PR or write. */
async function assertStaysSkipped(s: Scenario, runs: number): Promise<void> {
  const writes = s.github.writes().length;
  const pulls = s.github.pulls.length;
  await s.waitForTicks();
  expect(s.worker.logs, s.detail()).toContain(`skipping ${s.key} ${SKIPPED}`);
  expect(countOccurrences(s.worker.logs, `picking up ${s.key}`), s.detail()).toBe(runs);
  expect(s.worker.runRecords(s.key), s.detail()).toHaveLength(runs);
  expect(s.worker.agentInvocations(), s.detail()).toHaveLength(runs);
  expect(s.github.pulls, s.detail()).toHaveLength(pulls);
  expect(s.github.writes(), s.detail()).toHaveLength(writes);
}

test.skipIf(!existsSync(cliPath))(
  "a delivered GitHub issue runs exactly once more after a human edit, not after the worker's own writes",
  async () => {
    await withDeliveredIssue(STATUS.review, async (s) => {
      const { github, worker: w, number, key } = s;
      expect(github.issueLabels(number).sort(), s.detail()).toEqual(
        [KEEP, TRIGGER, STATUS.review].sort(),
      );
      expect(github.issueComments(number), s.detail()).toHaveLength(1);
      // The worker's comments and label swaps moved `updated_at`.
      await assertStaysSkipped(s, 1);
      // A newer `updated_at` with unchanged fields is not an edit either.
      github.touch(number);
      await assertStaysSkipped(s, 1);
      const firstPull = structuredClone(github.pulls[0]!);

      github.editBody(number, `${BODY} Also keep the export name.`, new Date().toISOString());
      await w.waitFor(
        "the edited issue to run again",
        () => (countOccurrences(w.logs, `${key} completed`) >= 2 ? true : undefined),
        90_000,
      );
      await assertStaysSkipped(s, 2);
      expect(
        w.runRecords(key).map((run) => run.status),
        s.detail(),
      ).toEqual(["succeeded", "succeeded"]);
      // The docs do not say which branch or PR the second run uses, so only
      // rule out two PRs from one branch.
      const heads = github.pulls.map((pull) => pull.head.ref);
      expect(new Set(heads).size, s.detail()).toBe(heads.length);
      expect(github.pulls[0], s.detail()).toEqual(firstPull);
      expect(github.issueLabels(number).sort(), s.detail()).toEqual(
        [KEEP, TRIGGER, STATUS.review].sort(),
      );
      console.log(
        `[observed] PR heads after re-pickup: ${heads.join(", ")}; remote branches: ${(await w.remoteBranches()).join(", ")}`,
      );
    });
  },
  180_000,
);

test.skipIf(!existsSync(cliPath))(
  "an undefined pr_status label still leaves the PR open and the GitHub issue is not picked up again",
  async () => {
    await withDeliveredIssue(MISSING, async (s) => {
      const { github, worker: w, number, key } = s;
      expect(w.logs, s.detail()).toContain(
        `Failed to transition ${key} to '${MISSING}': Label "${MISSING}" not found`,
      );
      expect(github.pulls, s.detail()).toHaveLength(1);
      expect(
        w.runRecords(key).map((run) => [run.status, run.pr_url]),
        s.detail(),
      ).toEqual([["succeeded", `https://github.com/${github.slug}/pull/1`]]);
      // Only the in-progress swap happened.
      expect(github.issueLabels(number).sort(), s.detail()).toEqual(
        [KEEP, TRIGGER, STATUS.inProgress].sort(),
      );
      expect(w.actionedTask("github", key), s.detail()).toMatchObject({
        transitioned: 0,
        transition_status: null,
      });
      await assertStaysSkipped(s, 1);
    });
  },
  180_000,
);
