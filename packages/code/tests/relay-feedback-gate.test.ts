import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { MentionSweepAcquirer } from "../src/lib/acquirers/mention-sweep";
import { ReviewPollingAcquirer } from "../src/lib/acquirers/review-polling";
import { createRelayFeedbackGate } from "../src/lib/relay/feedback-gate";
import { saveRelayState } from "../src/lib/relay/state";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";

const VERIFIED = "acme/verified";
const UNVERIFIED = "acme/unverified";

describe("relay feedback gate", () => {
  let dir: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;
  let logs: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "relay-gate-"));
    const dbPath = join(dir, "queue.db");
    workerState = new WorkerState(dbPath);
    queue = new WebhookQueue({ dbPath });
    logs = [];
    register(VERIFIED);
  });

  afterEach(() => {
    workerState.close();
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function register(...repos: string[]): void {
    saveRelayState(
      {
        relayUrl: "http://relay.test",
        customerId: "cust",
        connectedAt: new Date().toISOString(),
        registrations: [],
        relayToken: "drt_test",
        githubRepositories: repos.map((repo, index) => ({
          repo,
          installationId: 1,
          repositoryId: index + 1,
        })),
      },
      dir,
    );
  }

  function makeGate(options: { relayEnabled?: boolean; now?: () => number } = {}) {
    return createRelayFeedbackGate({
      relayEnabled: options.relayEnabled ?? true,
      workspaceDir: dir,
      healthGraceMs: 90_000,
      repos: () => [VERIFIED, UNVERIFIED],
      now: options.now,
      log: (line) => logs.push(line),
    });
  }

  function makeSweep(repo: string, gate: ReturnType<typeof makeGate>) {
    let sweeps = 0;
    const acquirer = new MentionSweepAcquirer({
      repo,
      intervalSeconds: 60,
      shouldPollFeedback: () => gate.shouldPollFeedback(repo),
      workerState,
      queue,
      github: {
        fetchIssueCommentsSince: async () => {
          sweeps++;
          return [];
        },
        fetchReviewCommentsSince: async () => [],
        getBotUsername: async () => "devintern[bot]",
        getPr: async (number) => ({ number, state: "open" }),
        postComment: async () => {},
      },
      handleMention: async () => true,
    });
    return { acquirer, sweeps: () => sweeps };
  }

  test("a healthy relay throttles registered repos only", async () => {
    const gate = makeGate();
    gate.noteRelaySuccess();
    const verified = makeSweep(VERIFIED, gate);
    const unverified = makeSweep(UNVERIFIED, gate);

    for (let tick = 0; tick < 3; tick++) {
      await verified.acquirer.tick();
      await unverified.acquirer.tick();
    }

    expect(verified.sweeps()).toBe(0);
    expect(unverified.sweeps()).toBe(3);
  });

  test("a repo registered mid-run switches to the throttled cadence", async () => {
    const gate = makeGate();
    gate.noteRelaySuccess();
    const sweep = makeSweep(UNVERIFIED, gate);

    await sweep.acquirer.tick();
    register(VERIFIED, UNVERIFIED);
    await sweep.acquirer.tick();

    expect(sweep.sweeps()).toBe(1);
  });

  test("logs directly polled repos once per change", () => {
    const gate = makeGate();
    gate.noteRelaySuccess();

    gate.shouldPollFeedback(VERIFIED);
    gate.shouldPollFeedback(UNVERIFIED);
    gate.shouldPollFeedback(UNVERIFIED);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(UNVERIFIED);
    expect(logs[0]).not.toContain(VERIFIED);

    register(VERIFIED, UNVERIFIED);
    gate.shouldPollFeedback(UNVERIFIED);
    expect(logs).toHaveLength(1);

    register(UNVERIFIED);
    gate.shouldPollFeedback(UNVERIFIED);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain(VERIFIED);
  });

  test("every repo is polled without a healthy relay", () => {
    let now = 1_000;
    const disabled = makeGate({ relayEnabled: false });
    disabled.noteRelaySuccess();
    expect(disabled.shouldPollFeedback(VERIFIED)).toBe(true);

    const gate = makeGate({ now: () => now });
    expect(gate.shouldPollFeedback(VERIFIED)).toBe(true);
    gate.noteRelaySuccess();
    expect(gate.shouldPollFeedback(VERIFIED)).toBe(false);
    now += 90_000;
    expect(gate.shouldPollFeedback(VERIFIED)).toBe(true);
    expect(logs).toHaveLength(1);
  });

  test("review polling applies the cadence per repo", async () => {
    let now = 1_000;
    const gate = makeGate({ now: () => now });
    const polled: string[] = [];
    workerState.recordAgentPr({ repo: VERIFIED, prNumber: 1 });
    workerState.recordAgentPr({ repo: VERIFIED, prNumber: 2 });
    workerState.recordAgentPr({ repo: UNVERIFIED, prNumber: 3 });
    const acquirer = new ReviewPollingAcquirer({
      intervalSeconds: 60,
      now: () => now,
      shouldPollFeedback: gate.shouldPollFeedback,
      workerState,
      queue,
      github: {
        fetchPr: async () => ({ data: { state: "open" }, notModified: false }),
        fetchReviews: async (repo, prNumber) => {
          polled.push(`${repo}#${prNumber}`);
          return { data: [], notModified: false };
        },
        fetchReviewCommentsSince: async () => [],
        userHasPushAccess: async () => true,
      },
      addressPr: async () => true,
    });
    const tickAfter = async (ms: number) => {
      now += ms;
      gate.noteRelaySuccess();
      polled.length = 0;
      await acquirer.tick();
      return [...polled].sort();
    };

    expect(await tickAfter(60_000)).toEqual([`${UNVERIFIED}#3`]);
    // Frequent polls of the unverified repo must not postpone the safety sweep.
    expect(await tickAfter(30 * 60_000)).toEqual([
      `${UNVERIFIED}#3`,
      `${VERIFIED}#1`,
      `${VERIFIED}#2`,
    ]);
    expect(await tickAfter(60_000)).toEqual([`${UNVERIFIED}#3`]);
  });
});
