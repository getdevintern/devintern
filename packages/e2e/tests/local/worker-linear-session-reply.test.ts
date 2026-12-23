/**
 * A user's ordinary (non-stop) reply in a Linear agent session: `task.prompted`
 * reaches the built `devintern worker`, which applies the reply to the issue's
 * merge request, queues it while the run is unfinished, or explains that there
 * is nothing to change. The scenario is `helpers/linear-session-scenario.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  waitForRunInProgress,
  withLinearSessionScenario,
} from "../../helpers/linear-session-scenario";
import type { Scenario } from "../../helpers/linear-session-scenario";
import { checkedCommand } from "../../helpers/process";
import { mergeRequestPosts, waitForPollTicks } from "../../helpers/tracker-forge-pr";
import { cliPath } from "../../helpers/worker";

/** Short, so the worker's retry of waiting replies runs during the test. */
const POLL_INTERVAL_SECONDS = 2;

/** A reply body the fake agent acts on, with a token that proves delivery. */
function replyFor(nonce: string) {
  const marker = `E2EPROMPTMARKERREPLY${nonce}`;
  return { marker, body: `Please greet the reviewer. E2E_REVIEW_GREETING ${marker}` };
}

/** Publish an envelope for the session; `id` names the delivery. */
function publish(s: Scenario, eventType: "task.delegated" | "task.prompted", id: string) {
  return s.relay.publishAgentSessionEvent({
    eventType,
    task: s.key,
    agentSession: s.sessionId,
    deliveryId: `dlv-${id}-${s.nonce}`,
  });
}

/** Let the retry timer run a few times, to show that nothing else happens. */
function retryTicks(s: Scenario) {
  return waitForPollTicks(
    s.worker,
    () => s.tracker.operations,
    (operation) => operation === "SearchIssues",
    3,
  );
}

/** Agent invocations that were given the reply. */
function replyRuns(s: Scenario, marker: string) {
  return s.worker.agentInvocations().filter((run) => run.promptMarkers?.includes(marker));
}

function activityBodies(s: Scenario, type: string): string[] {
  return s.tracker.agentSessions
    .activities(s.sessionId)
    .filter((activity) => activity.content.type === type)
    .map((activity) => String(activity.content.body));
}

function git(s: Scenario, ...args: string[]) {
  return checkedCommand(
    ["git", "--git-dir", s.worker.remote, ...args],
    s.worker.root,
    s.worker.env,
  );
}

function expectNoContractDrift(s: Scenario, detail: string) {
  expect(s.relay.unexpectedRequests, detail).toEqual([]);
  expect(s.tracker.unexpectedOperations, detail).toEqual([]);
  expect(s.forge.unexpected, detail).toEqual([]);
  expect(s.worker.running, detail).toBe(true);
}

/** The reply was applied once: one extra agent run, one commit, the same MR. */
async function expectReplyApplied(s: Scenario, marker: string, firstHead: string) {
  const detail = s.detail();
  const [mr] = s.forge.mergeRequests;
  expect(s.forge.mergeRequests, detail).toHaveLength(1);
  expect(mergeRequestPosts(s.forge), detail).toBe(1);
  expect(s.worker.agentInvocations(), detail).toHaveLength(2);
  expect(replyRuns(s, marker), detail).toHaveLength(1);
  expect(await s.worker.branchFile(s.branch, "src/greeting.ts"), detail).toContain(
    "Hello, reviewer!",
  );
  // A fast-forward: the first run's commit is still an ancestor of the new head.
  const head = (await git(s, "rev-parse", `refs/heads/${s.branch}`)).trim();
  expect(head, detail).not.toBe(firstHead);
  expect((await git(s, "merge-base", firstHead, head)).trim(), detail).toBe(firstHead);
  expect(
    activityBodies(s, "thought").filter((body) => body.includes("Applying your reply to")),
    detail,
  ).toEqual([expect.stringContaining(mr!.webUrl)]);
  expect(
    activityBodies(s, "response").filter((body) => body.includes("Handled your reply on")),
    detail,
  ).toEqual([expect.stringContaining(mr!.webUrl)]);
  expect(s.tracker.agentSessions.activityTypes(s.sessionId).at(-1), detail).toBe("response");
  expect(activityBodies(s, "error"), detail).toEqual([]);
}

/** The delegated run's pushed commit, once its session has its closing answer. */
async function firstRunHead(s: Scenario): Promise<string> {
  await s.worker.waitFor(
    "the delegated run's answer",
    () => (activityBodies(s, "response").length > 0 ? true : undefined),
    90_000,
  );
  return (await git(s, "rev-parse", `refs/heads/${s.branch}`)).trim();
}

test.skipIf(!existsSync(cliPath))(
  "a reply after the merge request is open is applied to it once and answered",
  async () => {
    await withLinearSessionScenario(
      async (s) => {
        const sessions = s.tracker.agentSessions;
        const { marker, body } = replyFor(s.nonce);
        const promptFile = join(s.worker.root, "agent-prompts");
        s.openGate();
        const delegated = publish(s, "task.delegated", "delegated");
        const firstHead = await firstRunHead(s);
        await s.waitForCursor(delegated.seq, "the poll after the delegation");
        expect(s.forge.mergeRequests, s.detail()).toHaveLength(1);
        expect(readFileSync(promptFile, "utf8"), s.detail()).not.toContain(marker);

        // Dated ahead, so a later delivery still finds it within the envelope's window.
        sessions.addPrompt(s.sessionId, {
          body,
          author: "E2E Reviewer",
          createdAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        });
        const prompted = publish(s, "task.prompted", "prompted");
        await s.waitForCursor(prompted.seq, "the poll after the reply");
        await s.worker.waitFor(
          "the reply answer",
          () => (activityBodies(s, "response").length > 1 ? true : undefined),
          90_000,
        );
        await expectReplyApplied(s, marker, firstHead);
        expect(readFileSync(promptFile, "utf8"), s.detail()).toContain(
          "Please greet the reviewer.",
        );

        // The same delivery again, then a new delivery for the same message.
        const activities = sessions.activityLog.length;
        const reads = () =>
          s.tracker.operations.filter((op) => op === "AgentSessionPrompts").length;
        const readsBefore = reads();
        publish(s, "task.prompted", "prompted");
        const again = publish(s, "task.prompted", "prompted-again");
        await s.waitForCursor(again.seq, "the poll after both redeliveries");
        await s.worker.waitFor("the new delivery to read the session", () =>
          reads() > readsBefore ? true : undefined,
        );
        await retryTicks(s);
        await expectReplyApplied(s, marker, firstHead);
        expect(sessions.activityLog.length, s.detail()).toBe(activities);
        expectNoContractDrift(s, s.detail());
      },
      {
        pollIntervalSeconds: POLL_INTERVAL_SECONDS,
        agentPromptFile: true,
      },
    );
  },
  180_000,
);

test.skipIf(!existsSync(cliPath))(
  "a reply during an unfinished run is queued and applied once after its merge request opens",
  async () => {
    await withLinearSessionScenario(
      async (s) => {
        const { marker, body } = replyFor(s.nonce);
        publish(s, "task.delegated", "delegated");
        await waitForRunInProgress(s);
        s.tracker.agentSessions.addPrompt(s.sessionId, { body, author: "E2E Reviewer" });
        const prompted = publish(s, "task.prompted", "prompted");
        const waiting = () =>
          activityBodies(s, "thought").filter((text) => text.includes("is not finished"));
        await s.worker.waitFor("the queued-reply notice", () => waiting()[0], 30_000);
        // Retries while the run is held neither apply the reply nor repeat the notice.
        await retryTicks(s);
        expect(waiting(), s.detail()).toEqual([
          expect.stringContaining("applies your reply to its pull request afterwards"),
        ]);
        expect(s.worker.agentInvocations(), s.detail()).toEqual([{ mode: "implement" }]);
        expect(s.forge.mergeRequests, s.detail()).toEqual([]);

        s.openGate();
        await s.worker.waitFor(
          "both session answers",
          () => (activityBodies(s, "response").length > 1 ? true : undefined),
          120_000,
        );
        await s.waitForCursor(prompted.seq, "the poll after the reply");
        // The delegated run's commit is the parent of the reply's.
        const firstHead = (await git(s, "rev-parse", `refs/heads/${s.branch}~1`)).trim();
        expect(await git(s, "show", `${firstHead}:src/greeting.ts`)).toContain("Hello, world!");
        await retryTicks(s);
        await expectReplyApplied(s, marker, firstHead);
        expect(waiting(), s.detail()).toHaveLength(1);
        expectNoContractDrift(s, s.detail());
      },
      { pollIntervalSeconds: POLL_INTERVAL_SECONDS },
    );
  },
  180_000,
);

test.skipIf(!existsSync(cliPath))(
  "a reply on an issue with no run and no open change is explained and starts nothing",
  async () => {
    await withLinearSessionScenario(
      async (s) => {
        const { body } = replyFor(s.nonce);
        s.openGate();
        s.tracker.agentSessions.addPrompt(s.sessionId, { body, author: "E2E Reviewer" });
        const prompted = publish(s, "task.prompted", "prompted");
        await s.waitForCursor(prompted.seq, "the poll after the reply");
        await s.worker.waitFor("the explanation", () => activityBodies(s, "elicitation")[0]);
        await retryTicks(s);
        const detail = s.detail();

        expect(s.tracker.agentSessions.activityTypes(s.sessionId), detail).toEqual(["elicitation"]);
        expect(activityBodies(s, "elicitation")[0], detail).toContain(
          "has no active run or open pull request",
        );
        expect(s.worker.agentInvocations(), detail).toEqual([]);
        expect(s.worker.runRecords(), detail).toEqual([]);
        expect(await s.worker.remoteBranches(), detail).not.toContain(s.branch);
        expect(s.forge.mergeRequests, detail).toEqual([]);
        expectNoContractDrift(s, detail);
      },
      { pollIntervalSeconds: POLL_INTERVAL_SECONDS },
    );
  },
  120_000,
);
