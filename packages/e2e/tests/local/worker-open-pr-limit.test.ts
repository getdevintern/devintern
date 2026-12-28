/**
 * `max_open_prs` holds new tracker tickets while DevIntern's pull requests wait
 * for review, fully offline.
 *
 * A real `devintern worker` polls GitHub issues with a limit of one. The first
 * issue opens a PR; the second is ready but must not start: no run, no agent,
 * no write to GitHub. The log, `worker queue`, `worker status`, and
 * `GET /api/queue` say why. Merging the first PR starts the second issue,
 * which nobody touched. A task a person adds runs at the limit.
 *
 * Further cases: scheduled automations with `open_pr = true` wait and catch up
 * once, two issues that are ready in the same poll share one free place, and a
 * repository's own `max_open_prs` replaces the default on a live reload.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdAgents } from "../../helpers/agent-gate";
import {
  dashboardBaseUrl,
  dashboardWriteHeaders,
  waitForDashboardHealth,
} from "../../helpers/dashboard";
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
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerFixtureOptions, WorkerRunRecord } from "../../helpers/worker";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const STATUS = { todo: "Todo", inProgress: "In Progress", review: "In Review" } as const;
const TRIGGER = "e2e-ready";
const BODY = "Change the greeting to Hello, world! and run bun test.";

const USAGE = "1 of 1 DevIntern pull requests are open (max_open_prs)";
const WAITING = `Waiting for review: ${USAGE}`;

interface QueueEntry {
  kind: string;
  taskKey?: string;
  repo?: string;
  waitingOn?: string;
  blockReason?: string;
}

interface LimitEntry {
  repo: string;
  limit: number;
  open: number;
  holding: boolean;
}

interface LimitedWorker {
  github: FakeGitHubIssues;
  w: WorkerFixture;
  baseUrl: string;
  /** Redacted state for failure messages. */
  detail: () => string;
  /** Start the worker and wait for its schedulers and dashboard. */
  start: () => Promise<void>;
  /** Run the built CLI, expect success, and return stdout. */
  cli: (...args: string[]) => Promise<string>;
  /** Create an issue the worker's query matches. */
  readyIssue: (title: string) => number;
  /** Wait until the worker polled the tracker three more times. */
  morePolls: () => Promise<void>;
  /** `worker queue --json` items. */
  queue: () => Promise<QueueEntry[]>;
  /** `openPrLimits` of `worker status --json`. */
  limits: () => Promise<LimitEntry[] | undefined>;
}

/**
 * Run `body` against a prepared, not yet started worker with
 * `[defaults] max_open_prs = 1` on a loopback GitHub, then check that nothing
 * unexpected was requested and no token leaked, and release everything.
 */
async function withLimitedWorker(
  options: WorkerFixtureOptions,
  body: (context: LimitedWorker) => Promise<void>,
): Promise<void> {
  const github = new FakeGitHubIssues([...Object.values(STATUS), TRIGGER]);
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let failure: unknown;
  try {
    const port = await freePort();
    proxy = await startRecordingProxy();
    const w = new WorkerFixture({
      tracker: "github",
      rootPrefix: "devintern-e2e-open-pr-limit-",
      workerTaskArgs: "--create-pr --skip-clarity-check",
      dashboard: { port, tailscaleAutodetect: false },
      workspaceTomlExtra: [
        `task_query = "is:open label:${TRIGGER}"`,
        "poll_interval = 1",
        "max_open_prs = 1",
        "",
        `[trackers.github.projects."${github.slug}"]`,
        `todo_status = "${STATUS.todo}"`,
        `in_progress_status = "${STATUS.inProgress}"`,
        `pr_status = "${STATUS.review}"`,
      ].join("\n"),
      env: {
        GITHUB_REPO: github.slug,
        GITHUB_STATUS_LABELS: Object.values(STATUS).join(","),
        ...proxyEnvironment(proxy.url),
      },
      ...options,
    });
    worker = w;
    await w.prepare();
    wireGitHubWorker(w, github);

    const baseUrl = dashboardBaseUrl("127.0.0.1", port);
    const detail = () =>
      redactSecrets(
        [
          `requests: ${JSON.stringify(github.requests.slice(-30))}`,
          `pulls: ${JSON.stringify(github.pulls)}`,
          `runs: ${JSON.stringify(w.runRecords())}`,
          `schedules: ${JSON.stringify(w.automationSchedules())}`,
          w.tail(),
        ].join("\n"),
        [github.token],
      );
    const cli = async (...args: string[]): Promise<string> => {
      const result = await w.runCli(args);
      expect(result.exitCode, `${result.stderr}\n${detail()}`).toBe(0);
      return result.stdout;
    };
    await body({
      github,
      w,
      baseUrl,
      detail,
      cli,
      start: async () => {
        w.start();
        await w.waitForReady();
        await waitForDashboardHealth(baseUrl, {
          assertAlive: () => {
            if (!w.running) throw new Error(`worker exited\n${detail()}`);
          },
          describe: detail,
        });
      },
      readyIssue: (title) => {
        const issue = github.createIssue(title, BODY, [TRIGGER, STATUS.todo]);
        github.publish(issue);
        return issue;
      },
      morePolls: () =>
        waitForPollTicks(
          w,
          () => github.searches(`label:${TRIGGER}`),
          (request) => !request.query.includes("updated:>="),
          3,
        ),
      queue: async () =>
        (JSON.parse(await cli("worker", "queue", "--json")) as { items: QueueEntry[] }).items,
      limits: async () =>
        (JSON.parse(await cli("worker", "status", "--json")) as { openPrLimits?: LimitEntry[] })
          .openPrLimits,
    });

    // Two minutes after it starts, a worker's advisor reads the CI history once
    // a day. It cannot be turned off, and a slow machine may get that far.
    const unexpected = github.unexpectedRequests.filter(
      ({ path, query }) => !(path.endsWith("/actions/runs") && query.includes("created=>=")),
    );
    expect(unexpected, detail()).toEqual([]);
    expect(proxy.requests(), detail()).toEqual([]);
    expect(tokenResidue(w, [github.token], []), "credential residue").toEqual([]);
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

/** Reviewers merge every pull request that is open. */
function mergeOpenPulls(github: FakeGitHubIssues): void {
  for (const pull of github.pulls) {
    if (pull.state !== "open") continue;
    Object.assign(pull, {
      state: "closed",
      merged: true,
      merged_at: new Date().toISOString(),
    });
  }
}

/** Wait until the worker logged that a polled issue completed. */
function issueCompleted(w: WorkerFixture, key: string | number): Promise<void> {
  return w.waitForOutput(
    new RegExp(`\\[poll:github\\] ${key} completed`),
    90_000,
    `issue ${key} to complete`,
  );
}

test.skipIf(!existsSync(cliPath))(
  "max_open_prs holds a ready ticket without touching it and starts it once the open PR is merged",
  () =>
    withLimitedWorker({}, async (context) => {
      const { github, w, baseUrl, detail, cli } = context;
      const first = context.readyIssue("Expand the greeting");
      await context.start();
      await issueCompleted(w, first);
      expect(github.pulls, detail()).toHaveLength(1);
      expect(w.logs, detail()).not.toContain("⏸️  [worker]");

      // A second ready ticket finds the only slot taken.
      const second = context.readyIssue("Shorten the greeting");
      const key = String(second);
      const ticketState = () => [github.issueLabels(second), github.issueComments(second)];
      const before = ticketState();
      const writes = github.writes().length;
      await w.waitForOutput(
        new RegExp(`⏸️ {2}\\[worker\\] .+: ${USAGE.replace(/[()]/g, "\\$&")}`),
        30_000,
        "the open pull request limit line",
      );
      await context.morePolls();

      expect(w.runRecords(key), detail()).toHaveLength(0);
      expect(w.agentInvocations(), detail()).toHaveLength(1);
      expect(github.writes(), detail()).toHaveLength(writes);
      expect(ticketState(), detail()).toEqual(before);
      expect(countOccurrences(w.logs, "⏸️  [worker]"), detail()).toBe(1);

      const api = (await (await fetch(`${baseUrl}/api/queue`)).json()) as { items: QueueEntry[] };
      const repo = w.repoName;
      const held = { kind: "tracker", taskKey: key, repo, waitingOn: "open-pr-limit" };
      expect(api.items, detail()).toMatchObject([{ ...held, blockReason: WAITING }]);
      expect(await context.queue(), detail()).toMatchObject([{ ...held, blockReason: WAITING }]);
      expect(await cli("worker", "queue"), detail()).toContain(`${key}   ${repo}   ${WAITING}`);

      expect(await context.limits(), detail()).toEqual([
        { repo, limit: 1, open: 1, holding: true },
      ]);
      expect(await cli("worker", "status"), detail()).toContain(
        `Open pull requests: ${repo} 1/1 (holding new work)`,
      );

      // A person's task is not held.
      const added = await w.addTask({ title: "Asked for by hand", body: BODY });
      const settled = await w.waitForSettled(added.id);
      expect(settled.task.status, detail()).toBe("done");
      expect(w.runRecords(key), detail()).toHaveLength(0);

      // Reviewers merge everything that is open; nobody touches the ticket.
      mergeOpenPulls(github);
      await w.waitForOutput(
        /▶️ {2}\[worker\] .+: below max_open_prs again; picking up new tickets/,
        90_000,
        "the limit to be released",
      );
      await issueCompleted(w, key);
      expect(
        w.runRecords(key).map((run) => run.status),
        detail(),
      ).toEqual(["succeeded"]);
    }),
  300_000,
);

test.skipIf(!existsSync(cliPath))(
  "max_open_prs holds an open_pr automation and runs it once after a merge",
  () => {
    // Held first: the scheduler checks entries in this order, so every control
    // run proves that the same tick passed the held one over.
    const held = "opens-pr";
    const control = "no-pr";
    // Three occurrences are missed (25, 15 and 5 minutes ago). Ten minutes is
    // far longer than the rest of this test, so a second scheduled run after
    // the merge could only be a replayed one, never the next regular one.
    const intervalMs = 10 * 60_000;
    const missedMs = 25 * 60_000;
    const automations = [
      { id: held, interval: "10m", prompt: BODY, openPr: true },
      { id: control, interval: "10m", prompt: "E2E_NO_CHANGE: look around.", allowNoChanges: true },
    ];
    return withLimitedWorker(
      { automations, maxConcurrency: 2, maxConcurrencyPerRepo: 2 },
      async ({ github, w, baseUrl, detail, start }) => {
        const settledRuns = (id: string, matches: (run: WorkerRunRecord) => boolean) =>
          w.automationRuns(id).filter((run) => run.status !== "in_progress" && matches(run));
        const waitForRuns = (
          id: string,
          matches: (run: WorkerRunRecord) => boolean,
          count: number,
        ) =>
          w.waitFor(
            `${count} matching run(s) of ${id}`,
            () => {
              const runs = settledRuns(id, matches);
              return runs.length >= count ? runs : undefined;
            },
            150_000,
          );
        // Bring a control occurrence due and wait for its run. Every reload
        // re-arms the scheduler's timer from the stored cursors.
        const controlOccurrence = async (): Promise<void> => {
          const count = settledRuns(control, () => true).length + 1;
          w.setScheduleNextDue(control, Date.now(), { whileRunning: true });
          w.appendAutomation({ id: `nudge-${count}`, enabled: false, prompt: "Never runs." });
          const runs = await waitForRuns(control, () => true, count);
          expect(runs[count - 1]?.status, detail()).toBe("succeeded");
        };
        const scheduled = (run: WorkerRunRecord) => run.origin === "scheduled";
        const cursor = () => w.automationSchedules().find((row) => row.automation_id === held)!;
        const heldAgents = () =>
          w.agentInvocations().filter((invocation) => invocation.automation === held);
        const releases = () => countOccurrences(w.logs, "below max_open_prs again");

        await start();
        const added = await w.addTask({ title: "Take the only place", body: BODY });
        expect((await w.waitForSettled(added.id)).task.status, detail()).toBe("done");
        expect(github.pulls, detail()).toHaveLength(1);
        await w.stop();
        // A hold leaves the cursor on the first missed occurrence, so this is
        // the row a worker held for 25 minutes would have.
        const missedDue = Date.now() - missedMs;
        w.setScheduleNextDue(held, missedDue);
        await start();

        await controlOccurrence();
        await controlOccurrence();
        expect(w.logs, detail()).toContain(`⏸️  [worker] ${w.repoName}: ${USAGE}`);
        expect(w.automationRuns(held), detail()).toEqual([]);
        expect(heldAgents(), detail()).toEqual([]);
        expect(github.pulls, detail()).toHaveLength(1);
        expect(cursor(), detail()).toMatchObject({ next_due_at: missedDue, lease_owner: null });

        // "Run now" starts it at the limit and leaves the held occurrence due.
        const runNow = await fetch(`${baseUrl}/api/automations/${held}/run`, {
          method: "POST",
          headers: dashboardWriteHeaders(baseUrl),
        });
        expect(runNow.status, detail()).toBe(202);
        const [manual] = await waitForRuns(held, () => true, 1);
        expect(manual, detail()).toMatchObject({ origin: "manual", status: "succeeded" });
        expect(github.pulls, detail()).toHaveLength(2);
        expect(cursor().next_due_at, detail()).toBe(missedDue);
        expect(releases(), detail()).toBe(0);

        const mergedAt = Date.now();
        mergeOpenPulls(github);
        const [caughtUp] = await waitForRuns(held, scheduled, 1);
        expect(caughtUp, detail()).toMatchObject({ status: "succeeded" });
        expect(caughtUp!.pr_url, detail()).toBe(github.pulls[2]?.html_url as string);
        // One run stands for every missed occurrence; the regular schedule
        // continues one interval after it was claimed.
        expect(cursor().last_scheduled_at, detail()).toBe(missedDue);
        expect(cursor().next_due_at, detail()).toBeGreaterThanOrEqual(mergedAt + intervalMs);
        expect(cursor().next_due_at, detail()).toBeLessThanOrEqual(
          caughtUp!.started_at + intervalMs,
        );

        // Its own PR fills the limit again. Merge that too, so that only the
        // schedule, not the limit, can keep a second run from starting.
        await w.waitFor("the limit to hold again", () =>
          countOccurrences(w.logs, "⏸️  [worker]") >= 2 ? true : undefined,
        );
        mergeOpenPulls(github);
        await w.waitFor(
          "the limit to be released again",
          () => (releases() >= 2 ? true : undefined),
          90_000,
        );
        await controlOccurrence();
        expect(w.automationRuns(held).filter(scheduled), detail()).toHaveLength(1);
        expect(heldAgents(), detail()).toHaveLength(2);
        expect(github.pulls, detail()).toHaveLength(3);
      },
    );
  },
  300_000,
);

test.skipIf(!existsSync(cliPath))(
  "max_open_prs starts only one of two tickets that are ready in the same poll",
  () =>
    withLimitedWorker(
      { maxConcurrency: 2, maxConcurrencyPerRepo: 2 },
      async ({ github, w, detail, start, readyIssue, morePolls, queue }) => {
        const issues = [readyIssue("Expand the greeting"), readyIssue("Shorten the greeting")];
        const before = new Map(
          issues.map((issue) => [issue, [github.issueLabels(issue), github.issueComments(issue)]]),
        );
        // No PR exists while the first agent is held, so only the reservation
        // of the started run can hold the other ticket.
        const gate = holdAgents(w);
        await start();
        await w.waitFor("the first agent", () => w.agentInvocations()[0], 60_000);
        await morePolls();

        const [running, ...others] = w.runRecords();
        expect(others, detail()).toEqual([]);
        expect(running, detail()).toMatchObject({ status: "in_progress" });
        const heldIssue = issues.find((issue) => String(issue) !== running!.task_key)!;
        const key = String(heldIssue);
        const untouched = () => {
          expect(w.runRecords(key), detail()).toEqual([]);
          expect([github.issueLabels(heldIssue), github.issueComments(heldIssue)]).toEqual(
            before.get(heldIssue)!,
          );
          const path = `/issues/${key}`;
          const writes = github.writes().filter((request) => request.path.includes(path));
          expect(writes, detail()).toEqual([]);
        };
        untouched();
        expect(w.agentInvocations(), detail()).toHaveLength(1);
        expect(github.pulls, detail()).toEqual([]);
        const held = { taskKey: key, repo: w.repoName, waitingOn: "open-pr-limit" };
        const entry = async () => (await queue()).find((item) => item.taskKey === key);
        expect(await entry(), detail()).toMatchObject({
          ...held,
          blockReason:
            "Waiting for review: 0 of 1 DevIntern pull requests are open and 1 started run " +
            "may open another (max_open_prs)",
        });

        // The repository has a second free slot: a person's task gets it while
        // the first run is still going. It changes nothing, so it opens no PR.
        const added = await w.addTask({ title: "Use the slot", body: "E2E_NO_CHANGE" });
        await w.waitFor(
          "a second agent beside the first",
          () => (w.agentInvocations().length === 2 ? true : undefined),
          60_000,
        );
        expect(w.runRecords(running!.task_key!)[0]?.status, detail()).toBe("in_progress");
        untouched();

        gate.release();
        await issueCompleted(w, running!.task_key!);
        await w.waitForSettled(added.id);
        await morePolls();
        untouched();
        expect(github.pulls, detail()).toHaveLength(1);
        expect(await entry(), detail()).toMatchObject({ ...held, blockReason: WAITING });

        mergeOpenPulls(github);
        await issueCompleted(w, key);
        expect(w.runRecords(key), detail()).toMatchObject([{ status: "succeeded" }]);
        expect(github.pulls, detail()).toHaveLength(2);
      },
    ),
  300_000,
);

test.skipIf(!existsSync(cliPath))(
  "a repository's max_open_prs = 0 replaces the default on reload and starts the held ticket",
  () =>
    withLimitedWorker({}, async ({ github, w, detail, start, readyIssue, ...context }) => {
      const first = readyIssue("Expand the greeting");
      await start();
      await issueCompleted(w, first);
      const second = readyIssue("Shorten the greeting");
      const key = String(second);
      await w.waitForOutput(/⏸️ {2}\[worker\]/, 30_000, "the limit to hold the second issue");
      await context.morePolls();
      expect(w.runRecords(key), detail()).toEqual([]);
      expect(await context.queue(), detail()).toMatchObject([{ taskKey: key }]);
      const repo = w.repoName;
      expect(await context.limits(), detail()).toEqual([
        { repo, limit: 1, open: 1, holding: true },
      ]);

      const pid = w.daemonPid();
      const tomlPath = join(w.workspaceDir, "workspace.toml");
      const toml = readFileSync(tomlPath, "utf8");
      const repoLine = `[[repos]]\nname = "${repo}"\n`;
      expect(toml).toContain(repoLine);
      writeFileSync(tomlPath, toml.replace(repoLine, `${repoLine}max_open_prs = 0\n`));

      await issueCompleted(w, key);
      expect(w.runRecords(key), detail()).toMatchObject([{ status: "succeeded" }]);
      // Same process, and nobody merged anything: both PRs are open, over the
      // default of one that is still in the file.
      expect(w.daemonPid(), detail()).toBe(pid);
      expect(
        github.pulls.map((pull) => pull.state),
        detail(),
      ).toEqual(["open", "open"]);
      // `0` means no limit, so status has no entry for the repository any more.
      expect(await context.limits(), detail()).toBeUndefined();
      expect(await context.queue(), detail()).toEqual([]);
    }),
  300_000,
);
