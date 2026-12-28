/**
 * A polling worker on a Bitbucket repository, fully offline: tickets whose pull
 * request cannot be created, and `max_open_prs`, which Bitbucket cannot
 * enforce.
 *
 * Tickets come from a loopback Linear, `origin` is a `bitbucket.org` URL
 * rewritten onto a local bare repository, and `FakeBitbucket` answers the API
 * through a fetch preload. All other HTTP(S) goes to a recording proxy that
 * refuses it.
 */

import { expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { installGitlabGitRewrite } from "../../helpers/gitlab-worker-follow-up";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  actionedMarker,
  agentPrs,
  countOccurrences,
  redactSecrets,
  releaseAll,
  tokenResidue,
  waitForPollTicks,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";
import { FakeBitbucket } from "../../providers/fake-bitbucket";
import { FakeLinearTracker } from "../../providers/fake-linear";

const PRELOAD = resolve(import.meta.dir, "../../helpers/bitbucket-api-redirect-preload.cjs");
const PR_ROUTE = "/2.0/repositories/e2e-ws/fixture/pullrequests";
const COMMENT = "Pull request could not be created";
const REJECTION = "E2E rejected: destination branch is restricted.";
const API_FAILURE = `Bitbucket PR creation failed: ${REJECTION}`;
const NO_TOKEN =
  "Bitbucket client not configured. Please set BITBUCKET_TOKEN environment variable.";
/** Poll ticks observed after a settled state, proving nothing else runs. */
const QUIET_TICKS = 3;
const CANNOT_SEE = "the worker cannot see Bitbucket pull requests close";
const TEST_TIMEOUT_MS = 300_000;

interface Scenario {
  bitbucket: FakeBitbucket;
  tracker: FakeLinearTracker;
  worker: WorkerFixture;
  /** Credentials checked for leaks; add any a test introduces. */
  secrets: string[];
  start: () => Promise<void>;
  /** Create a ticket the worker's query matches. */
  ticket: (title: string) => Promise<{ key: string; branch: string }>;
  /** Wait until the poller reported the outcome of `count` runs of the ticket. */
  settled: (key: string, count?: number) => Promise<unknown>;
  quietTicks: () => Promise<void>;
  /** Run the built CLI and return stdout, which is kept for the leak check. */
  cli: (...args: string[]) => Promise<string>;
  detail: () => string;
}

/**
 * Run `body` against a prepared, not yet started worker, then check that
 * nothing unexpected was requested and no credential leaked.
 */
async function withWorker(
  options: { bitbucketToken: boolean; defaultsToml?: string },
  body: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const linearToken = randomToken("E2ELINEAR");
  const bitbucket = new FakeBitbucket();
  const secrets = [linearToken, bitbucket.token];
  // Matches a ticket in every workflow state, so only the worker's own
  // bookkeeping can keep it from running again.
  const marker = `E2EBBWORKER${crypto.randomUUID().replace(/-/g, "")}`;
  const query = JSON.stringify({ description: { containsIgnoreCase: marker } });
  const tracker = new FakeLinearTracker({ clock: "wall", apiKey: linearToken });
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    const w = new WorkerFixture({
      tracker: "linear",
      rootPrefix: "devintern-e2e-worker-bitbucket-",
      // No --skip-comments: the failure comment is part of what is under test.
      workerTaskArgs: "--create-pr --skip-clarity-check",
      workspaceTomlExtra: [
        `task_query = ${JSON.stringify(query)}`,
        "poll_interval = 1",
        options.defaultsToml ?? "",
        "",
        `[trackers.linear.projects."${tracker.projectKey()}"]`,
        `todo_status = "${tracker.statuses.todo}"`,
        `in_progress_status = "${tracker.statuses.inProgress}"`,
        `pr_status = "${tracker.statuses.pr}"`,
      ].join("\n"),
      env: { ...tracker.environment(), ...proxyEnvironment(proxy.url) },
    });
    worker = w;
    await w.prepare();
    const tomlPath = join(w.workspaceDir, "workspace.toml");
    const toml = readFileSync(tomlPath, "utf8");
    writeFileSync(tomlPath, toml.replace(`"${w.remote}"`, `"${bitbucket.remoteUrl}"`));
    installGitlabGitRewrite(w, Bun.which("git") ?? "git", bitbucket.remoteUrl);
    Object.assign(w.env, {
      BUN_OPTIONS: `--preload ${PRELOAD}`,
      E2E_BITBUCKET_API_URL: bitbucket.url,
      ...(options.bitbucketToken ? { BITBUCKET_TOKEN: bitbucket.token } : {}),
    });

    const outputs: string[] = [];
    const detail = () =>
      redactSecrets(
        [
          `bitbucket: ${JSON.stringify(bitbucket.requests.map(({ method, path, status }) => ({ method, path, status })))}`,
          `runs: ${JSON.stringify(w.runRecords())}`,
          `linear unexpected: ${JSON.stringify(tracker.unexpectedOperations)}`,
          w.tail(),
        ].join("\n"),
        secrets,
      );
    await body({
      bitbucket,
      tracker,
      worker: w,
      secrets,
      detail,
      start: async () => {
        w.start();
        await w.waitForReady();
      },
      ticket: async (title) => {
        const { key } = await tracker.createTicket({
          title,
          body: `Change the greeting to Hello, world! and run bun test.\n\n${marker}\n`,
        });
        return { key, branch: `feature/${key.toLowerCase()}` };
      },
      settled: (key, count = 1) =>
        w.waitFor(
          `${count} finished run(s) of ${key}`,
          () => {
            const finished =
              countOccurrences(w.logs, `[poll:linear] ${key} completed`) +
              countOccurrences(w.logs, `[poll:linear] ${key} failed:`);
            return finished >= count || undefined;
          },
          120_000,
        ),
      quietTicks: () =>
        waitForPollTicks(
          w,
          () => tracker.searchRequests,
          (request) => JSON.stringify(request.filter) === query,
          QUIET_TICKS,
        ),
      cli: async (...args) => {
        const result = await w.runCli(args);
        outputs.push(result.stdout, result.stderr);
        return result.stdout;
      },
    });

    expect(bitbucket.unexpectedRequests, detail()).toEqual([]);
    expect(tracker.unexpectedOperations, detail()).toEqual([]);
    expect(tracker.unauthorizedRequests, detail()).toBe(0);
    expect(proxy.requests(), detail()).toEqual([]);
    expect(tokenResidue(w, secrets, outputs), "credential residue").toEqual([]);
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake Bitbucket server", () => bitbucket.stop()],
        ["fake Linear server", () => tracker.cleanup()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      secrets,
    );
  }
  if (failure) throw failure;
}

/** The ticket's runs as `worker runs --json` reports them, oldest first. */
async function reportedRuns(s: Scenario, key: string): Promise<unknown[]> {
  const report = JSON.parse(await s.cli("worker", "runs", "--json")) as {
    runs: Array<{ id: number; taskKey?: string }>;
  };
  return report.runs.filter((run) => run.taskKey === key).sort((a, b) => a.id - b.id);
}

async function failureComments(s: Scenario, key: string): Promise<string[]> {
  const comments = await s.tracker.listComments(key);
  return comments.map((comment) => comment.body).filter((body) => body.includes(COMMENT));
}

/**
 * The branch is on the remote, every run is reported failed with `reason`, and
 * nothing treats the ticket as delivered.
 */
async function expectUndelivered(
  s: Scenario,
  ticket: { key: string; branch: string },
  runs: number,
  reason: string,
): Promise<void> {
  const { worker: w, tracker } = s;
  expect(await w.branchFile(ticket.branch, "src/greeting.ts"), s.detail()).toContain(
    "Hello, world!",
  );
  const reported = await reportedRuns(s, ticket.key);
  expect(reported, s.detail()).toHaveLength(runs);
  for (const run of reported) {
    expect(run, s.detail()).toMatchObject({
      status: "failed",
      outcomeReason: `pushed but PR creation failed: ${reason}`,
    });
    expect((run as { prUrl?: string | null }).prUrl ?? null, s.detail()).toBeNull();
  }
  expect(agentPrs(w.dbPath), s.detail()).toEqual([]);
  expect(await tracker.getStatus(ticket.key), s.detail()).not.toBe(tracker.statuses.pr);
  expect(tracker.attachments(ticket.key), s.detail()).toEqual([]);
}

test.skipIf(!existsSync(cliPath))(
  "Bitbucket worker: without a token the ticket runs once, fails with the reason, and is not re-run",
  () =>
    withWorker({ bitbucketToken: false }, async (s) => {
      await s.start();
      const ticket = await s.ticket("Expand the greeting");
      await s.settled(ticket.key);
      await s.quietTicks();

      // A missing token needs a person, so there is no second attempt.
      expect(s.worker.agentInvocations(), s.detail()).toHaveLength(1);
      await expectUndelivered(s, ticket, 1, NO_TOKEN);
      expect(s.bitbucket.requests, s.detail()).toEqual([]);
      expect(await failureComments(s, ticket.key), s.detail()).toEqual([
        expect.stringContaining("the worker will not run this ticket again until it changes"),
      ]);
      expect(actionedMarker(s.worker, "linear", ticket.key), s.detail()).toMatchObject({
        transitioned: 0,
      });
      expect(s.worker.logs, s.detail()).toContain(`skipping ${ticket.key} (already actioned`);
    }),
  TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "Bitbucket worker: an API 400 on every attempt stops after three runs",
  () =>
    withWorker({ bitbucketToken: true }, async (s) => {
      s.bitbucket.rejectionMessage = REJECTION;
      await s.start();
      const ticket = await s.ticket("Expand the greeting");
      // Observed (unconfirmed intent): the docs say a validation error is not
      // retried, but the worker re-runs a Bitbucket 400 like a temporary one.
      await s.settled(ticket.key, 3);
      await s.quietTicks();

      expect(s.worker.agentInvocations(), s.detail()).toHaveLength(3);
      await expectUndelivered(s, ticket, 3, API_FAILURE);
      // Every attempt leaves its own pushed branch behind.
      const branches = [ticket.branch, `${ticket.branch}-attempt-2`, `${ticket.branch}-attempt-3`];
      expect(await s.worker.remoteBranches(), s.detail()).toEqual(expect.arrayContaining(branches));
      expect(s.bitbucket.requests, s.detail()).toMatchObject(
        branches.map((name) => ({ body: { source: { branch: { name } } } })),
      );
      expect(s.bitbucket.requests, s.detail()).toMatchObject(
        Array.from({ length: 3 }, () => ({ method: "POST", path: PR_ROUTE, status: 400 })),
      );
      const comments = await failureComments(s, ticket.key);
      expect(comments, s.detail()).toHaveLength(3);
      expect(comments[2], s.detail()).toContain("This was the last of 3 attempts");
      expect(s.worker.logs, s.detail()).toContain(
        `PR creation for ${ticket.key} failed 3 times in a row`,
      );
      expect(s.worker.logs, s.detail()).toContain(`skipping ${ticket.key} (already actioned`);
    }),
  TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "Bitbucket worker: when the API recovers, the next attempt opens exactly one pull request",
  () =>
    withWorker({ bitbucketToken: true }, async (s) => {
      const { bitbucket, tracker, worker: w } = s;
      bitbucket.rejectionMessage = REJECTION;
      bitbucket.rejectionsLeft = 1;
      await s.start();
      const ticket = await s.ticket("Expand the greeting");
      await s.settled(ticket.key, 2);
      await s.quietTicks();

      expect(w.agentInvocations(), s.detail()).toHaveLength(2);
      // The retry does not reuse the first attempt's branch.
      const retryBranch = `${ticket.branch}-attempt-2`;
      expect(await w.remoteBranches(), s.detail()).toContain(ticket.branch);
      expect(bitbucket.requests, s.detail()).toMatchObject([
        { status: 400 },
        { status: 201, body: { source: { branch: { name: retryBranch } } } },
      ]);
      expect(await reportedRuns(s, ticket.key), s.detail()).toMatchObject([
        { status: "failed", outcomeReason: `pushed but PR creation failed: ${API_FAILURE}` },
        { status: "succeeded", prUrl: bitbucket.pullRequestUrl },
      ]);
      expect(agentPrs(w.dbPath), s.detail()).toEqual([
        { provider: "bitbucket", web_url: bitbucket.pullRequestUrl, branch: retryBranch },
      ]);
      expect(await tracker.getStatus(ticket.key), s.detail()).toBe(tracker.statuses.pr);
    }),
  TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "Bitbucket worker: max_open_prs does not hold the next ticket, and doctor says why",
  () =>
    withWorker({ bitbucketToken: true, defaultsToml: "max_open_prs = 1" }, async (s) => {
      const { bitbucket, worker: w, secrets } = s;
      bitbucket.numberPullRequests = true;
      await s.start();
      const first = await s.ticket("Expand the greeting");
      await s.settled(first.key);
      // The first PR is registered as open: on a supported host this would hold.
      expect(agentPrs(w.dbPath), s.detail()).toMatchObject([{ branch: first.branch }]);

      const second = await s.ticket("Shorten the greeting");
      await s.settled(second.key);

      expect(bitbucket.requests, s.detail()).toMatchObject(
        [first, second].map(({ branch }) => ({
          status: 201,
          body: { source: { branch: { name: branch } } },
        })),
      );
      expect(agentPrs(w.dbPath), s.detail()).toMatchObject([
        { branch: first.branch },
        { branch: second.branch },
      ]);
      expect(w.logs, s.detail()).not.toContain("⏸️  [worker]");
      const status = JSON.parse(await s.cli("worker", "status", "--json")) as object;
      expect(status).toMatchObject({
        openPrLimits: [{ repo: w.repoName, limit: 1, holding: false, notEnforced: CANNOT_SEE }],
      });
      await w.stop();

      // A GitHub repository in the same workspace as the control.
      appendFileSync(
        join(w.workspaceDir, "workspace.toml"),
        [
          "",
          "[[repos]]",
          'name = "hosted"',
          'remote = "https://github.com/e2e-ws/hosted.git"',
          `default_branch = "${w.baseBranch}"`,
          "",
        ].join("\n"),
      );
      // The repository and the reason are in the text report only.
      const doctor = () => s.cli("worker", "doctor", "--offline");
      const listed = `${w.repoName}: ${CANNOT_SEE}`;
      const control = "hosted: no GitHub credentials to see pull requests close";
      // Without a GitHub credential the control is listed too, so it is checked.
      const unwired = await doctor();
      expect(unwired, s.detail()).toContain(listed);
      expect(unwired, s.detail()).toContain(control);
      w.env.GITHUB_TOKEN = randomToken("E2EGITHUB");
      secrets.push(w.env.GITHUB_TOKEN);
      const wired = await doctor();
      expect(wired, s.detail()).toContain("max_open_prs is not enforced for every repository");
      expect(wired, s.detail()).toContain(listed);
      expect(wired, s.detail()).not.toContain("hosted: ");
    }),
  TEST_TIMEOUT_MS,
);
