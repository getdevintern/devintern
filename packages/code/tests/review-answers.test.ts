/**
 * What a review run says on the pull request. `address-review` and the webhook
 * pipeline run for real against a bare remote and the GitHub adapter, with a
 * shell script as the agent CLI; only GitHub's API calls are stubbed.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execSync } from "child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import { addressReview } from "../src/lib/review/address";
import { CONFIDENTIAL_REPLY } from "../src/lib/review/feedback-outcomes";
import { isWorkerComment } from "../src/lib/review/mention-trigger";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";
import { Utils } from "../src/lib/utils";
import { processReviewWithPersistence } from "../src/lib/webhook/review-pipeline";
import { runtime } from "../src/lib/webhook/runtime";
import type { PullRequestReviewEvent, WebhookServerConfig } from "../src/types/github-webhooks";

const runRecorder = await import("../src/lib/state/run-recorder");

const BRANCH = "feature/dev-1";
const PR_URL = "https://github.com/acme/widgets/pull/7";
const REVIEW_ID = 10;
const ENV_KEYS = [
  "AGENT_HARNESS",
  "AGENT_CLI_PATH",
  "AGENT_SANDBOX",
  "DEVINTERN_OUTPUT_DIR",
  "GITHUB_TOKEN",
  "GITHUB_BOT_ALIASES",
  "GITHUB_TRUSTED_BOTS",
  "WEBHOOK_QUEUE_DB",
];

type ReviewComment = Awaited<
  ReturnType<GitHubReviewsClient["getPullRequestReviewComments"]>
>[number];

// One path for every test: the webhook runtime caches the resolved agent CLI.
const dir = mkdtempSync(join(tmpdir(), "review-answers-"));
const work = join(dir, "work");
const remote = join(dir, "remote.git");
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
let queue: WebhookQueue;
let spies: Array<{ mockRestore: () => void }> = [];
let title: string;
let comments: ReviewComment[];
let reactions: number[];
let threadReplies: Array<{ rootId: number; body: string }>;
let prComments: string[];
let endRun: ReturnType<typeof spyOn<typeof runRecorder, "endRun">>;
let recordRunStage: ReturnType<typeof spyOn<typeof runRecorder, "recordRunStage">>;

const git = (cwd: string, command: string): string =>
  execSync(`git ${command}`, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

const comment = (id: number, body: string, overrides: Partial<ReviewComment> = {}) =>
  ({
    id,
    body,
    path: "a.ts",
    line: 1,
    side: "RIGHT",
    diff_hunk: "@@",
    user: { login: "dev", type: "User" },
    pull_request_review_id: REVIEW_ID,
    created_at: "2026-12-01T00:00:00Z",
    ...overrides,
  }) as ReviewComment;

/** Script the agent: its final answer, and whether it commits something. */
function agentAnswers(answer: string, { commits = false } = {}): void {
  writeFileSync(join(dir, "answer.txt"), answer);
  const lines = [
    "#!/bin/sh",
    "set -e",
    `echo run >> "${dir}/runs"`,
    ...(commits ? ["echo fix > fix.txt", "git add fix.txt", "git commit -qm fix"] : []),
    `cat "${dir}/answer.txt"`,
    "",
  ];
  writeFileSync(join(dir, "agent"), lines.join("\n"));
  chmodSync(join(dir, "agent"), 0o755);
}

const block = (items: unknown[]) =>
  `<!-- devintern:feedback:start -->\n${JSON.stringify({ items })}\n<!-- devintern:feedback:end -->`;

const agentRuns = (): number => {
  try {
    return readFileSync(join(dir, "runs"), "utf8").trim().split("\n").length;
  } catch {
    return 0;
  }
};

const isAddressed = (type: "review" | "review_body", id: number): boolean => {
  const state = new WorkerState();
  try {
    return state.isCommentAddressed("acme/widgets", type, id);
  } finally {
    state.close();
  }
};

let deliveries = 0;
async function runWebhookReview(
  reviewId = REVIEW_ID,
  body = "@devintern please look",
): Promise<void> {
  const event = {
    action: "submitted",
    review: {
      id: reviewId,
      body,
      state: "changes_requested",
      submitted_at: "2026-12-01T00:00:00Z",
      user: { login: "dev", type: "User" },
    },
    pull_request: {
      number: 7,
      title,
      state: "open",
      html_url: PR_URL,
      head: { ref: BRANCH },
      base: { ref: "main" },
    },
    repository: { full_name: "acme/widgets" },
    delivery: deliveries++,
  } as unknown as PullRequestReviewEvent;
  const config = { autoReview: false, autoReviewMaxIterations: 0, debug: false };
  await processReviewWithPersistence(
    queue.enqueue("pull_request_review", event),
    event,
    config as WebhookServerConfig,
  );
}

beforeEach(() => {
  mkdirSync(dir, { recursive: true });
  Object.assign(process.env, {
    AGENT_HARNESS: "claude-code",
    AGENT_CLI_PATH: join(dir, "agent"),
    AGENT_SANDBOX: "none",
    DEVINTERN_OUTPUT_DIR: join(dir, "out"),
    GITHUB_TOKEN: "test-token",
    WEBHOOK_QUEUE_DB: join(dir, "queue.db"),
  });
  git(dir, `init -q --bare -b main ${remote}`);
  git(dir, `clone -q ${remote} ${work}`);
  git(work, "config user.email test@test.com");
  git(work, "config user.name Test");
  git(work, "config commit.gpgsign false");
  git(work, `checkout -q -b ${BRANCH}`);
  git(work, "commit -q --allow-empty -m start");
  git(work, `push -q -u origin ${BRANCH}`);

  title = "Add widgets";
  comments = [comment(1, "Rename this"), comment(2, "Why a map?"), comment(3, "Use a class")];
  reactions = [];
  threadReplies = [];
  prComments = [];
  queue = new WebhookQueue({ dbPath: join(dir, "queue.db"), maxRetries: 1 });
  runtime.queue = queue;
  endRun = spyOn(runRecorder, "endRun");
  recordRunStage = spyOn(runRecorder, "recordRunStage");
  const client = GitHubReviewsClient.prototype;
  spies = [
    endRun,
    recordRunStage,
    spyOn(Utils, "isGitRepository").mockResolvedValue(true),
    spyOn(Utils, "prepareReviewWorktree").mockImplementation(async () => ({
      success: true,
      path: work,
    })),
    spyOn(client, "getPullRequest").mockImplementation(
      async () =>
        ({ title, state: "open", head: { ref: BRANCH, sha: "head" } }) as Awaited<
          ReturnType<GitHubReviewsClient["getPullRequest"]>
        >,
    ),
    spyOn(client, "getReviews").mockImplementation(async () => [
      {
        id: REVIEW_ID,
        state: "CHANGES_REQUESTED",
        body: "@devintern please look",
        submitted_at: "2026-12-01T00:00:00Z",
        user: { login: "dev" },
      },
    ]),
    spyOn(client, "getPullRequestReviewComments").mockImplementation(async () => comments),
    spyOn(client, "getIssueComments").mockResolvedValue([]),
    spyOn(client, "getBotUsername").mockResolvedValue("devintern"),
    spyOn(client, "userHasPushAccessOrThrow").mockResolvedValue(true),
    spyOn(client, "addReactionToComment").mockImplementation(async (_owner, _repo, id) => {
      reactions.push(id);
    }),
    spyOn(client, "replyToComment").mockImplementation((async (
      _owner: string,
      _repo: string,
      _pr: number,
      rootId: number,
      body: string,
    ) => {
      threadReplies.push({ rootId, body });
    }) as unknown as GitHubReviewsClient["replyToComment"]),
    spyOn(client, "postPullRequestComment").mockImplementation((async (
      _owner: string,
      _repo: string,
      _pr: number,
      body: string,
    ) => {
      prComments.push(body);
    }) as unknown as GitHubReviewsClient["postPullRequestComment"]),
  ];
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  queue.close();
  runtime.queue = null;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** F1 is the review body, F2 to F4 the inline comments. */
const MIXED = block([
  { id: "F1", outcome: "answered", reply: "Looked at all of it." },
  { id: "F2", outcome: "changed" },
  { id: "F3", outcome: "answered", reply: "Lookups by id, see a.ts:1." },
  { id: "F4", outcome: "declined", reply: "It has no state." },
]);

describe.each([
  { path: "address-review", run: () => addressReview(PR_URL) },
  { path: "webhook serve", run: () => runWebhookReview() },
])("$path", ({ path, run }) => {
  test("reacts to the changed comment and answers the others in their threads, once", async () => {
    agentAnswers(`Done.\n${MIXED}`, { commits: true });
    await run();

    expect(git(remote, `log -1 --format=%s ${BRANCH}`)).toBe("fix");
    expect(reactions).toEqual([1]);
    expect(threadReplies.map((reply) => reply.rootId)).toEqual([2, 3]);
    expect(threadReplies[0]?.body).toContain("Lookups by id, see a.ts:1.");
    expect(threadReplies[1]?.body).toContain("decided against this suggestion. It has no state.");
    expect(prComments).toHaveLength(1);
    expect(prComments[0]).toContain("Looked at all of it.");
    expect([...threadReplies.map((r) => r.body), ...prComments].every(isWorkerComment)).toBe(true);
    expect([1, 2, 3].every((id) => isAddressed("review", id))).toBe(true);
    expect(isAddressed("review_body", REVIEW_ID)).toBe(true);
    expect(endRun.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      "succeeded",
      "answered 2 comments, changed 1, declined 1",
    ]);
    expect(recordRunStage).toHaveBeenCalledWith(
      "implementation",
      expect.objectContaining({
        detail: expect.objectContaining({
          feedbackOutcomes: expect.arrayContaining([
            { kind: "review", commentId: 3, outcome: "declined" },
          ]),
        }),
      }),
    );

    // The worker's own replies come back as thread comments: nothing is asked again.
    comments = [
      ...comments,
      ...threadReplies.map(({ rootId, body }, index) =>
        comment(50 + index, body, { in_reply_to_id: rootId }),
      ),
    ];
    if (path === "address-review") {
      await run();
      expect(agentRuns()).toBe(1);
      expect(threadReplies).toHaveLength(2);
      expect(prComments).toHaveLength(1);
    }
  });

  test("a change claimed without a commit does not cost the other comments their answer", async () => {
    comments = [comment(1, "Rename this"), comment(2, "Why a map?")];
    agentAnswers(
      block([
        { id: "F2", outcome: "changed" },
        { id: "F3", outcome: "answered", reply: "Lookups by id." },
      ]),
    );
    await run();
    expect(reactions).toEqual([]);
    expect(threadReplies).toEqual([
      { rootId: 1, body: expect.stringContaining("reported a change, but this run has no commit") },
      { rootId: 2, body: expect.stringContaining("No change made. Lookups by id.") },
    ]);
  });

  test("a question without a change is answered and the run succeeds", async () => {
    comments = [comment(2, "Why a map?")];
    agentAnswers(
      block([
        { id: "F1", outcome: "answered", reply: "Yes." },
        { id: "F2", outcome: "answered", reply: "Lookups by id." },
      ]),
    );
    await run();
    expect(reactions).toEqual([]);
    expect(threadReplies).toEqual([
      { rootId: 2, body: expect.stringContaining("No change made. Lookups by id.") },
    ]);
    expect(prComments).toEqual([expect.stringContaining("> @\u200bdevintern please look")]);
    expect(endRun.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      "succeeded",
      "answered 2 comments, no code change",
    ]);
  });

  test("without a block, the final answer is posted once on the pull request", async () => {
    agentAnswers("The map keeps lookups fast.");
    await run();
    expect(threadReplies).toEqual([]);
    expect(prComments).toEqual([
      expect.stringContaining("No change made. The map keeps lookups fast."),
    ]);
  });

  test("without a block but with a change, it only reacts", async () => {
    agentAnswers("Renamed.", { commits: true });
    await run();
    expect(reactions).toEqual([1, 2, 3]);
    expect([threadReplies, prComments]).toEqual([[], []]);
  });

  test("a failed reply neither fails the run nor repeats it", async () => {
    spyOn(GitHubReviewsClient.prototype, "replyToComment").mockRejectedValue(new Error("502"));
    agentAnswers(MIXED, { commits: true });
    await run();
    expect(agentRuns()).toBe(1);
    expect(reactions).toEqual([1]);
    expect(prComments).toHaveLength(1);
    expect(endRun.mock.calls.at(-1)?.[0]).toBe("succeeded");
    expect(isAddressed("review", 2)).toBe(true);
  });

  test("a confidential change shows none of the agent's text", async () => {
    title = "[DEV-1] Confidential change";
    agentAnswers(`The vault key moved.\n${MIXED}`, { commits: true });
    await run();
    const posted = [...threadReplies.map((reply) => reply.body), ...prComments];
    expect(posted).toHaveLength(3);
    for (const body of posted) {
      expect(body).toContain(CONFIDENTIAL_REPLY);
      expect(body).not.toMatch(/Lookups|state|Looked/);
    }
  });

  test("a trusted bot's comment gets no text reply", async () => {
    process.env.GITHUB_TRUSTED_BOTS = "review-app[bot]";
    comments = [
      comment(2, "Why a map?", {
        user: { id: 5, login: "review-app[bot]", type: "Bot", avatar_url: "" },
      }),
    ];
    agentAnswers(
      block([
        { id: "F1", outcome: "answered", reply: "Yes." },
        { id: "F2", outcome: "answered", reply: "Lookups by id." },
      ]),
    );
    await run();
    expect(threadReplies).toEqual([]);
    expect(prComments).toHaveLength(1);
    expect(prComments[0]).not.toContain("Lookups by id.");
  });

  test("a follow-up in a thread is answered at the thread's root, with the context", async () => {
    comments = [
      comment(2, "Why a map?", { pull_request_review_id: 9 }),
      comment(4, "@devintern and the memory cost?", {
        pull_request_review_id: 9,
        in_reply_to_id: 2,
      }),
    ];
    const state = new WorkerState();
    state.markCommentsAddressed("acme/widgets", "review", [2]);
    state.close();
    agentAnswers(
      block([
        { id: "F1", outcome: "answered", reply: "Yes." },
        { id: "F2", outcome: "answered", reply: "Small." },
      ]),
    );
    await run();
    expect(threadReplies).toEqual([{ rootId: 2, body: expect.stringContaining("Small.") }]);
  });

  test.each([
    {
      reported: "as changed",
      answer: block([
        { id: "F1", outcome: "answered", reply: "Yes." },
        { id: "F2", outcome: "changed" },
      ]),
    },
    { reported: "without a block", answer: "Replaced the map." },
  ])("a follow-up that changes the code gets its own 🎉 ($reported)", async ({ answer }) => {
    // The root was answered by an earlier run, so nothing in the thread has a 🎉 yet.
    comments = [
      comment(2, "Why a map?", { pull_request_review_id: 9 }),
      comment(4, "@devintern ok, please change it", { in_reply_to_id: 2 }),
    ];
    const state = new WorkerState();
    state.markCommentsAddressed("acme/widgets", "review", [2]);
    state.close();
    agentAnswers(answer, { commits: true });
    await run();
    expect(git(remote, `log -1 --format=%s ${BRANCH}`)).toBe("fix");
    expect(reactions).toEqual([4]);
    expect(threadReplies).toEqual([]);
    expect(isAddressed("review", 4)).toBe(true);
  });

  test("a reply shares its root's 🎉 only when the root is changed in the same run", async () => {
    comments = [
      comment(1, "Rename this"),
      comment(2, "Why a map?"),
      comment(3, "@devintern here too", { in_reply_to_id: 1 }),
      comment(4, "@devintern use a list instead", { in_reply_to_id: 2 }),
    ];
    agentAnswers(
      block([
        { id: "F1", outcome: "answered", reply: "Yes." },
        { id: "F2", outcome: "changed" },
        { id: "F3", outcome: "answered", reply: "Lookups by id." },
        { id: "F4", outcome: "changed" },
        { id: "F5", outcome: "changed" },
      ]),
      { commits: true },
    );
    await run();
    expect(reactions).toEqual([1, 4]);
    expect(threadReplies.map((reply) => reply.rootId)).toEqual([2]);
  });
});

describe("address-review opt-outs", () => {
  test.each([
    { flag: "--no-reply", options: { noReply: true }, commits: true },
    { flag: "--no-reply", options: { noReply: true }, commits: false },
    { flag: "--no-push", options: { noPush: true }, commits: true },
    { flag: "--no-push", options: { noPush: true }, commits: false },
  ])("$flag posts nothing (agent commits: $commits)", async ({ options, commits }) => {
    agentAnswers(commits ? MIXED : "The map keeps lookups fast.", { commits });
    await addressReview(PR_URL, options);
    expect(agentRuns()).toBe(1);
    expect([reactions, threadReplies, prComments]).toEqual([[], [], []]);
  });
});

test("webhook serve ignores the review GitHub files for the worker's own thread reply", async () => {
  agentAnswers(MIXED);
  comments = [
    comment(2, "Why a map?", { pull_request_review_id: 9 }),
    comment(5, "@devintern said it. <!-- devintern:feedback-reply -->", {
      pull_request_review_id: 77,
      in_reply_to_id: 2,
    }),
  ];
  await runWebhookReview(77, "");
  expect(agentRuns()).toBe(0);
  expect([threadReplies, prComments]).toEqual([[], []]);
});
