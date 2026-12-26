import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import {
  MentionSweepAcquirer,
  botMentionAliases,
  botMentionCandidates,
  extractPrNumber,
  mentionsBot,
} from "../src/lib/acquirers/mention-sweep";
import { FEEDBACK_REPLY_MARKER } from "../src/lib/review/feedback-outcomes";
import type { SweptComment, SweptPrInfo } from "../src/lib/acquirers/mention-sweep";
import type { TaskExecutionResult } from "../src/lib/acquirers/task-polling";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";
import { createFleetMentionHandler } from "../src/lib/workspace/fleet-events";
import type { FleetEventDeps } from "../src/lib/workspace/fleet-events";

describe("mentionsBot", () => {
  test("matches the full bot login", () => {
    expect(mentionsBot("hey @devintern[bot] fix this", "devintern[bot]")).toBe(true);
  });

  test("matches the bare name without the [bot] suffix", () => {
    expect(mentionsBot("hey @devintern fix this", "devintern[bot]")).toBe(true);
  });

  test("is case-insensitive", () => {
    expect(mentionsBot("@DevIntern please", "devintern[bot]")).toBe(true);
  });

  test("does not match other mentions or empty bodies", () => {
    expect(mentionsBot("@someoneelse fix this", "devintern[bot]")).toBe(false);
    expect(mentionsBot(null, "devintern[bot]")).toBe(false);
  });
});

describe("bot mention aliases", () => {
  const ALIAS_ENV = "GITHUB_BOT_ALIASES";
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[ALIAS_ENV];
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env[ALIAS_ENV];
    } else {
      process.env[ALIAS_ENV] = saved;
    }
  });

  test("parses a comma-separated list and ignores blanks", () => {
    process.env[ALIAS_ENV] = "devintern-ai, devintern-internal [bot] ,,";
    expect(botMentionAliases()).toEqual(["devintern-ai", "devintern-internal [bot]"]);
  });

  test("returns empty without the env var", () => {
    delete process.env[ALIAS_ENV];
    expect(botMentionAliases()).toEqual([]);
  });

  test("candidates dedupe the resolved login with aliases", () => {
    process.env[ALIAS_ENV] = "devintern-ai,devintern[bot]";
    expect(botMentionCandidates("devintern[bot]")).toEqual(["devintern[bot]", "devintern-ai"]);
    expect(botMentionCandidates(null)).toEqual(["devintern-ai", "devintern[bot]"]);
  });

  test("aliases make the sweep work without resolvable App auth", async () => {
    process.env[ALIAS_ENV] = "devintern-ai";
    const dbPath = join(
      tmpdir(),
      `ms-alias-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
    );
    const workerState = new WorkerState(dbPath);
    const queue = new WebhookQueue({ dbPath });
    const handled: Array<{ id: number; prNumber: number }> = [];
    const acquirer = new MentionSweepAcquirer({
      repo: "acme/widgets",
      intervalSeconds: 60,
      workerState,
      queue,
      github: {
        fetchIssueCommentsSince: async () => [
          {
            id: 7,
            body: "@devintern-ai relying on local envs is fragile",
            user: { login: "reviewer", type: "User" },
            created_at: new Date(Date.now() + 60_000).toISOString(),
            html_url: "https://github.com/acme/widgets/pull/5#issuecomment-7",
            issue_url: "https://api.github.com/repos/acme/widgets/issues/5",
          },
        ],
        fetchReviewCommentsSince: async () => [],
        getBotUsername: async () => null, // no App credentials locally
        getPr: async (prNumber) => ({ number: prNumber, state: "open" }),
        postComment: async () => {},
      },
      handleMention: async (c, prNumber) => {
        handled.push({ id: c.id, prNumber });
        return true;
      },
    });

    try {
      await acquirer.tick();
      expect(handled).toEqual([{ id: 7, prNumber: 5 }]);
    } finally {
      workerState.close();
      queue.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${dbPath}${suffix}`, { force: true });
      }
    }
  });
});

describe("extractPrNumber", () => {
  const base: Omit<SweptComment, "issue_url" | "pull_request_url"> = {
    id: 1,
    body: "x",
    user: { login: "u", type: "User" },
    created_at: "2026-07-03T10:00:00Z",
    html_url: "",
  };

  test("resolves from pull_request_url", () => {
    expect(
      extractPrNumber({
        ...base,
        pull_request_url: "https://api.github.com/repos/acme/widgets/pulls/17",
      }),
    ).toBe(17);
  });

  test("resolves from issue_url", () => {
    expect(
      extractPrNumber({
        ...base,
        issue_url: "https://api.github.com/repos/acme/widgets/issues/23",
      }),
    ).toBe(23);
  });

  test("returns null without a URL", () => {
    expect(extractPrNumber({ ...base })).toBeNull();
  });
});

describe("MentionSweepAcquirer", () => {
  let dbPath: string;
  let workerState: WorkerState;
  let queue: WebhookQueue;

  beforeEach(() => {
    dbPath = join(tmpdir(), `ms-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
    workerState = new WorkerState(dbPath);
    queue = new WebhookQueue({ dbPath });
  });

  afterEach(() => {
    workerState.close();
    queue.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });

  function comment(overrides: Partial<SweptComment>): SweptComment {
    return {
      id: 1,
      body: "@devintern fix this",
      user: { login: "reviewer", type: "User" },
      created_at: new Date(Date.now() + 60_000).toISOString(), // after initial cursor
      html_url: "https://github.com/acme/widgets/pull/5#issuecomment-1",
      issue_url: "https://api.github.com/repos/acme/widgets/issues/5",
      ...overrides,
    };
  }

  function makeAcquirer(options: {
    issueComments?: SweptComment[];
    reviewComments?: SweptComment[];
    botName?: string | null;
    pr?: Partial<SweptPrInfo>;
    shouldPollFeedback?: () => boolean;
    isHeld?: () => boolean;
    feedbackFallbackIntervalSeconds?: number;
    /** Per-call handler behavior; defaults to a settled successful run. */
    outcome?: (call: number, c: SweptComment) => TaskExecutionResult | Error;
    feedbackMaxAttempts?: number;
    /** Logins with write access; defaults to everyone. */
    writers?: string[];
  }) {
    const handled: Array<{ id: number; prNumber: number }> = [];
    const posted: string[] = [];
    const fetched: string[] = [];
    const acquirer = new MentionSweepAcquirer({
      repo: "acme/widgets",
      intervalSeconds: 60,
      shouldPollFeedback: options.shouldPollFeedback,
      isHeld: options.isHeld,
      feedbackFallbackIntervalSeconds: options.feedbackFallbackIntervalSeconds,
      workerState,
      queue,
      github: {
        fetchIssueCommentsSince: async (since) => {
          fetched.push(since);
          return options.issueComments ?? [];
        },
        fetchReviewCommentsSince: async (since) => {
          fetched.push(since);
          return options.reviewComments ?? [];
        },
        getBotUsername: async () =>
          options.botName === undefined ? "devintern[bot]" : options.botName,
        getPr: async (prNumber) => ({
          number: prNumber,
          state: "open",
          headRepoFullName: "acme/widgets",
          ...options.pr,
        }),
        postComment: async (_n, body) => {
          posted.push(body);
        },
        userHasPushAccess: async (login) => options.writers?.includes(login) ?? true,
      },
      handleMention: async (c, prNumber) => {
        handled.push({ id: c.id, prNumber });
        const result = options.outcome?.(handled.length, c) ?? true;
        if (result instanceof Error) throw result;
        return result;
      },
      feedbackMaxAttempts: options.feedbackMaxAttempts,
    });
    return { acquirer, handled, posted, fetched };
  }

  test("a mention on a PR is handled once and deduped on later ticks", async () => {
    const { acquirer, handled } = makeAcquirer({ issueComments: [comment({})] });

    await acquirer.tick();
    await acquirer.tick();
    expect(handled).toEqual([{ id: 1, prNumber: 5 }]);
  });

  test("healthy relay suppresses mention polling between safety sweeps", async () => {
    const { acquirer, handled } = makeAcquirer({
      issueComments: [comment({})],
      shouldPollFeedback: () => false,
    });

    await acquirer.tick();
    expect(handled).toEqual([]);
  });

  test("a held repository is not fetched and keeps its cursor", async () => {
    let held = true;
    const cursor = "github:mention:issuecomments:acme/widgets";
    workerState.setCursor(cursor, "2026-07-01T00:00:00.000Z");
    const { acquirer, handled, fetched } = makeAcquirer({
      issueComments: [comment({})],
      isHeld: () => held,
    });

    await acquirer.tick();
    expect(fetched).toEqual([]);
    expect(handled).toEqual([]);
    expect(workerState.getCursor(cursor)?.cursorValue).toBe("2026-07-01T00:00:00.000Z");

    held = false;
    await acquirer.tick();
    expect(fetched[0]).toBe("2026-07-01T00:00:00.000Z");
    expect(handled).toEqual([{ id: 1, prNumber: 5 }]);
  });

  test("periodic fallback still sweeps mentions while relay is healthy", async () => {
    const { acquirer, handled } = makeAcquirer({
      issueComments: [comment({})],
      shouldPollFeedback: () => false,
      feedbackFallbackIntervalSeconds: 0,
    });

    await acquirer.tick();
    expect(handled).toEqual([{ id: 1, prNumber: 5 }]);
  });

  test("comments without a mention or from bots are ignored", async () => {
    const { acquirer, handled } = makeAcquirer({
      issueComments: [
        comment({ id: 1, body: "no mention here" }),
        comment({ id: 2, user: { login: "devintern[bot]", type: "Bot" } }),
      ],
    });

    await acquirer.tick();
    expect(handled).toEqual([]);
  });

  test("the worker's own replies are ignored, even when they mention the bot", async () => {
    const body = `> @devintern why?\n\nNo change made. Yes.\n\n${FEEDBACK_REPLY_MARKER}`;
    const { acquirer, handled } = makeAcquirer({
      issueComments: [comment({ id: 1, body })],
      reviewComments: [comment({ id: 2, body })],
    });

    await acquirer.tick();
    expect(handled).toEqual([]);
  });

  test("review-comment feed mentions resolve the PR from pull_request_url", async () => {
    const { acquirer, handled } = makeAcquirer({
      reviewComments: [
        comment({
          id: 3,
          issue_url: undefined,
          pull_request_url: "https://api.github.com/repos/acme/widgets/pulls/9",
        }),
      ],
    });

    await acquirer.tick();
    expect(handled).toEqual([{ id: 3, prNumber: 9 }]);
  });

  test("mentions on closed PRs go to the handler once, without the fork guard", async () => {
    const { acquirer, handled, posted } = makeAcquirer({
      issueComments: [comment({ id: 1 }), comment({ id: 2, body: "no mention here" })],
      pr: { state: "closed", headRepoFullName: "contributor/widgets", maintainerCanModify: false },
    });

    await acquirer.tick();
    await acquirer.tick();
    expect(handled).toEqual([{ id: 1, prNumber: 5 }]);
    expect(posted).toEqual([]);
  });

  test("with the fleet handler, a merged-PR mention gets one reply and no run", async () => {
    const replies: string[] = [];
    const runs: number[] = [];
    const fleetHandler = createFleetMentionHandler(
      {
        userHasPushAccess: async () => true,
        closedPrMentions: {
          getPrState: async () => ({ state: "closed", merged: true }),
          postPrComment: async (_slug: string, _pr: number, body: string) => {
            replies.push(body);
          },
        },
      } as unknown as FleetEventDeps,
      async (_slug, pr) => {
        runs.push(pr);
        return true;
      },
    );
    const acquirer = new MentionSweepAcquirer({
      repo: "acme/widgets",
      intervalSeconds: 60,
      workerState,
      queue,
      github: {
        fetchIssueCommentsSince: async () => [
          comment({ id: 1 }),
          comment({ id: 2, body: "no mention here" }),
        ],
        fetchReviewCommentsSince: async () => [],
        getBotUsername: async () => "devintern[bot]",
        getPr: async (prNumber) => ({ number: prNumber, state: "closed" }),
        postComment: async () => {},
      },
      handleMention: (c, prNumber, kind) => fleetHandler("acme/widgets", c, prNumber, kind),
    });

    await acquirer.tick();
    await acquirer.tick();
    expect(runs).toEqual([]);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("already merged");
  });

  test("fork PRs are skipped with exactly one comment across ticks", async () => {
    const { acquirer, handled, posted } = makeAcquirer({
      issueComments: [comment({})],
      pr: { headRepoFullName: "contributor/widgets", maintainerCanModify: false },
    });

    await acquirer.tick();
    await acquirer.tick();
    expect(handled).toEqual([]);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("on the fork yourself");
  });

  test("an outsider mentioning the bot on a no-edit fork PR gets no reply", async () => {
    const { acquirer, handled, posted } = makeAcquirer({
      issueComments: [comment({})],
      pr: { headRepoFullName: "contributor/widgets", maintainerCanModify: false },
      writers: ["maintainer"],
    });

    await acquirer.tick();
    expect(handled).toEqual([]);
    expect(posted).toEqual([]);
  });

  test("fork PRs with maintainer_can_modify are still skipped", async () => {
    const { acquirer, handled } = makeAcquirer({
      issueComments: [comment({})],
      pr: { headRepoFullName: "contributor/widgets", maintainerCanModify: true },
    });

    await acquirer.tick();
    expect(handled).toEqual([]);
  });

  test("sweep is dormant when no bot username is resolvable", async () => {
    const { acquirer, handled } = makeAcquirer({
      issueComments: [comment({})],
      botName: null,
    });

    await acquirer.tick();
    expect(handled).toEqual([]);
  });

  test("a disabled sweep logs one info line, never a warning or a sweeping line", async () => {
    const savedAliases = process.env.GITHUB_BOT_ALIASES;
    delete process.env.GITHUB_BOT_ALIASES;
    const logs: string[] = [];
    const warns: string[] = [];
    const originalLog = console.log;
    const originalWarn = console.warn;
    console.log = (...args: unknown[]) => void logs.push(args.join(" "));
    console.warn = (...args: unknown[]) => void warns.push(args.join(" "));
    try {
      const { acquirer } = makeAcquirer({ botName: null });
      await acquirer.start();
      await acquirer.tick();
      await acquirer.tick();
      acquirer.stop();
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      if (savedAliases !== undefined) process.env.GITHUB_BOT_ALIASES = savedAliases;
    }
    expect(warns.filter((line) => line.includes("mention sweeping"))).toEqual([]);
    expect(logs.filter((line) => line.includes("Sweeping"))).toEqual([]);
    expect(logs.filter((line) => line.includes("mention sweeping is off"))).toHaveLength(1);
  });

  test("an enabled sweep announces itself once", async () => {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => void logs.push(args.join(" "));
    try {
      const { acquirer } = makeAcquirer({ botName: "devintern[bot]" });
      await acquirer.start();
      await acquirer.tick();
      await acquirer.tick();
      acquirer.stop();
    } finally {
      console.log = originalLog;
    }
    expect(logs.filter((line) => line.includes("Sweeping acme/widgets"))).toHaveLength(1);
  });

  test("cursors advance past swept comments", async () => {
    const createdAt = new Date(Date.now() + 120_000).toISOString();
    const { acquirer } = makeAcquirer({
      issueComments: [comment({ created_at: createdAt, body: "not a mention" })],
    });

    await acquirer.tick();
    expect(workerState.getCursor("github:mention:issuecomments:acme/widgets")?.cursorValue).toBe(
      createdAt,
    );
  });

  const ISSUE_CURSOR = "github:mention:issuecomments:acme/widgets";

  for (const outcome of ["interrupted", "deferred"] as const) {
    test(`an ${outcome} mention is retried on the next sweep without passing the cursor`, async () => {
      const first = comment({ id: 1, created_at: new Date(Date.now() + 60_000).toISOString() });
      const second = comment({ id: 2, created_at: new Date(Date.now() + 120_000).toISOString() });
      const { acquirer, handled } = makeAcquirer({
        issueComments: [first, second],
        outcome: (call) => (call === 1 ? outcome : true),
      });

      await acquirer.tick();
      // The sweep stops at the unsettled mention; the later one waits.
      expect(handled).toEqual([{ id: 1, prNumber: 5 }]);
      const cursor = workerState.getCursor(ISSUE_CURSOR)?.cursorValue;
      expect(cursor).toBeDefined();
      expect(cursor! < first.created_at).toBe(true);
      expect(queue.hasProcessed("github:mentions", "comment:1")).toBe(false);

      await acquirer.tick();
      expect(handled).toEqual([
        { id: 1, prNumber: 5 },
        { id: 1, prNumber: 5 },
        { id: 2, prNumber: 5 },
      ]);
      expect(workerState.getCursor(ISSUE_CURSOR)?.cursorValue).toBe(second.created_at);
      expect(queue.hasProcessed("github:mentions", "comment:1")).toBe(true);
    });
  }

  test("interrupted and deferred runs do not consume attempts", async () => {
    const { acquirer, handled } = makeAcquirer({
      issueComments: [comment({})],
      feedbackMaxAttempts: 1,
      outcome: (call) => (call <= 3 ? (call % 2 ? "deferred" : "interrupted") : true),
    });

    for (let i = 0; i < 4; i++) await acquirer.tick();
    expect(handled).toHaveLength(4);
    expect(queue.hasProcessed("github:mentions", "comment:1")).toBe(true);
  });

  test("a throwing handler is retried until the limit, then marked handled", async () => {
    const c = comment({});
    const { acquirer, handled } = makeAcquirer({
      issueComments: [c],
      feedbackMaxAttempts: 3,
      outcome: () => new Error("GitHub API 502"),
    });

    await acquirer.tick();
    await acquirer.tick();
    expect(handled).toHaveLength(2);
    expect(queue.hasProcessed("github:mentions", "comment:1")).toBe(false);
    expect((workerState.getCursor(ISSUE_CURSOR)?.cursorValue ?? "") < c.created_at).toBe(true);

    await acquirer.tick();
    expect(handled).toHaveLength(3);
    expect(queue.hasProcessed("github:mentions", "comment:1")).toBe(true);
    expect(workerState.getCursor(ISSUE_CURSOR)?.cursorValue).toBe(c.created_at);
    // Ledger cleared at the limit: a fresh failure starts from one again.
    expect(queue.beginFeedbackAttempt("github:mentions:comment:1", "probe")).toBe(1);

    await acquirer.tick();
    expect(handled).toHaveLength(3);
  });

  test("a throwing mention holds the cursor but does not block later mentions", async () => {
    const first = comment({ id: 1, created_at: new Date(Date.now() + 60_000).toISOString() });
    const second = comment({ id: 2, created_at: new Date(Date.now() + 120_000).toISOString() });
    const { acquirer, handled } = makeAcquirer({
      issueComments: [first, second],
      feedbackMaxAttempts: 3,
      outcome: (_call, c) => (c.id === 1 ? new Error("GitHub API 502") : true),
    });

    await acquirer.tick();
    // The later mention runs in the same sweep despite the earlier throw.
    expect(handled).toEqual([
      { id: 1, prNumber: 5 },
      { id: 2, prNumber: 5 },
    ]);
    expect(queue.hasProcessed("github:mentions", "comment:1")).toBe(false);
    expect(queue.hasProcessed("github:mentions", "comment:2")).toBe(true);
    // The cursor stays before the failing mention, not at the later one.
    expect((workerState.getCursor(ISSUE_CURSOR)?.cursorValue ?? "") < first.created_at).toBe(true);

    // Next sweep re-reads both: only the failing one is retried, the
    // already-handled one is deduped.
    await acquirer.tick();
    expect(handled.map((h) => h.id)).toEqual([1, 2, 1]);
  });

  test("a mention the relay is running is left alone and picked up later if released", async () => {
    const first = comment({ id: 1, created_at: new Date(Date.now() + 60_000).toISOString() });
    const second = comment({ id: 2, created_at: new Date(Date.now() + 120_000).toISOString() });
    const { acquirer, handled } = makeAcquirer({ issueComments: [first, second] });
    queue.beginDelivery("github:mentions", "comment:1");

    await acquirer.tick();
    // The relay's mention is not joined; the later one still runs.
    expect(handled).toEqual([{ id: 2, prNumber: 5 }]);
    expect((workerState.getCursor(ISSUE_CURSOR)?.cursorValue ?? "") < first.created_at).toBe(true);

    // The relay run did not settle (released without being recorded), so
    // the next sweep takes the mention over.
    queue.abandonDelivery("github:mentions", "comment:1");
    await acquirer.tick();
    expect(handled.map((h) => h.id)).toEqual([2, 1]);
  });

  test("a settled run clears the attempt history left by earlier throws", async () => {
    const { acquirer, handled } = makeAcquirer({
      issueComments: [comment({})],
      feedbackMaxAttempts: 3,
      outcome: (call) => (call === 1 ? new Error("rate limited") : true),
    });

    await acquirer.tick();
    expect(queue.hasProcessed("github:mentions", "comment:1")).toBe(false);
    await acquirer.tick();
    expect(handled).toHaveLength(2);
    expect(queue.hasProcessed("github:mentions", "comment:1")).toBe(true);
    expect(queue.beginFeedbackAttempt("github:mentions:comment:1", "probe")).toBe(1);
  });

  test("a permanent PR lookup failure (plain issue 404) is handled after one call", async () => {
    let lookups = 0;
    const handled: number[] = [];
    const c = comment({});
    const acquirer = new MentionSweepAcquirer({
      repo: "acme/widgets",
      intervalSeconds: 60,
      workerState,
      queue,
      feedbackMaxAttempts: 3,
      github: {
        fetchIssueCommentsSince: async () => [c],
        fetchReviewCommentsSince: async () => [],
        getBotUsername: async () => "devintern[bot]",
        getPr: async () => {
          lookups++;
          throw new Error("GitHub API error (404): Not Found");
        },
        postComment: async () => {},
      },
      handleMention: async (m) => {
        handled.push(m.id);
        return true;
      },
    });

    await acquirer.tick();
    expect(lookups).toBe(1);
    expect(queue.hasProcessed("github:mentions", "comment:1")).toBe(true);
    expect(workerState.getCursor(ISSUE_CURSOR)?.cursorValue).toBe(c.created_at);
    // No attempt was recorded: a fresh failure would start from one.
    expect(queue.beginFeedbackAttempt("github:mentions:comment:1", "probe")).toBe(1);

    await acquirer.tick();
    expect(lookups).toBe(1);
    expect(handled).toEqual([]);
  });

  test("a permanent handler failure (permission 404) is not retried", async () => {
    const c = comment({});
    const err = Object.assign(new Error("Not Found"), { status: 404 });
    const { acquirer, handled } = makeAcquirer({
      issueComments: [c],
      feedbackMaxAttempts: 3,
      outcome: () => err,
    });

    await acquirer.tick();
    expect(handled).toHaveLength(1);
    expect(queue.hasProcessed("github:mentions", "comment:1")).toBe(true);
    expect(workerState.getCursor(ISSUE_CURSOR)?.cursorValue).toBe(c.created_at);

    await acquirer.tick();
    expect(handled).toHaveLength(1);
  });

  test("a transient PR lookup failure is retried rather than dropped", async () => {
    let lookups = 0;
    const handled: number[] = [];
    const acquirer = new MentionSweepAcquirer({
      repo: "acme/widgets",
      intervalSeconds: 60,
      workerState,
      queue,
      github: {
        fetchIssueCommentsSince: async () => [comment({})],
        fetchReviewCommentsSince: async () => [],
        getBotUsername: async () => "devintern[bot]",
        getPr: async (prNumber) => {
          lookups++;
          if (lookups === 1) throw new Error("GitHub API 503");
          return { number: prNumber, state: "open", headRepoFullName: "acme/widgets" };
        },
        postComment: async () => {},
      },
      handleMention: async (c) => {
        handled.push(c.id);
        return true;
      },
    });

    await acquirer.tick();
    expect(handled).toEqual([]);
    await acquirer.tick();
    expect(handled).toEqual([1]);
  });
});
