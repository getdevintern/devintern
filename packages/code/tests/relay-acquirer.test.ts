import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { RelayAcquirer } from "../src/lib/relay/acquirer";
import type { RelayEnvelope, RelayHandlers } from "../src/lib/relay/acquirer";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";
import { PermanentWebhookError } from "../src/lib/webhook/webhook-errors";

const RELAY_URL = "http://relay.test";

interface HandlerLog {
  addressed: [string, number][];
  comments: [string, number, number][];
  tasks: Array<[string, string, string?]>;
  codeHosts: RelayEnvelope[];
}

function envelope(overrides: Partial<RelayEnvelope>): RelayEnvelope {
  return {
    seq: 1,
    source: "github",
    eventType: "pr.review_submitted",
    repo: "acme/webapp",
    ref: { pr: 1 },
    deliveryId: crypto.randomUUID(),
    ts: new Date().toISOString(),
    ...overrides,
  };
}

describe("RelayAcquirer", () => {
  let dir: string;
  let dbPath: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;
  let log: HandlerLog;

  beforeEach(() => {
    dir = join(tmpdir(), `relay-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    dbPath = join(dir, "queue.db");
    workerState = new WorkerState(dbPath);
    queue = new WebhookQueue({ dbPath });
    log = { addressed: [], comments: [], tasks: [], codeHosts: [] };
  });

  afterEach(() => {
    workerState.close();
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Build an acquirer whose fetch returns scripted responses in sequence. */
  function makeAcquirer(
    responses: Array<{ status?: number; events?: RelayEnvelope[]; cursor?: number } | Error>,
    options: {
      agentPrs?: [string, number][];
      evaluateTask?: RelayHandlers["evaluateTask"];
      addressPr?: RelayHandlers["addressPr"];
      handlePrComment?: RelayHandlers["handlePrComment"];
      handlePrReview?: RelayHandlers["handlePrReview"];
      /** Override the shared queue (e.g. a lower retry ceiling for a test). */
      queue?: WebhookQueue;
    } = {},
  ): { acquirer: RelayAcquirer; requests: string[]; authHeaders: string[] } {
    const requests: string[] = [];
    const authHeaders: string[] = [];
    const deliveryQueue = options.queue ?? queue;
    let call = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(String(input));
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (auth) {
        authHeaders.push(auth);
      }
      if (call < responses.length) {
        const scripted = responses[call++];
        if (scripted instanceof Error) {
          throw scripted;
        }
        return new Response(
          JSON.stringify({
            events: scripted.events ?? [],
            cursor: scripted.cursor ?? 0,
          }),
          { status: scripted.status ?? 200 },
        );
      }
      // Past the script: park like a real long poll until aborted.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }) as typeof fetch;

    const agentPrs = options.agentPrs ?? [];
    const acquirer = new RelayAcquirer({
      relayUrl: RELAY_URL,
      relayToken: "drt_test_token",
      workerState,
      queue: deliveryQueue,
      fetchImpl,
      isAgentPr: (repo, pr) => agentPrs.some(([r, n]) => r === repo && n === pr),
      handlers: {
        addressPr:
          options.addressPr ??
          (async (repo, pr) => {
            log.addressed.push([repo, pr]);
            return true;
          }),
        handlePrComment:
          options.handlePrComment ??
          (async (repo, pr, commentId) => {
            log.comments.push([repo, pr, commentId]);
            return true;
          }),
        ...(options.handlePrReview ? { handlePrReview: options.handlePrReview } : {}),
        evaluateTask:
          options.evaluateTask ??
          (async (taskKey, trackerSource, team) => {
            log.tasks.push([taskKey, trackerSource, team]);
          }),
        reconcileCodeHost: async (event) => {
          log.codeHosts.push(event);
        },
      },
    });
    return { acquirer, requests, authHeaders };
  }

  async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!condition()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error("condition not met in time");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  test("dispatches envelope types to the right handlers and persists the cursor", async () => {
    const events: RelayEnvelope[] = [
      envelope({ seq: 1, eventType: "pr.review_submitted", ref: { pr: 5 }, deliveryId: "a" }),
      envelope({
        seq: 2,
        eventType: "pr.comment_created",
        ref: { pr: 6, commentId: 99 },
        deliveryId: "b",
      }),
      envelope({
        seq: 3,
        eventType: "task.changed",
        source: "jira",
        team: "platform",
        repo: undefined,
        ref: { task: "PROJ-7" },
        deliveryId: "c",
      }),
    ];
    const { acquirer, requests, authHeaders } = makeAcquirer(
      [{ events, cursor: 3 }, { events: [] }],
      {
        agentPrs: [["acme/webapp", 5]],
      },
    );

    acquirer.start();
    await waitFor(() => log.tasks.length === 1);
    await acquirer.stop();

    expect(log.addressed).toEqual([["acme/webapp", 5]]);
    expect(log.comments).toEqual([["acme/webapp", 6, 99]]);
    expect(log.tasks).toEqual([["PROJ-7", "jira", "platform"]]);
    expect(queue.hasProcessed("relay", "jira:platform:c")).toBe(true);
    expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue).toBe("3");
    expect(requests[0]).toContain("cursor=0");
    expect(authHeaders[0]).toBe("Bearer drt_test_token");
  });

  test("reviews on non-agent PRs are ignored; duplicates are deduped", async () => {
    const review = envelope({ seq: 1, ref: { pr: 8 }, deliveryId: "dup" });
    const { acquirer } = makeAcquirer([
      { events: [review], cursor: 1 },
      { events: [{ ...review, seq: 2 }], cursor: 2 },
      { events: [] },
    ]);

    acquirer.start();
    await waitFor(() => (workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue ?? "0") === "2");
    await acquirer.stop();

    // Not an agent PR → never addressed; second delivery deduped either way.
    expect(log.addressed.length).toBe(0);
    expect(queue.hasProcessed("relay", "github:dup")).toBe(true);
  });

  test("a replayed envelope does not start a second run", async () => {
    // A relay rewinds and re-sends withheld events, possibly long after the
    // first delivery, with `repoPrivate` and fields this worker does not know.
    const review = { ...envelope({ seq: 4, ref: { pr: 5 }, deliveryId: "replayed" }) };
    const replay = { ...review, repoPrivate: false, somethingNew: true } as RelayEnvelope;
    const cursor = () => workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue;
    const first = makeAcquirer([{ events: [review], cursor: 4 }], {
      agentPrs: [["acme/webapp", 5]],
    });
    first.acquirer.start();
    await waitFor(() => cursor() === "4");
    await first.acquirer.stop();

    const second = makeAcquirer(
      [
        { events: [replay], cursor: 4 },
        { events: [{ ...replay, seq: 9 }], cursor: 9 },
      ],
      { agentPrs: [["acme/webapp", 5]] },
    );
    second.acquirer.start();
    await waitFor(() => cursor() === "9");
    await second.acquirer.stop();

    expect(log.addressed).toEqual([["acme/webapp", 5]]);
  });

  test("reviews on non-agent PRs go to the mention review handler, not addressPr", async () => {
    const reviews: Array<[string, number, string]> = [];
    const ts = "2026-11-26T10:00:00Z";
    const { acquirer } = makeAcquirer(
      [
        {
          events: [
            envelope({ seq: 1, ref: { pr: 47 }, deliveryId: "human-review", ts }),
            envelope({ seq: 2, ref: { pr: 5 }, deliveryId: "agent-review" }),
          ],
          cursor: 2,
        },
        { events: [] },
      ],
      {
        agentPrs: [["acme/webapp", 5]],
        handlePrReview: async (repo, pr, submittedAt) => {
          reviews.push([repo, pr, submittedAt]);
          return true;
        },
      },
    );

    acquirer.start();
    await waitFor(() => (workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue ?? "0") === "2");
    await acquirer.stop();

    expect(reviews).toEqual([["acme/webapp", 47, ts]]);
    // Agent PRs keep the regular review path.
    expect(log.addressed).toEqual([["acme/webapp", 5]]);
  });

  test("a deferred mention review stays retryable and holds the cursor", async () => {
    let calls = 0;
    const review = envelope({ seq: 1, ref: { pr: 47 }, deliveryId: "deferred-review" });
    const { acquirer } = makeAcquirer([{ events: [review], cursor: 1 }], {
      handlePrReview: async () => {
        calls++;
        return "deferred";
      },
    });

    acquirer.start();
    try {
      await waitFor(() => calls === 1);
    } finally {
      await acquirer.stop();
    }
    expect(queue.hasProcessed("relay", "github:deferred-review")).toBe(false);
    expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue ?? "0").toBe("0");
  });

  test("dispatches valid provider-neutral v2 code-host hints", async () => {
    const event = envelope({
      version: 2,
      seq: 1,
      source: "gitlab",
      eventType: "change.feedback",
      repo: undefined,
      codeHost: {
        provider: "gitlab",
        instanceUrl: "https://gitlab.example.com",
        projectId: "42",
        projectPath: "platform/widgets",
      },
      ref: { change: 17, branch: "feature/a", headSha: "abc123" },
      deliveryId: "webhook-id:delivery-1",
    });
    const { acquirer } = makeAcquirer([{ events: [event], cursor: 1 }, { events: [] }]);

    acquirer.start();
    await waitFor(() => log.codeHosts.length === 1);
    await acquirer.stop();

    expect(log.codeHosts[0]).toEqual(event);
  });

  test("ignores malformed or provider-mismatched v2 code-host hints", async () => {
    const identity = {
      provider: "gitlab" as const,
      instanceUrl: "https://gitlab.example.com",
      projectId: "42",
      projectPath: "platform/widgets",
    };
    const events = [
      envelope({
        seq: 1,
        source: "gitlab",
        eventType: "change.changed",
        codeHost: identity,
        ref: { change: 17 },
      }),
      envelope({
        version: 2,
        seq: 2,
        source: "github",
        eventType: "change.changed",
        codeHost: identity,
        ref: { change: 17 },
      }),
      envelope({
        version: 2,
        seq: 3,
        source: "gitlab",
        eventType: "ci.changed",
        codeHost: identity,
        ref: {},
      }),
    ];
    const { acquirer } = makeAcquirer([{ events, cursor: 3 }, { events: [] }]);
    acquirer.start();
    await waitFor(() => (workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue ?? "0") === "3");
    await acquirer.stop();
    expect(log.codeHosts).toEqual([]);
  });

  test("resumes from the persisted cursor", async () => {
    workerState.setCursor(`relay:${RELAY_URL}`, "41");
    const { acquirer, requests } = makeAcquirer([{ events: [] }]);
    acquirer.start();
    await waitFor(() => requests.length >= 1);
    await acquirer.stop();
    expect(requests[0]).toContain("cursor=41");
  });

  test("reports successful polls for fallback suppression", async () => {
    let successes = 0;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (successes === 0) {
        return new Response(JSON.stringify({ events: [], cursor: 0 }), { status: 200 });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }) as typeof fetch;
    const acquirer = new RelayAcquirer({
      relayUrl: RELAY_URL,
      relayToken: "drt_test_token",
      workerState,
      queue,
      fetchImpl,
      isAgentPr: () => false,
      handlers: {
        addressPr: async () => false,
        handlePrComment: async () => "skipped",
        evaluateTask: async () => {},
      },
      onPollSuccess: () => {
        successes++;
      },
    });

    acquirer.start();
    await waitFor(() => successes === 1);
    await acquirer.stop();
    expect(successes).toBe(1);
  });

  test("errors back off and the loop recovers", async () => {
    const { acquirer, requests } = makeAcquirer(
      [
        new Error("connection refused"),
        { events: [envelope({ seq: 1, ref: { pr: 5 }, deliveryId: "after-error" })], cursor: 1 },
        { events: [] },
      ],
      { agentPrs: [["acme/webapp", 5]] },
    );

    acquirer.start();
    // Backoff is 5s; stop early and verify no crash + first request made.
    await waitFor(() => requests.length >= 1);
    await acquirer.stop();
    expect(requests.length).toBe(1);
    expect(log.addressed.length).toBe(0);
  });

  test("transient handler failures are not acked and retry on redelivery", async () => {
    const flaky = envelope({
      seq: 1,
      eventType: "task.changed",
      source: "jira",
      ref: { task: "FLAKY-1" },
      deliveryId: "flaky",
    });
    let attempts = 0;
    const evaluateTask: RelayHandlers["evaluateTask"] = async (taskKey, trackerSource) => {
      attempts++;
      if (attempts === 1) {
        throw new Error("upstream unavailable (503)");
      }
      log.tasks.push([taskKey, trackerSource]);
    };

    const { acquirer } = makeAcquirer([{ events: [flaky], cursor: 1 }], { evaluateTask });
    acquirer.start();
    await waitFor(() => attempts === 1);
    // Transient → not recorded handled, cursor not advanced.
    expect(queue.hasProcessed("relay", "jira:flaky")).toBe(false);
    expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue ?? "0").toBe("0");
    await acquirer.stop();

    // The relay redelivers; the released claim lets the retry run.
    const { acquirer: retry } = makeAcquirer([{ events: [flaky], cursor: 1 }, { events: [] }], {
      evaluateTask,
    });
    retry.start();
    await waitFor(() => log.tasks.length === 1);
    await retry.stop();

    expect(log.tasks).toEqual([["FLAKY-1", "jira"]]);
    expect(queue.hasProcessed("relay", "jira:flaky")).toBe(true);
    expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue).toBe("1");
  });

  test("a review run that fails is acknowledged and later envelopes still dispatch", async () => {
    const review = envelope({ seq: 1, ref: { pr: 5 }, deliveryId: "failed-review" });
    const following = envelope({
      seq: 2,
      eventType: "task.changed",
      source: "jira",
      ref: { task: "NEXT-1" },
      deliveryId: "after-failed-review",
    });
    let attempts = 0;
    // Mirrors the no-credentials wiring in fleet-event-acquirers.ts: when the
    // relay has no GitHub credentials it logs and returns false (it does not
    // throw), so this outcome must be acknowledged rather than escape dispatch.
    const addressPr: RelayHandlers["addressPr"] = async (repo, pr) => {
      attempts++;
      log.addressed.push([repo, pr]);
      return false;
    };
    const { acquirer } = makeAcquirer([{ events: [review, following], cursor: 2 }], {
      agentPrs: [["acme/webapp", 5]],
      addressPr,
    });

    acquirer.start();
    try {
      await waitFor(() => log.tasks.length === 1);
    } finally {
      await acquirer.stop();
    }

    // The run was attempted once. A false outcome is terminal for its
    // delivery: the run reported its own error (or there were no credentials
    // to run it), and redelivering it would re-run the whole review on every
    // backoff cycle while pinning the cursor.
    expect(attempts).toBe(1);
    expect(log.addressed).toEqual([["acme/webapp", 5]]);
    expect(queue.hasProcessed("relay", "github:failed-review")).toBe(true);
    expect(queue.isInFlight("relay", "github:failed-review")).toBe(false);
    // Later envelopes are no longer blocked behind the failed one.
    expect(log.tasks).toEqual([["NEXT-1", "jira"]]);
    expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue).toBe("2");
  });

  test("an interrupted review run stays retryable and holds the cursor", async () => {
    const review = envelope({ seq: 1, ref: { pr: 5 }, deliveryId: "interrupted-review" });
    const following = envelope({
      seq: 2,
      eventType: "task.changed",
      source: "jira",
      ref: { task: "NEXT-1" },
      deliveryId: "after-interrupted-review",
    });
    let attempts = 0;
    const addressPr: RelayHandlers["addressPr"] = async (repo, pr) => {
      attempts++;
      log.addressed.push([repo, pr]);
      return "interrupted";
    };
    const { acquirer } = makeAcquirer([{ events: [review, following], cursor: 2 }], {
      agentPrs: [["acme/webapp", 5]],
      addressPr,
    });

    acquirer.start();
    try {
      await waitFor(() => attempts === 1 && log.tasks.length === 1);
    } finally {
      await acquirer.stop();
    }

    // A shutdown drain stopped the run; its outcome is unknown, so the
    // delivery must not be recorded handled and the cursor must not advance
    // past it, even though the envelope after it already ran.
    expect(queue.hasProcessed("relay", "github:interrupted-review")).toBe(false);
    expect(queue.isInFlight("relay", "github:interrupted-review")).toBe(false);
    expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue ?? "0").toBe("0");
    expect(log.tasks).toEqual([["NEXT-1", "jira"]]);

    // The relay redelivers after restart: the review retries and the already
    // handled envelope after it is skipped.
    const { acquirer: retry } = makeAcquirer([{ events: [review, following], cursor: 2 }], {
      agentPrs: [["acme/webapp", 5]],
    });
    retry.start();
    try {
      await waitFor(() => workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue === "2");
    } finally {
      await retry.stop();
    }
    expect(queue.hasProcessed("relay", "github:interrupted-review")).toBe(true);
    expect(log.addressed).toEqual([
      ["acme/webapp", 5],
      ["acme/webapp", 5],
    ]);
    expect(log.tasks).toEqual([["NEXT-1", "jira"]]);
  });

  for (const outcome of ["interrupted", "deferred"] as const) {
    test(`an ${outcome} mention run stays retryable and holds the cursor`, async () => {
      const mention = envelope({
        seq: 1,
        eventType: "pr.comment_created",
        ref: { pr: 5, commentId: 77 },
        deliveryId: `${outcome}-mention`,
      });
      let calls = 0;
      const { acquirer } = makeAcquirer([{ events: [mention], cursor: 1 }], {
        handlePrComment: async () => {
          calls++;
          return outcome;
        },
      });

      acquirer.start();
      try {
        await waitFor(() => calls === 1);
      } finally {
        await acquirer.stop();
      }

      expect(queue.hasProcessed("relay", `github:${outcome}-mention`)).toBe(false);
      expect(queue.isInFlight("relay", `github:${outcome}-mention`)).toBe(false);
      expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue ?? "0").toBe("0");
      // Neither outcome spends a transient-retry attempt.
      expect(queue.beginRelayDeliveryAttempt(`github:${outcome}-mention`, "probe")).toBe(1);
    });
  }

  test("a skipped mention is acknowledged", async () => {
    const mention = envelope({
      seq: 1,
      eventType: "pr.comment_created",
      ref: { pr: 5, commentId: 78 },
      deliveryId: "skipped-mention",
    });
    let calls = 0;
    const { acquirer } = makeAcquirer([{ events: [mention], cursor: 1 }], {
      handlePrComment: async () => {
        calls++;
        return "skipped";
      },
    });

    acquirer.start();
    try {
      await waitFor(() => workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue === "1");
    } finally {
      await acquirer.stop();
    }
    expect(calls).toBe(1);
    expect(queue.hasProcessed("relay", "github:skipped-mention")).toBe(true);
  });

  test("a transiently failing delivery is acknowledged once its attempt budget is spent", async () => {
    const review = envelope({ seq: 1, ref: { pr: 5 }, deliveryId: "capped-review" });
    const following = envelope({
      seq: 2,
      eventType: "task.changed",
      source: "jira",
      ref: { task: "NEXT-1" },
      deliveryId: "after-capped-review",
    });
    let attempts = 0;
    const addressPr: RelayHandlers["addressPr"] = async () => {
      attempts++;
      throw new Error("upstream unavailable (503)");
    };
    const cappedQueue = new WebhookQueue({ dbPath: join(dir, "capped.db"), maxRetries: 2 });
    try {
      const first = makeAcquirer([{ events: [review, following], cursor: 2 }], {
        agentPrs: [["acme/webapp", 5]],
        addressPr,
        queue: cappedQueue,
      });
      first.acquirer.start();
      try {
        await waitFor(() => attempts === 1 && log.tasks.length === 1);
      } finally {
        await first.acquirer.stop();
      }
      // First failure is retryable: the delivery is not handled and the
      // cursor holds before it. The following envelope is not blocked.
      expect(cappedQueue.hasProcessed("relay", "github:capped-review")).toBe(false);
      expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue ?? "0").toBe("0");
      expect(log.tasks).toEqual([["NEXT-1", "jira"]]);

      const second = makeAcquirer([{ events: [review, following], cursor: 2 }], {
        agentPrs: [["acme/webapp", 5]],
        addressPr,
        queue: cappedQueue,
      });
      second.acquirer.start();
      try {
        await waitFor(() => workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue === "2");
      } finally {
        await second.acquirer.stop();
      }
      // Second failure exhausts the budget: acknowledge it so it stops
      // pinning the cursor; the handled envelope after it is not rerun.
      expect(attempts).toBe(2);
      expect(cappedQueue.hasProcessed("relay", "github:capped-review")).toBe(true);
      expect(log.tasks).toEqual([["NEXT-1", "jira"]]);
      expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue).toBe("2");
    } finally {
      cappedQueue.close();
    }
  });

  for (const outcome of ["deferred", "rate-limit"] as const) {
    test(`review outcome ${outcome} stays retryable without blocking later envelopes`, async () => {
      const review = envelope({ ref: { pr: 5 }, deliveryId: "retry-review" });
      const following = envelope({
        seq: 2,
        eventType: "task.changed",
        source: "jira",
        ref: { task: "NEXT-1" },
        deliveryId: "following",
      });
      let attempts = 0;
      const addressPr: RelayHandlers["addressPr"] = async () => {
        attempts++;
        if (attempts > 1) return true;
        if (outcome === "rate-limit") {
          throw new Error("GitHub API error (403): API rate limit exceeded");
        }
        return outcome;
      };
      const options = { agentPrs: [["acme/webapp", 5]] as [string, number][], addressPr };
      const { acquirer } = makeAcquirer([{ events: [review, following], cursor: 2 }], options);
      acquirer.start();
      try {
        await waitFor(() => attempts === 1 && log.tasks.length === 1);
      } finally {
        await acquirer.stop();
      }
      expect(queue.hasProcessed("relay", "github:retry-review")).toBe(false);
      expect(queue.isInFlight("relay", "github:retry-review")).toBe(false);
      expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue ?? "0").toBe("0");
      expect(log.tasks).toEqual([["NEXT-1", "jira"]]);

      const { acquirer: retry, requests } = makeAcquirer(
        [{ events: [review, following], cursor: 2 }],
        options,
      );
      retry.start();
      try {
        await waitFor(() => workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue === "2");
      } finally {
        await retry.stop();
      }
      expect(new URL(requests[0]).searchParams.get("cursor")).toBe("0");
      expect(log.tasks).toEqual([["NEXT-1", "jira"]]);
      expect(attempts).toBe(2);
      expect(queue.hasProcessed("relay", "github:retry-review")).toBe(true);
      expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue).toBe("2");
    });
  }

  test("an in-flight delivery holds the cursor without releasing another run's claim", async () => {
    const review = envelope({ ref: { pr: 5 }, deliveryId: "running" });
    queue.beginDelivery("relay", "github:running");
    const { acquirer, requests } = makeAcquirer([{ events: [review], cursor: 1 }], {
      agentPrs: [["acme/webapp", 5]],
    });
    acquirer.start();
    try {
      await waitFor(() => requests.length >= 2);
    } finally {
      await acquirer.stop();
    }
    expect(log.addressed).toEqual([]);
    expect(queue.hasProcessed("relay", "github:running")).toBe(false);
    expect(queue.isInFlight("relay", "github:running")).toBe(true);
    expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue ?? "0").toBe("0");

    queue.completeDelivery("relay", "github:running");
    const { acquirer: retry } = makeAcquirer([{ events: [review], cursor: 1 }]);
    retry.start();
    try {
      await waitFor(() => workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue === "1");
    } finally {
      await retry.stop();
    }
    expect(log.addressed).toEqual([]);
  });

  test("a long run on one PR does not hold a mention on another PR", async () => {
    let releaseSlow: () => void = () => {};
    const slowRun = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const started: number[] = [];
    const finished: number[] = [];
    const { acquirer } = makeAcquirer(
      [
        {
          events: [
            envelope({
              seq: 1,
              eventType: "pr.comment_created",
              ref: { pr: 797, commentId: 1 },
              deliveryId: "slow",
            }),
          ],
          cursor: 1,
        },
        {
          events: [
            envelope({
              seq: 2,
              eventType: "pr.comment_created",
              ref: { pr: 670, commentId: 2 },
              deliveryId: "fast",
            }),
          ],
          cursor: 2,
        },
      ],
      {
        handlePrComment: async (_repo, pr) => {
          started.push(pr);
          if (pr === 797) await slowRun;
          finished.push(pr);
          return true;
        },
      },
    );

    acquirer.start();
    try {
      await waitFor(() => finished.includes(670));
      expect(started).toEqual([797, 670]);
      // The slow envelope came first, so the cursor waits for it.
      expect(queue.hasProcessed("relay", "github:fast")).toBe(true);
      expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue ?? "0").toBe("0");

      releaseSlow();
      await waitFor(() => workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue === "2");
    } finally {
      releaseSlow();
      await acquirer.stop();
    }
    expect(finished).toEqual([670, 797]);
  });

  test("envelopes about the same PR run one after another in arrival order", async () => {
    let releaseFirst: () => void = () => {};
    const firstRun = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const events: string[] = [];
    const { acquirer } = makeAcquirer(
      [
        {
          events: [
            envelope({
              seq: 1,
              eventType: "pr.comment_created",
              ref: { pr: 5, commentId: 1 },
              deliveryId: "first",
            }),
            envelope({
              seq: 2,
              eventType: "pr.comment_created",
              ref: { pr: 5, commentId: 2 },
              deliveryId: "second",
            }),
          ],
          cursor: 2,
        },
      ],
      {
        handlePrComment: async (_repo, _pr, commentId) => {
          events.push(`start:${commentId}`);
          if (commentId === 1) await firstRun;
          events.push(`end:${commentId}`);
          return true;
        },
      },
    );

    acquirer.start();
    try {
      await waitFor(() => events.length === 1);
      // Give the second envelope a chance to (wrongly) start.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(events).toEqual(["start:1"]);
      releaseFirst();
      await waitFor(() => workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue === "2");
    } finally {
      releaseFirst();
      await acquirer.stop();
    }
    expect(events).toEqual(["start:1", "end:1", "start:2", "end:2"]);
  });

  test("permanent handler failures are acked and the loop continues", async () => {
    const gone = envelope({
      seq: 1,
      eventType: "task.changed",
      source: "jira",
      ref: { task: "GONE-1" },
      deliveryId: "gone",
    });
    const following = envelope({
      seq: 2,
      eventType: "task.changed",
      source: "jira",
      ref: { task: "OK-2" },
      deliveryId: "ok",
    });
    const { acquirer } = makeAcquirer([{ events: [gone, following], cursor: 2 }, { events: [] }], {
      evaluateTask: async (taskKey, trackerSource) => {
        if (taskKey === "GONE-1") {
          throw new PermanentWebhookError("issue was deleted", { status: 404 });
        }
        log.tasks.push([taskKey, trackerSource]);
      },
    });

    acquirer.start();
    await waitFor(() => log.tasks.length === 1);
    await acquirer.stop();

    expect(log.tasks).toEqual([["OK-2", "jira"]]);
    // The permanent failure is recorded, not retried, and the loop moves on.
    expect(queue.hasProcessed("relay", "jira:gone")).toBe(true);
    expect(queue.hasProcessed("relay", "jira:ok")).toBe(true);
    expect(workerState.getCursor(`relay:${RELAY_URL}`)?.cursorValue).toBe("2");
  });
});
