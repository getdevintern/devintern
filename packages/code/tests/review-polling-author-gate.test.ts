import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { ReviewPollingAcquirer } from "../src/lib/acquirers/review-polling";
import type { PolledComment, PolledReview } from "../src/lib/acquirers/review-polling";
import { AuthorGate } from "../src/lib/review/author-gate";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";

describe("AuthorGate", () => {
  test("looks each author up once and fails closed", async () => {
    let calls = 0;
    const gate = new AuthorGate(async (login) => {
      calls++;
      if (login === "flaky") throw new Error("503");
      return login === "maintainer";
    }, "acme/widgets#1");
    expect(await gate.verdict("maintainer")).toBe("authorized");
    expect(await gate.verdict("Maintainer")).toBe("authorized");
    expect(await gate.verdict("outsider")).toBe("denied");
    expect(await gate.verdict("flaky")).toBe("unknown");
    expect(await gate.isAuthorized("flaky")).toBe(false);
    expect(calls).toBe(3);
  });
});

describe("ReviewPollingAcquirer author gate", () => {
  let dbPath: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;

  beforeEach(() => {
    dbPath = join(tmpdir(), `rp-gate-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    workerState = new WorkerState(dbPath);
    queue = new WebhookQueue({ dbPath });
    workerState.recordAgentPr({ repo: "acme/widgets", prNumber: 42 });
  });

  afterEach(() => {
    workerState.close();
    queue.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
  });

  function setup(state: {
    reviews: PolledReview[];
    comments: PolledComment[];
    access: (login: string) => boolean | Error;
  }) {
    const addressed: string[] = [];
    const lookups: string[] = [];
    const acquirer = new ReviewPollingAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      github: {
        fetchPr: async () => ({ data: { state: "open" }, etag: "pr", notModified: false }),
        fetchReviews: async (_repo, _n, etag) =>
          etag === "rev"
            ? { data: null, etag, notModified: true }
            : { data: state.reviews, etag: "rev", notModified: false },
        fetchReviewCommentsSince: async () => state.comments,
        userHasPushAccess: async (_repo, login) => {
          lookups.push(login);
          const result = state.access(login);
          if (result instanceof Error) throw result;
          return result;
        },
      },
      addressPr: async (repo, n) => {
        addressed.push(`${repo}#${n}`);
        return true;
      },
    });
    return { acquirer, addressed, lookups };
  }

  const user = (login: string) => ({ login, type: "User" });
  const inline = (id: number, login: string): PolledComment => ({
    id,
    user: user(login),
    created_at: "2030-01-01T00:00:00Z",
  });

  test("an outsider's review and comments start no run, with one lookup per author", async () => {
    const { acquirer, addressed, lookups } = setup({
      reviews: [{ id: 1, state: "changes_requested", user: user("outsider") }],
      comments: Array.from({ length: 20 }, (_, i) => inline(100 + i, "outsider")),
      access: () => false,
    });
    await acquirer.tick();
    expect(addressed).toEqual([]);
    expect(lookups).toEqual(["outsider"]);
    // Ignored triggers are settled: no repeat on the next cycle.
    await acquirer.tick();
    expect(addressed).toEqual([]);
  });

  test("a ghost author (lookup resolves false after a 404) is settled: ETag and cursor advance", async () => {
    const sinceSeen: string[] = [];
    const etagsSeen: Array<string | undefined> = [];
    const acquirer = new ReviewPollingAcquirer({
      intervalSeconds: 60,
      workerState,
      queue,
      github: {
        fetchPr: async () => ({ data: { state: "open" }, etag: "pr", notModified: false }),
        fetchReviews: async (_repo, _n, etag) => {
          etagsSeen.push(etag ?? undefined);
          return etag === "rev"
            ? { data: null, etag, notModified: true }
            : {
                data: [{ id: 1, state: "changes_requested", user: user("ghost") }],
                etag: "rev",
                notModified: false,
              };
        },
        fetchReviewCommentsSince: async (_repo, _n, since) => {
          sinceSeen.push(String(since));
          return [inline(7, "ghost")];
        },
        userHasPushAccess: async () => false,
      },
      addressPr: async () => true,
    });
    await acquirer.tick();
    await acquirer.tick();
    expect(etagsSeen[1]).toBe("rev");
    expect(sinceSeen[1]).not.toBe(sinceSeen[0]);
  });

  test("an authorized reviewer's review triggers exactly one run", async () => {
    const { acquirer, addressed } = setup({
      reviews: [{ id: 1, state: "changes_requested", user: user("maintainer") }],
      comments: [inline(5, "maintainer")],
      access: (login) => login === "maintainer",
    });
    await acquirer.tick();
    expect(addressed).toEqual(["acme/widgets#42"]);
  });

  test("an authorized inline comment triggers a run alongside outsider comments", async () => {
    const { acquirer, addressed } = setup({
      reviews: [],
      comments: [inline(1, "outsider"), inline(2, "maintainer")],
      access: (login) => login === "maintainer",
    });
    await acquirer.tick();
    expect(addressed).toEqual(["acme/widgets#42"]);
  });

  test("a failed lookup fails closed and the trigger is evaluated again next cycle", async () => {
    let failing = true;
    const { acquirer, addressed } = setup({
      reviews: [{ id: 1, state: "changes_requested", user: user("maintainer") }],
      comments: [],
      access: () => (failing ? new Error("GitHub 503") : true),
    });
    await acquirer.tick();
    expect(addressed).toEqual([]);
    failing = false;
    await acquirer.tick();
    expect(addressed).toEqual(["acme/widgets#42"]);
  });
});
