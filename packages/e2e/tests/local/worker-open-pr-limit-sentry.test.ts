/**
 * `max_open_prs` holds a Sentry fix while a DevIntern pull request is open,
 * fully offline.
 *
 * An ad-hoc task opens the only allowed PR. A Sentry issue that is eligible
 * from then on must start nothing and stay unclaimed, across a worker restart
 * too, and its fix runs once after the PR is merged.
 *
 * At the limit the monitor does not read Sentry at all, so the polls counted
 * here are the worker's reads of the open PR, which run on the same interval.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readQueueRows } from "../../helpers/dashboard";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  countOccurrences,
  redactSecrets,
  releaseAll,
  tokenResidue,
  waitForPollTicks,
} from "../../helpers/tracker-forge-pr";
import { cliPath } from "../../helpers/worker";
import { FakeGitHubStackedPulls } from "../../providers/fake-github-stacked-pulls";
import { FakeSentryServer } from "../../providers/fake-sentry";

const ISSUE_ID = "4501";
const FIX_KEY = "sentry-e2e-4501";
const MIN_OCCURRENCES = 5;
/** The first hold may still be for the running task: `0 of 1 ... and 1 started run`. */
const HOLD =
  /⏸️ {2}\[worker\] fixture: [01] of 1 DevIntern pull requests are open.*\(max_open_prs\)/;

test.skipIf(!existsSync(cliPath))(
  "max_open_prs holds a Sentry fix across a restart and runs it once after the open PR is merged",
  async () => {
    const token = `sentry-e2e+/${crypto.randomUUID()}`;
    const sentry = new FakeSentryServer({
      issue: { id: ISSUE_ID, shortId: "E2E-4501", count: "1" },
      expectedToken: token,
    });
    const offline = new GitHubOfflineWorker({
      createFake: (bare, base) => new FakeGitHubStackedPulls(bare, base),
      workspaceTomlTables: [
        "max_open_prs = 1",
        "",
        "[[error_monitors]]",
        'id = "sentry"',
        'provider = "sentry"',
        'repo = "fixture"',
        'organization = "e2e-org"',
        'project = "e2e-project"',
        `base_url = "${sentry.url}"`,
        "poll_interval = 1",
        `min_occurrences = ${MIN_OCCURRENCES}`,
        "comment_on_action = true",
      ].join("\n"),
    });
    const { worker } = offline;
    let proxy: RecordingProxy | undefined;
    let failure: unknown;
    const secrets = [token];
    try {
      proxy = await startRecordingProxy();
      await offline.setup();
      const github = offline.github as FakeGitHubStackedPulls;
      secrets.push(github.token);
      Object.assign(worker.env, proxyEnvironment(proxy.url), { SENTRY_AUTH_TOKEN: token });

      const claims = () =>
        readQueueRows<{ external_id: string }>(
          worker.dbPath,
          "processed_events",
          "SELECT external_id FROM processed_events WHERE source = 'errors:sentry:sentry'",
        ).map((row) => row.external_id);
      const fixes = () => worker.runRecords().filter((run) => run.origin === "error_monitor");
      const detail = () =>
        redactSecrets(
          [
            offline.detail(),
            `runs: ${JSON.stringify(worker.runRecords())}`,
            `claims: ${JSON.stringify(claims())}`,
            `Sentry reads: ${sentry.issueReadCount}, comments: ${JSON.stringify(sentry.commentAttempts)}`,
          ].join("\n"),
          secrets,
        );

      // Below its threshold the issue cannot run before the task has the place.
      const task = await worker.addTask({
        title: "Take the only place",
        body: "Add a file. E2ESTACKFILEFIRST",
      });
      worker.start();
      await worker.waitForReady(60_000);
      expect((await worker.waitForSettled(task.id, 90_000)).task.status, detail()).toBe("done");
      const first = github.prForHead(`feature/${task.task_key}`);
      expect(first, detail()).toMatchObject({ state: "open" });

      sentry.setIssueCount(ISSUE_ID, 10 * MIN_OCCURRENCES);
      const expectHeld = async () => {
        // Only the monitor asks for room here, so this line is its own hold.
        await worker.waitFor(
          "the limit to hold the Sentry fix",
          () => (HOLD.test(worker.logs) ? true : undefined),
          60_000,
        );
        await waitForPollTicks(
          worker,
          () => github.requests,
          ({ method, path }) => method === "GET" && path.endsWith(`/pulls/${first!.number}`),
          4,
          60_000,
        );
        expect(fixes(), detail()).toEqual([]);
        expect(claims(), detail()).toEqual([]);
        expect(worker.agentInvocations(), detail()).toHaveLength(1);
        expect([...github.prs.keys()], detail()).toEqual([first!.number]);
        expect(sentry.commentAttempts, detail()).toEqual([]);
        const status = await worker.runCli(["worker", "status", "--json"]);
        expect(status.exitCode, detail()).toBe(0);
        expect(JSON.parse(status.stdout), detail()).toMatchObject({
          openPrLimits: [{ repo: worker.repoName, limit: 1, open: 1, holding: true }],
        });
      };
      await expectHeld();
      const earlierLogs = worker.logs;
      await worker.stop();
      worker.start();
      await worker.waitForReady(60_000);
      await expectHeld();

      github.mergePr(first!.number);
      const [fix] = await worker.waitFor(
        "the Sentry fix to settle",
        () => {
          const runs = fixes();
          return runs[0] && runs[0].status !== "in_progress" ? runs : undefined;
        },
        120_000,
      );
      expect(fix, detail()).toMatchObject({ task_key: FIX_KEY, status: "succeeded" });
      expect(countOccurrences(worker.logs, "below max_open_prs again"), detail()).toBe(1);
      const opened = github.prForHead(`feature/${FIX_KEY}`);
      expect(opened, detail()).toMatchObject({ state: "open" });
      const url = `https://github.com/${github.slug}/pull/${opened!.number}`;
      expect(fix!.pr_url, detail()).toBe(url);
      await worker.waitFor("the Sentry comment", () => sentry.commentBodies[0], 30_000);

      // Its own PR fills the limit again. Merge it, so that only the claim can
      // keep the still unresolved issue from running a second time.
      github.mergePr(opened!.number);
      const reads = sentry.issueReadCount;
      await worker.waitFor(
        "three more Sentry polls with room",
        () => (sentry.issueReadCount >= reads + 3 ? true : undefined),
        90_000,
      );
      expect(fixes(), detail()).toHaveLength(1);
      expect(claims(), detail()).toEqual([`issue:${ISSUE_ID}`]);
      expect(worker.agentInvocations(), detail()).toHaveLength(2);
      expect(github.prs.size, detail()).toBe(2);
      expect(sentry.commentBodies, detail()).toEqual([expect.stringContaining(url)]);

      expect(sentry.unexpectedRequests, detail()).toEqual([]);
      expect(sentry.rejectedAuthCount, detail()).toBe(0);
      expect(github.unexpectedRequests, detail()).toEqual([]);
      expect(proxy.requests(), detail()).toEqual([]);
      const posted = [
        earlierLogs,
        ...sentry.commentBodies,
        ...github.requests.map(({ body }) => JSON.stringify(body ?? "")),
      ];
      expect(tokenResidue(worker, secrets, posted), "credential residue").toEqual([]);
    } catch (error) {
      failure = error;
    }
    failure = await releaseAll(
      [
        ["GitHub offline worker", () => offline.dispose()],
        ["fake Sentry server", () => sentry.stop()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      secrets,
    );
    if (failure) throw failure;
  },
  300_000,
);
