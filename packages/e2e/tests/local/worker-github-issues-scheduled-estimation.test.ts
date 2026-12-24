/**
 * Worker `[[estimations]]` schedule against the offline GitHub Issues fake.
 *
 * A due sweep runs `devintern --estimate --query <query> --no-git`. GitHub has
 * no estimation field, so each issue gets one marked comment, rewritten with
 * `PATCH` on a re-estimate. The sweep must skip a matching issue younger than
 * 24 hours, an unlabelled and a closed one, write nothing while nothing
 * changes, and update only an edited issue's comment.
 *
 * A refusing recording proxy sits in front of every non-loopback request.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { wireGitHubWorker } from "../../helpers/github-worker-wiring";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { redactSecrets, releaseAll, tokenResidue } from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { cliRunList } from "../../helpers/worker-cli-state";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const ESTIMATION_ID = "github-groom";
const SCHEDULE_KEY = `estimation:${ESTIMATION_ID}`;
const INTERVAL = "15m";
const LABEL = "e2e-needs-estimate";
const KEEP = "e2e-keep";
const COMPLETED = new RegExp(`\\[estimation:${ESTIMATION_ID}\\] completed`);

test.skipIf(!existsSync(cliPath))(
  "scheduled GitHub Issues estimation comments once on each eligible issue and updates only an edited one",
  async () => {
    const github = new FakeGitHubIssues([LABEL, KEEP]);
    let proxy: RecordingProxy | undefined;
    let worker: WorkerFixture | undefined;
    let failure: unknown;
    try {
      proxy = await startRecordingProxy();
      const w = new WorkerFixture({
        tracker: "github",
        rootPrefix: "devintern-e2e-worker-github-est-",
        env: { GITHUB_REPO: github.slug, ...proxyEnvironment(proxy.url) },
        estimations: [{ id: ESTIMATION_ID, interval: INTERVAL, query: `is:open label:${LABEL}` }],
      });
      worker = w;

      const createdAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
      const issue = (title: string, labels: string[], options = {}) => {
        const number = github.createIssue(title, `${title}.`, labels, { createdAt, ...options });
        github.publish(number);
        return number;
      };
      const first = issue("Expand the greeting", [LABEL, KEEP]);
      const second = issue("Document the greeting", [LABEL]);
      const unlabelled = issue("Unlabelled decoy", [KEEP]);
      const closed = issue("Closed decoy", [LABEL], { state: "closed" });
      // Matches the query but was just created.
      const young = issue("Too new", [LABEL], { createdAt: new Date().toISOString() });
      const eligible = [String(first), String(second)];

      await w.prepare();
      wireGitHubWorker(w, github);

      const detail = () =>
        redactSecrets(
          [
            `requests: ${JSON.stringify(github.requests.slice(-40))}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `schedules: ${JSON.stringify(w.automationSchedules())}`,
            w.tail(),
          ].join("\n"),
          [github.token],
        );
      const writes = () => github.writes().map((r) => `${r.method} ${r.path}`);
      const commentsPath = (number: number) =>
        `POST /repos/${github.slug}/issues/${number}/comments`;
      const schedule = () =>
        w.automationSchedules().find((row) => row.automation_id === SCHEDULE_KEY);
      const runKeys = () =>
        w
          .runRecords()
          .map((run) => run.task_key)
          .sort();
      /** Restart the worker with the occurrence due now and wait for the sweep. */
      const sweep = async () => {
        await w.stop();
        const due = Date.now() - 1_000;
        w.setScheduleNextDue(SCHEDULE_KEY, due);
        w.start();
        await w.waitForReady();
        await w.waitForOutput(COMPLETED, 45_000, "the estimation sweep");
        expect(schedule()?.last_scheduled_at, detail()).toBe(due);
        expect(schedule()?.next_due_at ?? 0, detail()).toBeGreaterThan(Date.now());
        expect(w.logs, detail()).toMatch(new RegExp(`Skipping ${young} .*\\(< 24h\\)`));
      };

      // The first start only registers a future occurrence.
      w.start();
      await w.waitForReady();
      await w.waitFor("a future occurrence", () =>
        (schedule()?.next_due_at ?? 0) > Date.now() ? true : undefined,
      );
      expect(github.searches(LABEL), detail()).toEqual([]);
      expect(writes(), detail()).toEqual([]);

      await sweep();
      expect(github.searches(LABEL), detail()).toHaveLength(1);
      expect(writes().sort(), detail()).toEqual([commentsPath(first), commentsPath(second)]);
      expect(runKeys(), detail()).toEqual(eligible);
      for (const run of w.runRecords()) {
        expect(run, detail()).toMatchObject({
          origin: "estimate",
          automation_id: ESTIMATION_ID,
          status: "succeeded",
          branch: null,
          pr_url: null,
        });
      }
      const commentIds = [first, second].map((number) => {
        const comments = github.issueComments(number);
        expect(comments, detail()).toHaveLength(1);
        expect(comments[0]!.body, detail()).toContain("Automated Story Points Estimation");
        expect(comments[0]!.body, detail()).toContain("**Story Points:** 3");
        return comments[0]!.id;
      });

      // Nothing changed: the query runs again, but no agent, run or write.
      await sweep();
      for (const key of eligible) {
        expect(w.logs, detail()).toContain(
          `Skipping ${key} — already estimated and not updated since`,
        );
      }
      expect(github.searches(LABEL), detail()).toHaveLength(2);
      expect(writes(), detail()).toHaveLength(2);
      expect(runKeys(), detail()).toEqual(eligible);
      expect(w.agentInvocations(), detail()).toHaveLength(2);

      // A human edits one issue: only its comment is rewritten.
      github.editBody(first, "Scope changed: keep the export stable.", new Date().toISOString());
      w.env.E2E_ESTIMATE_POINTS = "5";
      await sweep();
      expect(writes().slice(2), detail()).toEqual([
        `PATCH /repos/${github.slug}/issues/comments/${commentIds[0]}`,
      ]);
      expect(github.issueComments(first), detail()).toHaveLength(1);
      expect(github.issueComments(first)[0]!.body, detail()).toContain("**Story Points:** 5");
      expect(github.issueComments(second)[0]!.body, detail()).toContain("**Story Points:** 3");
      expect(runKeys(), detail()).toEqual([String(first), ...eligible]);
      expect(w.agentInvocations(), detail()).toHaveLength(3);
      expect((await cliRunList(w)).runs, detail()).toHaveLength(3);

      // No label or state change, no branch, commit, PR or worktree.
      for (const number of [first, second, unlabelled, closed, young]) {
        expect(github.labelHistory(number), detail()).toEqual([]);
        expect(github.issueState(number), detail()).toBe(number === closed ? "closed" : "open");
      }
      for (const number of [unlabelled, closed, young]) {
        expect(github.issueComments(number), detail()).toEqual([]);
      }
      expect(github.pulls, detail()).toEqual([]);
      expect(await w.remoteBranches(), detail()).toEqual([w.baseBranch]);
      expect(
        await checkedCommand(
          ["git", "--git-dir", w.remote, "rev-list", "--count", "--all"],
          w.root,
          w.env,
        ),
      ).toBe("1");
      expect(w.allTaskWorktrees(), detail()).toEqual([]);

      expect(github.unexpectedRequests, detail()).toEqual([]);
      expect(
        github.requests.filter((r) => r.status === 401),
        detail(),
      ).toEqual([]);
      expect(proxy.requests(), detail()).toEqual([]);
      expect(tokenResidue(w, [github.token], []), "credential residue").toEqual([]);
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
  },
  150_000,
);
