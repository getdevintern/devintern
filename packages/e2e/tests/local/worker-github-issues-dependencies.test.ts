/**
 * Worker polling of GitHub Issues: the native "blocked by" dependency gate,
 * blocker read failures, and the post-PR status move, fully offline.
 *
 * The fleet executor gates each polled issue through
 * `GitHubTaskTrackerClient.getBlockers` →
 * `GET /repos/:owner/:repo/issues/:n/dependencies/blocked_by`. A blocker is
 * done when its `state` is `closed`; a same-repository one is keyed by its
 * number and another one `owner/repo#n`. Held issues are read through
 * `devintern worker queue --json`; every release is followed by a `touch` so
 * the issue is re-checked at once instead of after the gate's backoff.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { throwCleanupFailures } from "../../helpers/cleanup";
import type { CleanupFailure } from "../../helpers/cleanup";
import { wireGitHubWorker } from "../../helpers/github-worker-wiring";
import { checkedCommand } from "../../helpers/process";
import { IMPLEMENTATION_COMMENT_MARKER } from "../../helpers/tracker-lifecycle";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";
import type { FakeGitHubExternalBlocker } from "../../providers/fake-github-issues";

const STATUS = { todo: "Todo", inProgress: "In Progress", review: "In Review" } as const;
const TRIGGER = "e2e-ready";
/** A non-status label that must survive every transition. */
const KEEP = "e2e-keep";
const FORBIDDEN_WARNING = "GitHub token cannot read issue dependencies";
/** Gate evaluations observed while held back: enough to span several ticks. */
const HELD_CHECKS = 3;

interface QueueItem {
  kind?: string;
  taskKey?: string;
  tracker?: string;
  dependsOn?: string[];
  dependencyState?: string;
  dependencyReason?: string;
}

interface Scenario {
  github: FakeGitHubIssues;
  worker: WorkerFixture;
  /** Create an issue without publishing it to search. */
  issue: (title: string, labels?: string[]) => number;
  /** Wire the workspace onto the fake and start the daemon. */
  start: () => Promise<void>;
  detail: () => string;
}

function redact(text: string, token: string): string {
  return text.replaceAll(token, "[redacted]").replaceAll(encodeURIComponent(token), "[redacted]");
}

async function withScenario(
  options: { createPr?: boolean; prStatus?: string },
  body: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const github = new FakeGitHubIssues([...Object.values(STATUS), TRIGGER, KEEP]);
  let worker: WorkerFixture | undefined;
  let failure: unknown;
  try {
    worker = new WorkerFixture({
      tracker: "github",
      rootPrefix: "devintern-e2e-worker-github-dep-",
      workerTaskArgs: `${options.createPr ? "--create-pr " : ""}--skip-clarity-check`,
      workspaceTomlExtra: [
        `task_query = "is:open label:${TRIGGER}"`,
        "poll_interval = 1",
        "",
        `[trackers.github.projects."${github.slug}"]`,
        `todo_status = "${STATUS.todo}"`,
        `in_progress_status = "${STATUS.inProgress}"`,
        ...(options.prStatus ? [`pr_status = "${options.prStatus}"`] : []),
      ].join("\n"),
      env: {
        GITHUB_REPO: github.slug,
        GITHUB_STATUS_LABELS: Object.values(STATUS).join(","),
      },
    });
    const w = worker;
    await w.prepare();
    await body({
      github,
      worker: w,
      issue: (title, labels = [TRIGGER, KEEP, STATUS.todo]) =>
        github.createIssue(title, "Change the greeting to Hello, world! and run bun test.", labels),
      start: async () => {
        wireGitHubWorker(w, github);
        w.start();
        await w.waitForReady();
      },
      detail: () =>
        redact(
          [
            `requests: ${JSON.stringify(github.requests.slice(-30))}`,
            `unexpected: ${JSON.stringify(github.unexpectedRequests)}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            w.tail(),
          ].join("\n"),
          github.token,
        ),
    });
    expect(github.unexpectedRequests).toEqual([]);
    expect(github.requests.filter((request) => request.status === 401)).toEqual([]);
    expect(w.logs.includes(github.token), "token in worker output").toBe(false);
    expect(w.logs.includes(encodeURIComponent(github.token))).toBe(false);
    expect(w.running, "worker still running").toBe(true);
  } catch (error) {
    failure = error;
  } finally {
    const failures: CleanupFailure[] = [];
    try {
      await worker?.dispose();
    } catch (error) {
      failures.push({ resource: `worker fixture ${worker?.root}`, error });
    }
    try {
      github.stop();
    } catch (error) {
      failures.push({ resource: "fake GitHub server", error });
    }
    try {
      throwCleanupFailures("GitHub Issues worker cleanup failed", failures);
    } catch (error) {
      console.warn(redact(String(error), github.token));
      failure ??= error;
    }
  }
  // Fixture and command errors embed raw worker or CLI output.
  if (failure) {
    const text =
      failure instanceof Error ? `${failure.message}\n${failure.stack}` : String(failure);
    throw new Error(redact(text, github.token));
  }
}

/** The tracker entries of `devintern worker queue --json`. */
async function trackerQueue({ worker, github }: Scenario): Promise<QueueItem[]> {
  const stdout = await checkedCommand(
    [process.execPath, cliPath, "worker", "queue", "--json", "--workspace", worker.workspaceDir],
    worker.root,
    worker.env,
  );
  expect(stdout.includes(github.token), "token in queue output").toBe(false);
  const { items } = JSON.parse(stdout) as { items: QueueItem[] };
  return items.filter((item) => item.kind === "tracker");
}

/** Wait until the queue lists issue `number` with exactly this waiting reason. */
async function waitForHeld(s: Scenario, number: number, reason: string): Promise<QueueItem> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const item = (await trackerQueue(s)).find((entry) => entry.taskKey === String(number));
    const held = item?.dependencyState === "waiting";
    if (held && item.dependencyReason?.startsWith(reason)) return item;
    if (Date.now() >= deadline) {
      throw new Error(`#${number} not held: ${JSON.stringify(item)}\n${s.detail()}`);
    }
    await Bun.sleep(250);
  }
}

async function waitForBlockerReads(s: Scenario, number: number, count: number): Promise<void> {
  await s.worker.waitFor(
    `${count} blocker reads of #${number}`,
    () => (s.github.blockerReads(number).length >= count ? true : undefined),
    30_000,
  );
}

/** Wait for `count` more task-query searches. */
async function waitForPolls({ worker, github }: Scenario, count: number): Promise<void> {
  const from = github.searches(`label:${TRIGGER}`).length;
  await worker.waitFor(
    `${count} more GitHub searches`,
    () => (github.searches(`label:${TRIGGER}`).length >= from + count ? true : undefined),
    20_000,
  );
}

/** No run, no write (so no label or comment), no branch. */
async function assertUntouched(s: Scenario, number: number): Promise<void> {
  const own = new RegExp(`/issues/${number}(/|$)`);
  expect(s.worker.runRecords(String(number)), s.detail()).toEqual([]);
  expect(
    s.github.writes().filter((request) => own.test(request.path)),
    s.detail(),
  ).toEqual([]);
  expect(s.github.labelHistory(number), s.detail()).toEqual([]);
  expect(await s.worker.remoteBranches(), s.detail()).not.toContain(`feature/${number}`);
}

async function waitForRun(s: Scenario, number: number): Promise<void> {
  const run = await s.worker.waitFor(
    `the run for #${number} to settle`,
    () => s.worker.runRecords(String(number)).find((record) => record.status !== "in_progress"),
    90_000,
  );
  expect(run.status, s.detail()).toBe("succeeded");
  expect(s.github.issueLabels(number), s.detail()).toContain(STATUS.inProgress);
}

/** After later polls every listed issue has run once, with one agent call each. */
async function assertEachRanOnce(s: Scenario, numbers: number[]): Promise<void> {
  await waitForPolls(s, 3);
  for (const number of numbers) {
    expect(s.worker.runRecords(String(number)), s.detail()).toHaveLength(1);
  }
  expect(
    s.worker.agentInvocations().map((invocation) => invocation.mode),
    s.detail(),
  ).toEqual(numbers.map(() => "implement"));
}

test.skipIf(!existsSync(cliPath))(
  "an open blocked_by issue holds a polled GitHub issue until every blocker closes",
  async () => {
    await withScenario({}, async (s) => {
      const { github } = s;
      // A lacks the trigger label, so the task query never picks it up.
      const blocker = s.issue("Ship the greeting API", [STATUS.inProgress]);
      const dependent = s.issue("Expand the greeting");
      const control = s.issue("Unblocked control");
      const external: FakeGitHubExternalBlocker = {
        repository: "e2e-org/upstream",
        number: 7,
        state: "open",
      };
      const externalKey = "e2e-org/upstream#7";
      github.setBlockers(dependent, [blocker, external]);
      github.setBlockers(control, []);
      for (const number of [blocker, dependent, control]) github.publish(number);
      await s.start();

      const held = await waitForHeld(s, dependent, `${blocker} not done (open)`);
      expect(held.tracker, s.detail()).toBe("github");
      expect([...(held.dependsOn ?? [])].sort(), s.detail()).toEqual(
        [String(blocker), externalKey].sort(),
      );
      expect(held.dependencyReason, s.detail()).toBe(
        `${blocker} not done (open); ${externalKey} not done (open)`,
      );
      await waitForRun(s, control);
      await waitForBlockerReads(s, dependent, HELD_CHECKS);
      await assertUntouched(s, dependent);
      await assertUntouched(s, blocker);

      // Closing A alone leaves the cross-repository blocker.
      github.closeIssue(blocker);
      github.touch(dependent);
      await waitForHeld(s, dependent, `${externalKey} not done (open)`);
      await assertUntouched(s, dependent);

      external.state = "closed";
      github.touch(dependent);
      await waitForRun(s, dependent);
      await assertEachRanOnce(s, [control, dependent]);
      expect(s.worker.runRecords(String(blocker)), s.detail()).toEqual([]);
      expect(
        (await trackerQueue(s)).map((item) => item.taskKey),
        s.detail(),
      ).not.toContain(String(dependent));
    });
  },
  240_000,
);

test.skipIf(!existsSync(cliPath))(
  "a GitHub blocker read holds the issue on 500, and lets it run on a permission 403 or a 404",
  async () => {
    await withScenario({}, async (s) => {
      const { github, worker: w } = s;
      const broken = s.issue("Blockers answer 500");
      const unavailable = s.issue("Blockers answer 404");
      github.failBlockers(broken, 500);
      github.publish(broken);
      github.publish(unavailable);
      await s.start();

      // 404: the API is unavailable, so the issue runs without a warning.
      await waitForRun(s, unavailable);
      expect(github.blockerReads(unavailable)[0]?.status, s.detail()).toBe(404);
      expect(w.logs, s.detail()).not.toContain(FORBIDDEN_WARNING);

      // 500: fail closed.
      const held = await waitForHeld(
        s,
        broken,
        `could not read ${broken}'s blockers from github: GitHub API error (500)`,
      );
      expect(held.dependsOn ?? [], s.detail()).toEqual([]);
      await waitForBlockerReads(s, broken, HELD_CHECKS);
      await assertUntouched(s, broken);

      // Permission 403: both issues run, with one warning between them.
      const forbidden = [s.issue("First 403"), s.issue("Second 403")];
      for (const number of forbidden) {
        github.failBlockers(number, 403);
        github.publish(number);
      }
      for (const number of forbidden) {
        await waitForRun(s, number);
        expect(github.blockerReads(number)[0]?.status, s.detail()).toBe(403);
      }
      expect(w.logs.split(FORBIDDEN_WARNING).length - 1, s.detail()).toBe(1);
      await assertUntouched(s, broken);

      // Reads succeed again: the held issue is released.
      github.setBlockers(broken, []);
      github.clearBlockerFailure(broken);
      github.touch(broken);
      await waitForRun(s, broken);
      await assertEachRanOnce(s, [unavailable, ...forbidden, broken]);
    });
  },
  240_000,
);

test.skipIf(!existsSync(cliPath))(
  "a polled GitHub issue moves to the configured pr_status after the PR opens and is not picked up again",
  async () => {
    await withScenario({ createPr: true, prStatus: STATUS.review }, async (s) => {
      const { github, worker: w } = s;
      const number = s.issue("Expand the greeting");
      const key = String(number);
      github.publish(number);
      await s.start();
      await w.waitForOutput(
        new RegExp(`\\[poll:github\\] ${key} completed`),
        90_000,
        "the polled issue to complete",
      );
      await waitForPolls(s, 3);

      const history = github.labelHistory(number);
      // The status labels held after each write, without repeats.
      const statuses = history
        .map((labels) =>
          Object.values(STATUS)
            .filter((status) => labels.includes(status))
            .join("+"),
        )
        .filter((value, index, all) => value !== all[index - 1]);
      expect(statuses, s.detail()).toEqual([
        `${STATUS.todo}+${STATUS.inProgress}`,
        STATUS.inProgress,
        `${STATUS.inProgress}+${STATUS.review}`,
        STATUS.review,
      ]);
      for (const labels of history) {
        expect(labels, s.detail()).toContain(KEEP);
        expect(labels, s.detail()).toContain(TRIGGER);
      }
      expect(github.issueLabels(number).sort(), s.detail()).toEqual(
        [KEEP, TRIGGER, STATUS.review].sort(),
      );
      expect(
        github.writes().filter((request) => request.path.endsWith("/pulls")),
        s.detail(),
      ).toHaveLength(1);
      // Only the implementation summary: the PR body references the issue.
      const comments = github.issueComments(number).map((comment) => comment.body);
      expect(comments, s.detail()).toHaveLength(1);
      expect(comments[0], s.detail()).toContain(IMPLEMENTATION_COMMENT_MARKER);
      expect(github.pulls[0]!.body, s.detail()).toContain(`Closes #${number}: `);
      expect(w.actionedTask("github", key), s.detail()).toMatchObject({
        transitioned: 1,
        transition_status: STATUS.review,
      });
      // The issue still matches the query, yet later polls do not pick it up.
      expect(w.logs.split(`picking up ${key}`).length - 1, s.detail()).toBe(1);
      expect(
        w.runRecords(key).map((run) => run.status),
        s.detail(),
      ).toEqual(["succeeded"]);
      expect(w.agentInvocations(), s.detail()).toHaveLength(1);
    });
  },
  180_000,
);
