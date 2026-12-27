/**
 * `max_open_prs` on a GitLab repository, fully offline.
 *
 * A real `devintern worker` polls the fake Jira with a limit of one, and the
 * repository lives on a loopback GitLab. The first ticket opens a merge
 * request; the second is held, untouched, until the worker sees that merge
 * request merged or closed, and then runs once.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { FakeGitlabForge } from "../../helpers/fake-gitlab-forge";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  agentPrs,
  countOccurrences,
  mergeRequestPosts,
  redactSecrets,
  releaseAll,
  startForgeRemote,
  tokenResidue,
  waitForPollTicks,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";
import { FakeJiraTracker } from "../../providers/fake-jira";

const DETECTOR_JQL = /^updated >= "-\d+m"$/;
const WAITING = "Waiting for review: 1 of 1 DevIntern pull requests are open (max_open_prs)";

test.skipIf(!existsSync(cliPath)).each(["merged", "closed"] as const)(
  "max_open_prs holds a ticket on a GitLab repository until the merge request is %s",
  async (ending) => {
    const gitBin = Bun.which("git");
    if (!gitBin) throw new Error("git is required for the forge fixture");
    const jiraToken = randomToken("E2EJIRA");
    const forgeToken = randomToken("E2EGITLAB");
    const marker = randomToken("E2ELIMIT");
    const body = `Change the greeting to Hello, world! and run bun test.\n\n${marker}`;
    const tracker = new FakeJiraTracker({ wallClock: true, apiToken: jiraToken });
    const basic = Buffer.from(`${tracker.environment().JIRA_EMAIL}:${jiraToken}`).toString(
      "base64",
    );
    const secrets = [jiraToken, basic, forgeToken];
    let proxy: RecordingProxy | undefined;
    let worker: WorkerFixture | undefined;
    let forge: FakeGitlabForge | undefined;
    let failure: unknown;
    try {
      proxy = await startRecordingProxy();
      const w = new WorkerFixture({
        tracker: "jira",
        rootPrefix: "devintern-e2e-open-pr-limit-gitlab-",
        workerTaskArgs: "--create-pr --skip-clarity-check",
        workspaceTomlExtra: [
          `task_query = ${JSON.stringify(`text ~ "${marker}"`)}`,
          "poll_interval = 1",
          "max_open_prs = 1",
        ].join("\n"),
        env: { ...tracker.environment(), ...proxyEnvironment(proxy.url) },
      });
      worker = w;
      await w.prepare();
      const first = await tracker.createTicket({ title: "Expand the greeting", body });
      const f = await startForgeRemote(w, {
        gitBin,
        sourceBranch: `feature/${first.key.toLowerCase()}`,
        token: forgeToken,
      });
      forge = f;

      const detail = () =>
        redactSecrets(
          [
            `forge requests: ${JSON.stringify(f.requests.slice(-30))}`,
            `forge unexpected: ${JSON.stringify(f.unexpected)}`,
            `merge requests: ${JSON.stringify(f.mergeRequests.map((mr) => [mr.iid, mr.state]))}`,
            `tracker unexpected: ${JSON.stringify(tracker.unexpectedRequests)}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            w.tail(),
          ].join("\n"),
          secrets,
        );
      const completed = (key: string) =>
        w.waitForOutput(
          new RegExp(`\\[poll:jira\\] ${key} completed`),
          90_000,
          `${key} to complete`,
        );

      w.start();
      await w.waitForReady();
      await completed(first.key);
      expect(f.mergeRequests, detail()).toHaveLength(1);
      expect(agentPrs(w.dbPath), detail()).toMatchObject([{ provider: "gitlab" }]);

      // A second ready ticket finds the only place taken.
      const second = await tracker.createTicket({ title: "Shorten the greeting", body });
      await w.waitForOutput(/⏸️ {2}\[worker\]/, 60_000, "the open pull request limit line");
      await waitForPollTicks(
        w,
        () => tracker.searches,
        (jql) => DETECTOR_JQL.test(jql),
        3,
      );
      expect(w.runRecords(second.key), detail()).toEqual([]);
      expect(w.agentInvocations(), detail()).toHaveLength(1);
      expect(f.mergeRequests, detail()).toHaveLength(1);
      expect(await tracker.getStatus(second.key), detail()).toBe(tracker.statuses.todo);
      expect(await tracker.listComments(second.key), detail()).toEqual([]);
      expect(
        tracker.transitions.filter((entry) => entry.key === second.key),
        detail(),
      ).toEqual([]);
      const queue = await w.runCli(["worker", "queue", "--json"]);
      expect(queue.exitCode, `${queue.stderr}\n${detail()}`).toBe(0);
      expect(JSON.parse(queue.stdout).items, detail()).toMatchObject([
        { taskKey: second.key, waitingOn: "open-pr-limit", blockReason: WAITING },
      ]);

      // A reviewer ends the merge request; nobody touches the ticket.
      if (ending === "merged") f.mergeMergeRequest(1);
      else f.closeMergeRequest(1);
      await w.waitForOutput(
        /▶️ {2}\[worker\] .+: below max_open_prs again; picking up new tickets/,
        90_000,
        "the limit to be released",
      );
      expect(w.logs, detail()).toContain(`fixture/repo!1 is ${ending}; unwatching`);
      await completed(second.key);
      await waitForPollTicks(
        w,
        () => tracker.searches,
        (jql) => DETECTOR_JQL.test(jql),
        3,
      );
      expect(
        w.runRecords(second.key).map((run) => run.status),
        detail(),
      ).toEqual(["succeeded"]);
      expect(countOccurrences(w.logs, `${second.key} completed`), detail()).toBe(1);
      expect(w.agentInvocations(), detail()).toHaveLength(2);
      expect(mergeRequestPosts(f), detail()).toBe(2);

      expect(f.unexpected, detail()).toEqual([]);
      expect(f.authFailures, detail()).toEqual([]);
      expect(tracker.unexpectedRequests, detail()).toEqual([]);
      expect(tracker.unauthorizedRequests, detail()).toEqual([]);
      expect(proxy.requests(), detail()).toEqual([]);
      expect(queue.stdout + queue.stderr, detail()).not.toContain(forgeToken);
      const posted = [
        ...(await tracker.listComments(first.key)),
        ...(await tracker.listComments(second.key)),
      ].map((comment) => comment.body);
      posted.push(...f.mergeRequests.flatMap((mr) => [mr.title, mr.description]));
      expect(tokenResidue(w, secrets, posted), "credential residue").toEqual([]);
      expect(w.running, detail()).toBe(true);
    } catch (error) {
      failure = error;
    } finally {
      failure = await releaseAll(
        [
          ["worker fixture", () => worker?.dispose()],
          ["fake GitLab forge", () => forge?.stop()],
          ["fake Jira server", () => tracker.cleanup()],
          ["recording proxy", () => proxy?.close()],
        ],
        failure,
        secrets,
      );
    }
    if (failure) throw failure;
  },
  300_000,
);
