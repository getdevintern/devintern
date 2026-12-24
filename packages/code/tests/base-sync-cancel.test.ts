import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { ReviewPollingAcquirer } from "../src/lib/acquirers/review-polling";
import type { AutomaticResolveResult } from "../src/lib/acquirers/review-polling";
import { resetUnusableStateWarnings } from "../src/lib/review/agent-pr-reconciler";
import { RunStore } from "../src/lib/state/run-recorder";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";

const REPO = "acme/widgets";
const eventId = (n: number) => `base-sync:${REPO}#${n}:base1:head${n}`;

describe("base sync of a PR that closes mid-resolve", () => {
  let dbPath: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;
  let runStore: RunStore;
  let warns: string[];
  let logSpy: ReturnType<typeof spyOn>;
  let warnSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    resetUnusableStateWarnings();
    dbPath = join(tmpdir(), `bs-cancel-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    workerState = new WorkerState(dbPath);
    queue = new WebhookQueue({ dbPath });
    runStore = new RunStore(dbPath);
    warns = [];
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warns.push(args.join(" "));
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    runStore.close();
    workerState.close();
    queue.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });

  /**
   * An acquirer over conflicting PRs whose resolver runs until it is aborted
   * (answering like the killed subprocess) or released.
   */
  function make(options: { own?: number[]; team?: number[]; admissionsBlocked?: () => boolean }) {
    const own = options.own ?? [];
    const team = options.team ?? [];
    for (const prNumber of own) workerState.recordAgentPr({ repo: REPO, prNumber });
    const states = new Map<number, string>();
    const drafts = new Set<number>();
    const fetchFailures = new Set<number>();
    const signals = new Map<number, AbortSignal>();
    const release = new Map<number, (result: AutomaticResolveResult) => void>();
    const teamRepos = team.length > 0 ? [REPO] : [];
    const acquirer = new ReviewPollingAcquirer({
      intervalSeconds: 60,
      quietPeriodSeconds: 0,
      maxConcurrentBaseSyncs: 8,
      workerState,
      queue,
      runStore,
      admissionsBlocked: options.admissionsBlocked,
      allowedRepos: [REPO],
      syncTeamPrsRepos: () => teamRepos,
      github: {
        async fetchPr(_repo, n) {
          if (fetchFailures.delete(n)) throw new Error("fetch failed");
          return {
            data: {
              state: states.get(n) ?? "open",
              author_association: "MEMBER",
              mergeable_state: "dirty",
              head: { sha: `head${n}`, ref: `feature/${n}`, repo: { full_name: REPO } },
              base: { sha: "base1", ref: "main" },
            },
            notModified: false,
          };
        },
        async listOpenPullRequests() {
          const data = team
            .filter((n) => !states.has(n))
            .map((number) => ({ number, author_association: "MEMBER", draft: drafts.has(number) }));
          return { data, notModified: false };
        },
        async fetchReviews() {
          return { data: [], notModified: false };
        },
        userHasPushAccess: async () => true,
        async fetchReviewCommentsSince() {
          return [];
        },
      },
      addressPr: async () => true,
      resolveConflicts: (_repo, n, _expected, _runId, signal) =>
        new Promise<AutomaticResolveResult>((resolve) => {
          signals.set(n, signal!);
          release.set(n, resolve);
          signal!.addEventListener("abort", () =>
            resolve({ outcome: "failed", message: "resolver cancelled" }),
          );
        }),
    });
    return { acquirer, states, drafts, fetchFailures, signals, release, teamRepos };
  }

  function expectCancelled(prNumber: number): void {
    expect(queue.getBaseSyncEvent(eventId(prNumber))).toMatchObject({
      status: "pending",
      attempts: 0,
    });
    expect(queue.getBaseSyncEvent(eventId(prNumber))?.lastError).toBeUndefined();
    expect(queue.hasProcessed("github:base-sync", eventId(prNumber))).toBe(false);
    const run = runStore.listRuns({ limit: 10 }).find((r) => r.prNumber === prNumber);
    expect(run).toMatchObject({
      status: "abandoned",
      outcomeReason: "cancelled: the PR closed during base sync",
    });
    expect(run?.outcomeClass).toBeUndefined();
    expect(warns.some((line) => line.includes("base sync failed"))).toBe(false);
  }

  test("starts no base sync while admissions are blocked, then syncs afterwards", async () => {
    let blocked = true;
    const { acquirer, signals, release } = make({ own: [1], admissionsBlocked: () => blocked });
    await acquirer.tick();
    await acquirer.tick();
    await acquirer.waitForBaseSyncs();

    expect(signals.size).toBe(0);
    expect(runStore.listRuns({ limit: 10 })).toEqual([]);
    expect(queue.getBaseSyncEvent(eventId(1))).toMatchObject({ status: "pending", attempts: 0 });

    blocked = false;
    await acquirer.tick();
    expect(signals.has(1)).toBe(true);
    release.get(1)?.({ outcome: "resolved", message: "pushed" });
    await acquirer.waitForBaseSyncs();
    expect(queue.getBaseSyncEvent(eventId(1))?.status).toBe("completed");
  });

  test("aborts the resolver and records neither a failure nor an attempt", async () => {
    const { acquirer, states, signals } = make({ own: [1] });
    await acquirer.tick();
    expect(signals.get(1)?.aborted).toBe(false);

    states.set(1, "closed");
    await acquirer.tick();

    expect(signals.get(1)?.aborted).toBe(true);
    await acquirer.waitForBaseSyncs();
    expectCancelled(1);
  });

  test("aborts only the closed PR's resolve", async () => {
    const { acquirer, states, signals, release } = make({ own: [1, 2] });
    await acquirer.tick();

    states.set(1, "closed");
    await acquirer.tick();

    expect(signals.get(1)?.aborted).toBe(true);
    expect(signals.get(2)?.aborted).toBe(false);
    release.get(2)?.({ outcome: "resolved", message: "pushed" });
    await acquirer.waitForBaseSyncs();
    expect(queue.getBaseSyncEvent(eventId(2))?.status).toBe("completed");
  });

  test("aborts when only the per-PR poll sees the closure", async () => {
    const { acquirer, states, fetchFailures, signals } = make({ own: [1] });
    await acquirer.tick();

    // The reconciliation fetch fails, so the poll loop's own fetch finds it.
    states.set(1, "closed");
    fetchFailures.add(1);
    await acquirer.tick();

    expect(signals.get(1)?.aborted).toBe(true);
    await acquirer.waitForBaseSyncs();
    expectCancelled(1);
  });

  test("aborts when another watcher recorded the closure", async () => {
    const { acquirer, signals } = make({ own: [1] });
    await acquirer.tick();

    workerState.markAgentPrClosed(REPO, 1, "merged");
    await acquirer.tick();

    expect(signals.get(1)?.aborted).toBe(true);
    await acquirer.waitForBaseSyncs();
    expectCancelled(1);
  });

  test("aborts a teammate PR's resolve once it leaves the open list", async () => {
    const { acquirer, states, signals } = make({ team: [7, 8] });
    await acquirer.tick();

    states.set(7, "closed");
    await acquirer.tick();

    expect(signals.get(7)?.aborted).toBe(true);
    expect(signals.get(8)?.aborted).toBe(false);
    states.set(8, "closed");
    await acquirer.tick();
    await acquirer.waitForBaseSyncs();
    expectCancelled(7);
  });

  test("aborts a teammate PR that was turned into a draft before it closed", async () => {
    const { acquirer, states, drafts, signals } = make({ team: [7] });
    await acquirer.tick();

    drafts.add(7);
    await acquirer.tick();
    expect(signals.get(7)?.aborted).toBe(false);

    states.set(7, "closed");
    await acquirer.tick();

    expect(signals.get(7)?.aborted).toBe(true);
    await acquirer.waitForBaseSyncs();
    expectCancelled(7);
  });

  test("aborts a closed teammate PR after its repo left team sync", async () => {
    const { acquirer, states, signals, teamRepos } = make({ team: [7, 8] });
    await acquirer.tick();

    teamRepos.length = 0;
    await acquirer.tick();
    expect(signals.get(7)?.aborted).toBe(false);

    states.set(7, "closed");
    await acquirer.tick();

    expect(signals.get(7)?.aborted).toBe(true);
    expect(signals.get(8)?.aborted).toBe(false);
    states.set(8, "closed");
    await acquirer.tick();
    await acquirer.waitForBaseSyncs();
    expectCancelled(7);
  });

  test("a merge that landed before the abort still completes the event", async () => {
    const { acquirer, states, release } = make({ own: [1] });
    await acquirer.tick();

    release.get(1)?.({ outcome: "resolved", message: "pushed" });
    states.set(1, "closed");
    await acquirer.tick();
    await acquirer.waitForBaseSyncs();

    expect(queue.getBaseSyncEvent(eventId(1))?.status).toBe("completed");
  });
});
