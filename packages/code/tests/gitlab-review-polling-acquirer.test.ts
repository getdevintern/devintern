import { describe, expect, spyOn, test } from "bun:test";
import { GitLabReviewPollingAcquirer } from "../src/lib/acquirers/gitlab-review-polling";
import type { GitLabPollingClient } from "../src/lib/acquirers/gitlab-review-polling";
import { GitLabReviewsClient } from "../src/lib/code-host/gitlab/reviews";
import type { GitLabPollingSnapshot } from "../src/lib/code-host/gitlab/reviews";
import type { AgentPr } from "../src/lib/state/worker-state";

function registered(overrides: Partial<AgentPr> = {}): AgentPr {
  return {
    provider: "gitlab",
    instanceUrl: "https://gitlab.com",
    projectId: "42",
    projectPath: "acme/widgets",
    changeNumber: 17,
    webUrl: "https://gitlab.com/acme/widgets/-/merge_requests/17",
    repo: "acme/widgets",
    prNumber: 17,
    state: "open",
    createdAt: Date.parse("2026-09-09T00:00:00Z"),
    updatedAt: Date.parse("2026-09-09T00:00:00Z"),
    ...overrides,
  };
}

function snapshot(overrides: Partial<GitLabPollingSnapshot> = {}): GitLabPollingSnapshot {
  return {
    state: "opened",
    headSha: "abc123",
    webUrl: "https://gitlab.com/acme/widgets/-/merge_requests/17",
    assignedReviewerIds: [],
    sourceBranch: "feature/widgets",
    targetBranch: "main",
    baseSha: "base123",
    mergeability: "mergeable",
    feedback: [
      {
        discussionId: "discussion-1",
        noteId: 101,
        author: { id: 8, username: "maintainer", state: "active" },
        createdAt: "2026-09-09T01:00:00Z",
      },
    ],
    ...overrides,
  };
}

function harness(options: {
  rows?: AgentPr[];
  snapshot?: GitLabPollingSnapshot;
  access?: number | null;
  /** Replaces `access`: the lookup itself, per author. */
  lookup?: (userId: number) => Promise<number | null>;
  addressOutcome?: true | false | "deferred";
  now?: () => number;
  allowlist?: string[];
  fetchError?: Error;
}) {
  const rows = options.rows ?? [registered()];
  const processed = new Set<string>();
  const closed: string[] = [];
  let addressCalls = 0;
  let snapshotCalls = 0;
  let membershipCalls = 0;
  const client: GitLabPollingClient = {
    async getPollingSnapshot() {
      snapshotCalls++;
      if (options.fetchError) throw options.fetchError;
      return options.snapshot ?? snapshot();
    },
    async getMemberAccessLevelOrThrow(_project, userId) {
      membershipCalls++;
      if (options.lookup) return options.lookup(userId);
      return options.access === undefined ? 30 : options.access;
    },
  };
  const acquirer = new GitLabReviewPollingAcquirer({
    intervalSeconds: 60,
    workerState: {
      listOpenAgentChangeRequests: () => rows,
      markAgentChangeRequestClosed: (identity) =>
        closed.push(`${identity.projectPath}!${identity.number}`),
    },
    queue: {
      hasProcessed: (_source, id) => processed.has(id),
      markProcessed: (_source, id) => {
        processed.add(id);
      },
    },
    clientFor: () => client,
    addressMr: async () => {
      addressCalls++;
      return options.addressOutcome ?? true;
    },
    reviewerAllowlist: options.allowlist,
    now: options.now,
  });
  return {
    acquirer,
    processed,
    closed,
    get addressCalls() {
      return addressCalls;
    },
    get snapshotCalls() {
      return snapshotCalls;
    },
    get membershipCalls() {
      return membershipCalls;
    },
  };
}

const REFUSAL = "not a Developer-or-higher member";
const LOOKUP_FAILED = "could not check access for";

/** One poll's log lines, whatever console method wrote them. */
async function tickLog(acquirer: GitLabReviewPollingAcquirer): Promise<string> {
  const lines: string[] = [];
  const record = (...args: unknown[]) => void lines.push(args.join(" "));
  const spies = [
    spyOn(console, "log").mockImplementation(record),
    spyOn(console, "warn").mockImplementation(record),
  ];
  try {
    await acquirer.tick();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines.join("\n");
}

/** The real client's lookup against a GitLab that gives `response`. */
function lookupAnswering(response: () => Response) {
  const client = new GitLabReviewsClient("secret-token", "https://gitlab.com", {
    fetch: async () => response(),
  });
  return (userId: number) => client.getMemberAccessLevelOrThrow("42", userId);
}

function errorResponse(status: number): Response {
  return Response.json({ message: "body detail" }, { status });
}

function note(noteId: number, userId: number, username: string) {
  return {
    discussionId: `discussion-${noteId}`,
    noteId,
    author: { id: userId, username, state: "active" },
    createdAt: "2026-09-09T01:00:00Z",
  };
}

describe("GitLabReviewPollingAcquirer", () => {
  test("addresses new unresolved feedback from a Developer and deduplicates it", async () => {
    const run = harness({ access: 30 });
    await run.acquirer.tick();
    await run.acquirer.tick();
    expect(run.addressCalls).toBe(1);
    expect(run.processed.size).toBe(1);
    expect(run.membershipCalls).toBe(1);
  });

  test("assigned reviewers still need Developer access", async () => {
    const run = harness({ snapshot: snapshot({ assignedReviewerIds: [8] }), access: null });
    await run.acquirer.tick();
    expect(run.addressCalls).toBe(0);
    expect(run.membershipCalls).toBe(1);
  });

  test("fails closed for unknown or insufficient permissions and honors the allowlist", async () => {
    const unknown = harness({ access: null });
    await unknown.acquirer.tick();
    expect(unknown.addressCalls).toBe(0);

    const reporter = harness({ access: 20 });
    await reporter.acquirer.tick();
    expect(reporter.addressCalls).toBe(0);

    const denied = harness({ access: 40, allowlist: ["someone-else"] });
    await denied.acquirer.tick();
    expect(denied.addressCalls).toBe(0);
    expect(denied.membershipCalls).toBe(0);
  });

  test.each([
    ["a non-member (404)", () => errorResponse(404)],
    ["a Reporter", () => Response.json({ access_level: 20 })],
  ])("logs %s as a refusal", async (_name, response) => {
    const run = harness({ lookup: lookupAnswering(response) });
    const log = await tickLog(run.acquirer);
    expect(log).toContain(`ignoring note by @maintainer on acme/widgets!17: ${REFUSAL}`);
    expect(log).not.toContain(LOOKUP_FAILED);
    expect(run.addressCalls).toBe(0);
    expect(run.processed.size).toBe(0);
  });

  test("logs a failed lookup as unchecked access and picks the note up after recovery", async () => {
    let down = true;
    const run = harness({
      lookup: lookupAnswering(() =>
        down ? errorResponse(500) : Response.json({ access_level: 30 }),
      ),
    });
    const log = await tickLog(run.acquirer);
    expect(log).toContain(`${LOOKUP_FAILED} @maintainer on acme/widgets!17 (HTTP 500)`);
    expect(log).toContain("will try again on the next poll");
    expect(log).not.toContain(REFUSAL);
    expect(log).not.toContain("body detail");
    expect(log).not.toContain("secret-token");
    expect(run.addressCalls).toBe(0);
    expect(run.processed.size).toBe(0);

    down = false;
    expect(await tickLog(run.acquirer)).not.toContain(LOOKUP_FAILED);
    expect(run.addressCalls).toBe(1);
    expect(run.processed.size).toBe(1);
  });

  test.each([
    ["a token without access", new Error("GitLab API error (403): body detail"), "HTTP 403"],
    ["a timeout", new DOMException("body detail", "TimeoutError"), "request timed out"],
    [
      "a refused connection",
      Object.assign(new Error("body detail"), { code: "ConnectionRefused" }),
      "ConnectionRefused",
    ],
    ["a network error without a code", new Error("fetch failed: body detail"), "network error"],
    ["an unreadable response", new Error("body detail"), "unexpected error"],
  ])("gives a short reason for %s", async (_name, error, reason) => {
    const run = harness({ lookup: () => Promise.reject(error) });
    const log = await tickLog(run.acquirer);
    expect(log).toContain(`(${reason})`);
    expect(log).not.toContain("body detail");
    expect(run.closed).toEqual([]);
  });

  test("one author's failed lookup does not hold back another author or MR", async () => {
    let down = true;
    const run = harness({
      rows: [registered(), registered({ changeNumber: 18, prNumber: 18 })],
      snapshot: snapshot({ feedback: [note(101, 8, "unchecked"), note(102, 9, "developer")] }),
      lookup: async (userId) => {
        if (userId === 8 && down) throw new Error("GitLab API error (500): body detail");
        return 30;
      },
    });
    const log = await tickLog(run.acquirer);
    expect(log).toContain(`${LOOKUP_FAILED} @unchecked on acme/widgets!17 (HTTP 500)`);
    expect(log).toContain(`${LOOKUP_FAILED} @unchecked on acme/widgets!18 (HTTP 500)`);
    expect(run.addressCalls).toBe(2);
    expect([...run.processed].map((id) => id.split("!")[1])).toEqual([
      "17:note:102",
      "18:note:102",
    ]);

    down = false;
    await tickLog(run.acquirer);
    expect(run.addressCalls).toBe(4);
    expect(run.processed.size).toBe(4);
  });

  test("ignores feedback predating registration", async () => {
    const run = harness({
      snapshot: snapshot({
        feedback: [
          {
            discussionId: "old",
            noteId: 100,
            author: { id: 8, username: "maintainer" },
            createdAt: "2026-09-08T23:59:59Z",
          },
        ],
      }),
    });
    await run.acquirer.tick();
    expect(run.addressCalls).toBe(0);
  });

  test("reconciles closed and inaccessible MRs", async () => {
    const merged = harness({ snapshot: snapshot({ state: "merged", feedback: [] }) });
    await merged.acquirer.tick();
    expect(merged.closed).toEqual(["acme/widgets!17"]);

    const gone = harness({ fetchError: new Error("GitLab API error (404): Not found") });
    await gone.acquirer.tick();
    expect(gone.closed).toEqual(["acme/widgets!17"]);
  });

  test("retries failed addressing with bounded backoff and marks only success", async () => {
    let now = 1_000_000;
    const run = harness({ addressOutcome: false, now: () => now });
    await run.acquirer.tick();
    await run.acquirer.tick();
    expect(run.addressCalls).toBe(1);
    expect(run.processed.size).toBe(0);

    now += 30_000;
    await run.acquirer.tick();
    expect(run.addressCalls).toBe(2);
  });

  test("runs base synchronization only for definitive conflict or behind states", async () => {
    const rows = [registered()];
    const processed = new Set<string>();
    const resolved: Array<{ headSha: string; baseSha?: string }> = [];
    const acquirer = new GitLabReviewPollingAcquirer({
      intervalSeconds: 60,
      workerState: {
        listOpenAgentChangeRequests: () => rows,
        markAgentChangeRequestClosed: () => {},
      },
      queue: {
        hasProcessed: (_source, id) => processed.has(id),
        markProcessed: (_source, id) => processed.add(id),
      },
      clientFor: () => ({
        getPollingSnapshot: async () => snapshot({ mergeability: "conflicts", feedback: [] }),
        getMemberAccessLevelOrThrow: async () => 30,
      }),
      addressMr: async () => true,
      resolveMr: async (_mr, expected) => {
        resolved.push(expected);
        return { outcome: "resolved", message: "done" };
      },
    });
    await acquirer.tick();
    await acquirer.tick();
    expect(resolved).toEqual([{ headSha: "abc123", baseSha: "base123" }]);
  });

  test("polls only registered GitLab rows allowed for this workspace", async () => {
    let snapshotCalls = 0;
    const filtered = new GitLabReviewPollingAcquirer({
      intervalSeconds: 60,
      workerState: {
        listOpenAgentChangeRequests: () => [
          registered({ provider: "github" }),
          registered({ projectPath: "other/repo", projectId: "99" }),
        ],
        markAgentChangeRequestClosed: () => {},
      },
      queue: { hasProcessed: () => false, markProcessed: () => {} },
      clientFor: () => ({
        getPollingSnapshot: async () => {
          snapshotCalls++;
          return snapshot();
        },
        getMemberAccessLevelOrThrow: async () => 30,
      }),
      addressMr: async () => true,
      allowed: (mr) => mr.projectPath === "acme/widgets",
    });
    await filtered.tick();
    expect(snapshotCalls).toBe(0);
  });

  test("relay reconciliation refetches only an exact registered MR", async () => {
    const run = harness({ access: 30 });

    await run.acquirer.reconcile(registered({ projectId: "99" }));
    expect(run.snapshotCalls).toBe(0);

    await run.acquirer.reconcile(registered());
    expect(run.snapshotCalls).toBe(1);
    expect(run.addressCalls).toBe(1);
  });
});
