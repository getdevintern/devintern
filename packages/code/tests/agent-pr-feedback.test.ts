/** New inline comments on the worker's own PR are feedback without an @mention. */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { runAddressReviewViaCli } from "../src/lib/acquirers/review-cli";
import { createReviewAdapter } from "../src/lib/code-host/review-provider-factory";
import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import { runAddressReviewCommand } from "../src/lib/review/cli";
import { WorkerState } from "../src/lib/state/worker-state";
import { TASK_SKIP_EXIT_CODE, WORKER_CHILD_ENV } from "../src/lib/worker/usage-limit-protocol";

type Review = Awaited<ReturnType<GitHubReviewsClient["getReviews"]>>[number];
type ReviewComment = Awaited<
  ReturnType<GitHubReviewsClient["getPullRequestReviewComments"]>
>[number];

const PR_URL = "https://github.com/acme/project/pull/47";
/** Later than the watch start, whenever the test runs. */
const later = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

let dir: string;
let saved: Record<string, string | undefined>;
let reviews: Review[];
let comments: ReviewComment[];
let conversation: Array<{
  id: number;
  body: string;
  user: { login: string };
  created_at: string;
  updated_at: string;
}>;
let writers: string[] | undefined;

function addReview(id: number, state: string, body = "", login = "owner"): void {
  reviews.push({ id, state, body, submitted_at: later(id), user: { login } } as Review);
}

/** GitHub's "Add single comment": a comment in a `COMMENTED` review of its own. */
function addSingle(
  id: number,
  body: string,
  options: Partial<Omit<ReviewComment, "user">> & { user?: { login: string } } = {},
): void {
  const login = options.user?.login ?? "owner";
  addReview(id + 1000, "COMMENTED", "", login);
  comments.push({
    id,
    pull_request_review_id: id + 1000,
    body,
    path: "a.ts",
    created_at: later(id),
    user: { login },
    ...options,
  } as ReviewComment);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-pr-feedback-"));
  const values: Record<string, string | undefined> = {
    WEBHOOK_QUEUE_DB: join(dir, "queue.db"),
    GITHUB_TOKEN: "test-token",
    GITHUB_BOT_ALIASES: undefined,
    [WORKER_CHILD_ENV]: undefined,
  };
  saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) setEnv(key, value);
  reviews = [];
  comments = [];
  conversation = [];
  writers = undefined;
  const state = new WorkerState();
  state.recordAgentPr({ repo: "acme/project", prNumber: 47 });
  state.close();
  const client = GitHubReviewsClient.prototype;
  spyOn(client, "getPullRequest").mockResolvedValue({
    title: "Agent change",
    state: "open",
    head: { ref: "feature/x", sha: "head" },
  } as Awaited<ReturnType<GitHubReviewsClient["getPullRequest"]>>);
  spyOn(client, "getBotUsername").mockResolvedValue(null);
  spyOn(client, "userHasPushAccessOrThrow").mockImplementation(
    async (_owner, _repo, login) => writers?.includes(login) ?? true,
  );
  spyOn(client, "getReviews").mockImplementation(async () => reviews);
  spyOn(client, "getPullRequestReviewComments").mockImplementation(async () => comments);
  spyOn(client, "getIssueComments").mockImplementation(async () => conversation);
  spyOn(client, "addReactionToComment").mockResolvedValue(undefined);
  spyOn(client, "addReactionToIssueComment").mockResolvedValue(undefined);
});

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  mock.restore();
  process.exitCode = 0;
  for (const [key, value] of Object.entries(saved)) setEnv(key, value);
  rmSync(dir, { recursive: true, force: true });
});

const adapterFor = (agentPr = true) =>
  createReviewAdapter(
    {
      provider: "github",
      instanceUrl: "https://github.com",
      projectPath: "acme/project",
      number: 47,
      webUrl: PR_URL,
    },
    false,
    { agentPr },
  );
const load = async () => (await (await adapterFor()).loadFeedback())?.feedback;

describe("inline comments on the worker's own PR", () => {
  test("one comment without a mention or bot identity is addressed once", async () => {
    addSingle(1, "Please add one more line.");
    expect(await (await adapterFor(false)).loadFeedback()).toBeNull();

    const adapter = await adapterFor();
    const feedback = (await adapter.loadFeedback())?.feedback;
    expect(feedback?.comments.map((c) => c.id)).toEqual([1]);
    expect(feedback?.reviewer).toBe("owner");
    await adapter.acknowledge("done");
    expect(await load()).toBeUndefined();
  });

  test("separate single comments are all in scope", async () => {
    addSingle(1, "first");
    addSingle(2, "second", { user: { login: "bob" } });
    addSingle(3, "third");
    expect((await load())?.comments.map((c) => c.id)).toEqual([1, 2, 3]);
  });

  test("a pending change request and newer single comments are addressed together", async () => {
    addReview(10, "CHANGES_REQUESTED", "Rework this.", "alice");
    comments.push({
      id: 11,
      pull_request_review_id: 10,
      body: "here",
      path: "a.ts",
      created_at: later(1),
      user: { login: "alice" },
    } as ReviewComment);
    addSingle(12, "and here");
    const adapter = await adapterFor();
    const feedback = (await adapter.loadFeedback())?.feedback;
    expect(feedback?.comments.map((c) => c.id)).toEqual([11, 12]);
    expect(feedback?.reviewBody).toBe("Rework this.");
    expect(feedback?.reviewer).toBe("alice");
    await adapter.acknowledge("done");

    // The handled change request does not come back with a later comment.
    addSingle(13, "one more", { user: { login: "bob" } });
    const next = await load();
    expect(next?.comments.map((c) => c.id)).toEqual([13]);
    expect(next?.reviewBody).toBeNull();
    expect(next?.reviewer).toBe("bob");
  });

  test("outsiders, bots, the worker itself and comments from before the watch are left out", async () => {
    writers = ["owner"];
    process.env.GITHUB_BOT_ALIASES = "devintern-ai";
    addSingle(1, "outsider", { user: { login: "mallory" } });
    addSingle(2, "own bot", { user: { login: "devintern-ai[bot]" } });
    addSingle(3, "Answer.\n<!-- devintern:reply -->", { in_reply_to_id: 1 });
    addSingle(4, "too old", { created_at: "2020-01-01T00:00:00Z" });
    expect(await load()).toBeUndefined();
    addSingle(5, "please fix");
    expect((await load())?.comments.map((c) => c.id)).toEqual([5]);
  });

  test("a body-only review and plain conversation comments still need a mention", async () => {
    addReview(20, "COMMENTED", "Looks odd.");
    conversation = [
      {
        id: 30,
        body: "by the way",
        user: { login: "owner" },
        created_at: later(5000),
        updated_at: later(5000),
      },
    ];
    expect(await load()).toBeUndefined();
    addSingle(1, "fix this line");
    const feedback = await load();
    expect(feedback?.comments.map((c) => c.id)).toEqual([1]);
    expect(feedback?.conversationComments).toBeUndefined();
  });
});

describe("exit code of a run with nothing to address", () => {
  test("a worker child exits with the skip code, a manual run with 0", async () => {
    await runAddressReviewCommand([PR_URL]);
    expect(process.exitCode ?? 0).toBe(0);
    process.env[WORKER_CHILD_ENV] = "1";
    await runAddressReviewCommand([PR_URL, "--agent-pr"]);
    expect(process.exitCode).toBe(TASK_SKIP_EXIT_CODE);
  });

  test("the worker reports the skip code as skipped and passes --agent-pr", async () => {
    const entrypoint = join(dir, "child.ts");
    writeFileSync(
      entrypoint,
      `process.exit(process.argv.at(-1) === "--agent-pr" ? ${TASK_SKIP_EXIT_CODE} : 1);\n`,
    );
    const opts = { entrypoint, outputStdio: "ignore" as const };
    expect(await runAddressReviewViaCli("acme/project", 47, { ...opts, agentPr: true })).toBe(
      "skipped",
    );
    expect(await runAddressReviewViaCli("acme/project", 47, opts)).toBe(false);
  });
});
