/**
 * Linear agent sessions over the relay: an issue delegated to the app reaches
 * the built `devintern worker` as a `task.delegated` envelope, and a stop
 * request arrives as `task.prompted`.
 *
 * Everything is a loopback fake: the Linear GraphQL server (with the Agent API
 * and an OAuth bearer token seeded in the workspace credential store), the
 * relay, and a GitLab forge for the merge request. The delegated issue does
 * not match the worker's `task_query`, so only the delegation can start it.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  sessionStatuses,
  waitForRunInProgress,
  withLinearSessionScenario,
} from "../../helpers/linear-session-scenario";
import type { Scenario } from "../../helpers/linear-session-scenario";
import { agentPrs, mergeRequestPosts } from "../../helpers/tracker-forge-pr";
import { checkedCommand } from "../../helpers/process";
import { LOADED_WAIT_MS } from "../../helpers/wait-limits";
import { cliPath } from "../../helpers/worker";

/** Linear gives up on a session without an activity after 10 seconds. */
const FIRST_ACTIVITY_BUDGET_MS = 8_000;

test.skipIf(!existsSync(cliPath))(
  "relay task.delegated runs the issue and reports activities, plan, PR link and started state",
  async () => {
    await withLinearSessionScenario(async (s) => {
      const { tracker, worker, relay, forge } = s;
      const sessions = tracker.agentSessions;
      const published = Date.now();
      const delegated = relay.publishAgentSessionEvent({
        eventType: "task.delegated",
        task: s.key,
        agentSession: s.sessionId,
        deliveryId: `dlv-delegated-${s.nonce}`,
        guidance: [{ body: "Keep the change small." }],
        promptContext: `<issue identifier="${s.key}"></issue>`,
      });

      // The acknowledgement comes before the run, which the gate still holds.
      await worker.waitFor(
        "the first session activity",
        () => (sessions.activities(s.sessionId).length > 0 ? true : undefined),
        LOADED_WAIT_MS,
      );
      await waitForRunInProgress(s);
      const [first] = sessions.activities(s.sessionId);
      expect(first?.content.type, s.detail()).toBe("thought");
      expect(first!.receivedAt - published, s.detail()).toBeLessThan(FIRST_ACTIVITY_BUDGET_MS);
      expect(sessions.activityTypes(s.sessionId), s.detail()).not.toContain("response");
      expect(tracker.agentSessions.planUpdates.length, s.detail()).toBeGreaterThan(0);
      expect(await tracker.getStatus(s.key), s.detail()).toBe(tracker.statuses.inProgress);
      expect(forge.mergeRequests, s.detail()).toEqual([]);

      s.openGate();
      const run = await worker.waitFor(
        `a terminal run for ${s.key}`,
        () =>
          worker
            .runRecords(s.key)
            .find((record) => record.status !== "in_progress" && record.finished_at !== null),
        LOADED_WAIT_MS,
      );
      await s.waitForCursor(delegated.seq, "the poll after the delegation");
      // The run record is finished before the outcome reaches the session: the
      // final plan is written next, then the closing response.
      await worker.waitFor(
        "every step of the agent session plan to be completed",
        () =>
          sessions.lastPlan(s.sessionId)?.every((step) => step.status === "completed")
            ? true
            : undefined,
        LOADED_WAIT_MS,
      );
      await worker.waitFor(
        "the closing response in the agent session",
        () => (sessions.activityTypes(s.sessionId).at(-1) === "response" ? true : undefined),
        LOADED_WAIT_MS,
      );
      const done = s.detail();

      expect(run.status, done).toBe("succeeded");
      expect(run.branch, done).toBe(s.branch);
      expect(forge.mergeRequests, done).toHaveLength(1);
      const mr = forge.mergeRequests[0]!;
      expect(mr.sourceBranch, done).toBe(s.branch);
      expect(run.pr_url, done).toBe(mr.webUrl);
      expect(worker.agentInvocations(), done).toEqual([{ mode: "implement" }]);
      expect(await worker.branchFile(s.branch, "src/greeting.ts"), done).toContain("Hello, world!");
      expect(worker.logs, done).toContain(`${s.key} was delegated to DevIntern`);

      // The started state, not a configured workflow status.
      expect(tracker.stateTransitions, done).toEqual([
        { key: s.key, state: tracker.statuses.inProgress },
      ]);
      // A plan is written as the run starts and finished at the end.
      const plan = sessions.lastPlan(s.sessionId);
      expect(
        plan?.every((step) => step.status === "completed"),
        done,
      ).toBe(true);
      // The closing response carries the PR, which the session and issue link too.
      const types = sessions.activityTypes(s.sessionId);
      expect(types.at(-1), done).toBe("response");
      expect(
        types.filter((type) => type === "response"),
        done,
      ).toHaveLength(1);
      expect(types, done).toContain("action");
      const last = sessions.activities(s.sessionId).at(-1)!;
      expect(String(last.content.body), done).toContain(mr.webUrl);
      expect(
        sessions.externalUrls(s.sessionId).map((link) => link.url),
        done,
      ).toEqual([mr.webUrl]);
      expect(
        tracker.attachments(s.key).map((attachment) => attachment.url),
        done,
      ).toEqual([mr.webUrl]);
      expect(sessionStatuses(worker.dbPath), done).toEqual([
        { session_id: s.sessionId, status: "settled" },
      ]);

      // Redelivering the delegation (same deliveryId, new seq) starts nothing.
      const activities = sessions.activityLog.length;
      const replay = relay.publishAgentSessionEvent({
        eventType: "task.delegated",
        task: s.key,
        agentSession: s.sessionId,
        deliveryId: `dlv-delegated-${s.nonce}`,
      });
      await s.waitForCursor(replay.seq, "the poll after the replayed delegation");
      const replayed = s.detail();
      expect(worker.runRecords(), replayed).toHaveLength(1);
      expect(worker.agentInvocations(), replayed).toEqual([{ mode: "implement" }]);
      expect(forge.mergeRequests, replayed).toHaveLength(1);
      expect(sessions.activityLog.length, replayed).toBe(activities);
      expect(worker.running, replayed).toBe(true);
      expect(relay.unexpectedRequests, replayed).toEqual([]);
      expect(tracker.unexpectedOperations, replayed).toEqual([]);
    });
  },
  360_000,
);

test.skipIf(!existsSync(cliPath))(
  "relay task.prompted with a stop signal halts the running delegated run",
  async () => {
    await withLinearSessionScenario(async (s) => {
      const { tracker, worker, relay, forge } = s;
      const sessions = tracker.agentSessions;
      const delegated = relay.publishAgentSessionEvent({
        eventType: "task.delegated",
        task: s.key,
        agentSession: s.sessionId,
        deliveryId: `dlv-delegated-${s.nonce}`,
      });
      await waitForRunInProgress(s);
      expect(sessions.activityTypes(s.sessionId), s.detail()).not.toContain("response");

      // The reply is read from Linear: a user message carrying the stop signal.
      sessions.addPrompt(s.sessionId, { body: "Stop", signal: "stop", author: "E2E Reviewer" });
      const prompted = relay.publishAgentSessionEvent({
        eventType: "task.prompted",
        task: s.key,
        agentSession: s.sessionId,
        deliveryId: `dlv-prompted-${s.nonce}`,
      });
      await worker.waitFor(
        "the stop answer in the session",
        () =>
          sessions
            .activities(s.sessionId)
            .find((activity) => String(activity.content.body ?? "").startsWith("Stopped")),
        LOADED_WAIT_MS,
      );
      // The delegation's own envelope settles once its run has ended.
      await s.waitForCursor(Math.max(delegated.seq, prompted.seq), "the poll after both envelopes");
      const stopped = s.detail();

      const answers = sessions.activities(s.sessionId).filter((a) => a.content.type === "response");
      expect(
        answers.map((answer) => answer.content.body),
        stopped,
      ).toEqual(["Stopped. No pull request was opened."]);
      expect(sessions.activityTypes(s.sessionId).at(-1), stopped).toBe("response");
      const runs = worker.runRecords(s.key);
      expect(runs, stopped).toHaveLength(1);
      expect(runs[0]!.status, stopped).not.toBe("succeeded");
      expect(runs[0]!.status, stopped).not.toBe("in_progress");
      expect(runs[0]!.pr_url, stopped).toBeNull();
      expect(forge.mergeRequests, stopped).toEqual([]);
      expect(await worker.remoteBranches(), stopped).not.toContain(s.branch);
      expect(sessions.externalUrls(s.sessionId), stopped).toEqual([]);
      // The plan's step under way is canceled, not left running.
      const plan = sessions.lastPlan(s.sessionId);
      expect(
        plan?.some((step) => step.status === "inProgress"),
        stopped,
      ).toBe(false);
      // Nothing is queued for a retry, and the worker is still serving.
      expect(sessionStatuses(worker.dbPath), stopped).toEqual([
        { session_id: s.sessionId, status: "settled" },
      ]);
      expect(worker.agentInvocations(), stopped).toHaveLength(1);
      expect(worker.running, stopped).toBe(true);
      expect(relay.unexpectedRequests, stopped).toEqual([]);
      expect(tracker.unexpectedOperations, stopped).toEqual([]);
    });
  },
  360_000,
);

/** The run's recorded push, read from the worker's state database. */
function recordedPush(
  dbPath: string,
  key: string,
): Array<{ push_branch: string | null; push_sha: string | null; push_confirmed: number | null }> {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .query(
        "SELECT push_branch, push_sha, push_confirmed FROM runs WHERE task_key = ? ORDER BY id",
      )
      .all(key) as Array<{
      push_branch: string | null;
      push_sha: string | null;
      push_confirmed: number | null;
    }>;
  } finally {
    db.close();
  }
}

/** Delegate the issue, let the agent finish at once, and return once `ready` holds. */
async function delegateAndPublish(s: Scenario, ready: () => boolean, label: string) {
  const delegated = s.relay.publishAgentSessionEvent({
    eventType: "task.delegated",
    task: s.key,
    agentSession: s.sessionId,
    deliveryId: `dlv-delegated-${s.nonce}`,
  });
  s.openGate();
  await s.worker.waitFor(label, () => (ready() ? true : undefined), 90_000);
  return delegated;
}

/** Send the stop and wait for the session's closing answer; returns its body. */
async function stopAndAwaitAnswer(s: Scenario, delegatedSeq: number): Promise<unknown[]> {
  const sessions = s.tracker.agentSessions;
  sessions.addPrompt(s.sessionId, { body: "Stop", signal: "stop", author: "E2E Reviewer" });
  const prompted = s.relay.publishAgentSessionEvent({
    eventType: "task.prompted",
    task: s.key,
    agentSession: s.sessionId,
    deliveryId: `dlv-prompted-${s.nonce}`,
  });
  await s.worker.waitFor(
    "the stop answer in the session",
    () =>
      sessions
        .activities(s.sessionId)
        .find((activity) => String(activity.content.body ?? "").startsWith("Stopped")),
    LOADED_WAIT_MS,
  );
  await s.waitForCursor(Math.max(delegatedSeq, prompted.seq), "the poll after both envelopes");
  return sessions
    .activities(s.sessionId)
    .filter((a) => a.content.type === "response")
    .map((answer) => answer.content.body);
}

/** Assertions every stop-while-publishing answer shares. */
function expectStoppedCleanly(s: Scenario, detail: string) {
  const runs = s.worker.runRecords(s.key);
  expect(runs, detail).toHaveLength(1);
  expect(runs[0]!.status, detail).not.toBe("succeeded");
  expect(runs[0]!.status, detail).not.toBe("in_progress");
  expect(s.tracker.agentSessions.activityTypes(s.sessionId).at(-1), detail).toBe("response");
  expect(s.worker.running, detail).toBe(true);
  expect(s.relay.unexpectedRequests, detail).toEqual([]);
  expect(s.tracker.unexpectedOperations, detail).toEqual([]);
}

test.skipIf(!existsSync(cliPath))(
  "relay task.prompted stop while the merge request is being created leaves the merge request",
  async () => {
    await withLinearSessionScenario(async (s) => {
      const { worker, forge } = s;
      // The forge creates the MR on arrival and answers only when released, so
      // the create is in flight when the stop lands.
      let arrived = false;
      void forge.holdMergeRequestCreate().then(() => {
        arrived = true;
      });
      const delegated = await delegateAndPublish(s, () => arrived, "the merge request create");
      const answers = await stopAndAwaitAnswer(s, delegated.seq);
      const stopped = s.detail();

      expect(forge.mergeRequests, stopped).toHaveLength(1);
      const mr = forge.mergeRequests[0]!;
      expect(mr.sourceBranch, stopped).toBe(s.branch);
      expect(answers, stopped).toEqual([`Stopped. The pull request was left as is: ${mr.webUrl}`]);
      expect(mergeRequestPosts(forge), stopped).toBe(1);
      // The push landed before the create, so the found MR is the run's own.
      expect(
        recordedPush(worker.dbPath, s.key).map((push) => push.push_confirmed),
        stopped,
      ).toEqual([1]);
      expect(
        agentPrs(worker.dbPath).map((row) => row.web_url),
        stopped,
      ).toEqual([mr.webUrl]);
      expect(await worker.remoteBranches(), stopped).toContain(s.branch);
      expectStoppedCleanly(s, stopped);
    });
  },
  360_000,
);

test.skipIf(!existsSync(cliPath))(
  "relay task.prompted stop while the branch push is in flight reports the pushed branch",
  async () => {
    await withLinearSessionScenario(
      async (s) => {
        const { worker, forge } = s;
        const delegated = await delegateAndPublish(s, s.pushLanded, "the branch push to land");
        const answers = await stopAndAwaitAnswer(s, delegated.seq);
        const stopped = s.detail();

        expect(answers, stopped).toEqual([
          `Stopped. No pull request was opened. The branch ${s.branch} was already pushed.`,
        ]);
        // The push landed at the run's own commit, and nothing opened a merge request.
        const [push] = recordedPush(worker.dbPath, s.key);
        expect(push?.push_branch, stopped).toBe(s.branch);
        expect(push?.push_confirmed, stopped).not.toBe(1);
        const head = (
          await checkedCommand(
            ["git", "--git-dir", worker.remote, "rev-parse", `refs/heads/${s.branch}`],
            worker.root,
            worker.env,
          )
        ).trim();
        expect(head, stopped).toBe(push?.push_sha ?? "no recorded push");
        expect(forge.mergeRequests, stopped).toEqual([]);
        expect(mergeRequestPosts(forge), stopped).toBe(0);
        expect(agentPrs(worker.dbPath), stopped).toEqual([]);
        expect(worker.runRecords(s.key)[0]!.pr_url, stopped).toBeNull();
        expectStoppedCleanly(s, stopped);
        s.releasePush();
      },
      { holdPush: true },
    );
  },
  360_000,
);

test.skipIf(!existsSync(cliPath))(
  "relay task.prompted stop with a failing merge request lookup says it could not check",
  async () => {
    await withLinearSessionScenario(
      async (s) => {
        const { worker, forge } = s;
        const delegated = await delegateAndPublish(s, s.pushLanded, "the branch push to land");
        // The push is in; from here the code host cannot say whether a merge request is open.
        forge.failMergeRequestLookup(503);
        const answers = await stopAndAwaitAnswer(s, delegated.seq);
        const stopped = s.detail();

        expect(answers, stopped).toEqual([
          `Stopped. The branch ${s.branch} was already pushed. DevIntern could not check whether a pull request was opened.`,
        ]);
        expect(
          forge.requests.filter(
            (request) =>
              request.method === "GET" &&
              request.path.includes("/merge_requests?") &&
              request.path.includes("source_branch"),
          ).length,
          stopped,
        ).toBeGreaterThan(0);
        expect(mergeRequestPosts(forge), stopped).toBe(0);
        expect(await worker.remoteBranches(), stopped).toContain(s.branch);
        expect(agentPrs(worker.dbPath), stopped).toEqual([]);
        expectStoppedCleanly(s, stopped);
        s.releasePush();
      },
      { holdPush: true, env: { DEVINTERN_FETCH_MAX_RETRIES: "0" } },
    );
  },
  360_000,
);
