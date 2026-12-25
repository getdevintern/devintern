/**
 * A GitHub webhook event whose agent the provider refuses the network of
 * (HTTP 403): the event waits and runs again without using an attempt, and a
 * finished review fix is still pushed when only auto-review is refused.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { Utils } from "../src/lib/utils";
import {
  processIssueCommentWithPersistence,
  processReviewWithPersistence,
} from "../src/lib/webhook/review-pipeline";
import { reviewQueue, runtime } from "../src/lib/webhook/runtime";
import { resetWorkerFailover, startWorkerFailover } from "../src/lib/worker/failover";
import { PROVIDER_BLOCK_COOLDOWN_MS } from "../src/lib/worker/failover-types";
import type {
  IssueCommentEvent,
  PullRequestReviewEvent,
  WebhookServerConfig,
} from "../src/types/github-webhooks";

const BRANCH = "feature/x";
const DELIVERY = { source: "github", externalId: "delivery-1" };

const BLOCKED = agentResult({
  is_error: true,
  api_error_status: 403,
  result:
    "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this " +
    "request came from isn't allowed",
});
const DONE = agentResult({ is_error: false, result: "Done." });
const FINDING = agentResult({
  is_error: false,
  result: JSON.stringify({
    approved: false,
    summary: "One problem.",
    items: [
      { priority: "high", category: "bug", issue: "broken", suggestion: "fix it", file: "a.txt" },
    ],
  }),
});

function agentResult(fields: Record<string, unknown>): string {
  return JSON.stringify({ type: "result", subtype: "success", session_id: "s", ...fields });
}

const repository = { full_name: "acme/widgets" };
const user = { login: "dev", type: "User" };
const review = {
  action: "submitted",
  review: { id: 1, body: "@devintern please fix", state: "changes_requested", user },
  pull_request: {
    number: 7,
    state: "open",
    html_url: "https://github.com/acme/widgets/pull/7",
    head: { ref: BRANCH },
    base: { ref: "main" },
  },
  repository,
} as unknown as PullRequestReviewEvent;
const comment = {
  action: "created",
  issue: { number: 7, user },
  comment: { id: 2, body: "@devintern please fix", user },
  repository,
} as unknown as IssueCommentEvent;

describe("GitHub webhook events under a provider network block", () => {
  let dir: string;
  let worktree: string;
  let queue: WebhookQueue;
  let settled: ReturnType<typeof spyOn>;
  let savedCliPath: string | undefined;
  let savedCodexPath: string | undefined;
  let savedTmpdir: string | undefined;
  const spies: { mockRestore: () => void }[] = [];

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: worktree, encoding: "utf8", stdio: "pipe" }).trim();
  const publishedSubjects = () =>
    git("--git-dir", join(dir, "origin.git"), "log", "--format=%s", `main..${BRANCH}`)
      .split("\n")
      .filter(Boolean);
  const agentRuns = () => readFileSync(join(dir, "runs"), "utf8").split("\n").length - 1;

  /** Claim and queue the delivery like the HTTP handler does. */
  function deliver(eventType: string, payload: unknown): string {
    expect(queue.beginDelivery(DELIVERY.source, DELIVERY.externalId)).toBe("started");
    return queue.enqueueDelivery(DELIVERY, [{ eventType, payload }])[0]!;
  }
  function expectWaiting(id: string): void {
    expect(queue.getEvent(id)).toMatchObject({ status: "pending", attempts: 0 });
    expect(queue.isInFlight(DELIVERY.source, DELIVERY.externalId)).toBe(true);
    expect(settled).not.toHaveBeenCalled();
  }
  async function untilSettled(): Promise<void> {
    for (let i = 0; i < 200 && settled.mock.calls.length === 0; i++) await Bun.sleep(50);
    await reviewQueue.onIdle();
  }

  /** A fake Claude Code; its nth run executes the nth shell step, then the last one. */
  function installAgent(...steps: Array<{ does?: string; reports: string }>): void {
    const cases = steps.map(({ does, reports }, index) => {
      const label = index === steps.length - 1 ? "*" : String(index + 1);
      const code = reports === BLOCKED ? 1 : 0;
      return `${label})\n${does ?? ":"}\ncat <<'END'\n${reports}\nEND\nexit ${code};;`;
    });
    const agent = join(dir, "claude");
    writeFileSync(
      agent,
      `#!/bin/sh\necho run >> '${dir}/runs'\ncase $(($(wc -l < '${dir}/runs'))) in\n${cases.join("\n")}\nesac\n`,
    );
    chmodSync(agent, 0o755);
    process.env.CLAUDE_CLI_PATH = agent;
  }
  const commits = (file: string, subject: string) =>
    `echo x > ${file} && git add ${file} && git commit -q -m '${subject}'`;

  /** How far the failover clock runs behind while a block is recorded. */
  let clockLag = 0;
  /** Record the block in the past, so its cooldown ends shortly after `run`. */
  async function blockedJustBefore(run: () => Promise<void> | void): Promise<void> {
    clockLag = PROVIDER_BLOCK_COOLDOWN_MS - 1_500;
    await run();
    clockLag = 0;
  }

  async function startFailover(raw = "claude-code", persisted?: WebhookQueue) {
    runtime.failover = null;
    return startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw,
      ...(persisted ? { queue: persisted } : {}),
      now: () => Date.now() - clockLag,
      log: () => {},
    });
  }

  beforeEach(() => {
    clockLag = 0;
    savedCliPath = process.env.CLAUDE_CLI_PATH;
    savedCodexPath = process.env.CODEX_CLI_PATH;
    dir = mkdtempSync(join(tmpdir(), "webhook-provider-block-"));
    worktree = join(dir, "worktree");
    writeFileSync(join(dir, "runs"), "");
    // Prompt and auto-review output directories land here and go with it.
    savedTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(dir, "origin.git")]);
    execFileSync("git", ["clone", "-q", join(dir, "origin.git"), worktree], { stdio: "pipe" });
    for (const [key, value] of [
      ["user.email", "test@example.com"],
      ["user.name", "Test"],
      ["commit.gpgsign", "false"],
    ]) {
      git("config", key!, value!);
    }
    git("checkout", "-q", "-B", "main");
    git("commit", "-q", "--allow-empty", "-m", "base");
    git("push", "-q", "origin", "main");
    git("checkout", "-q", "-b", BRANCH);
    git("push", "-q", "-u", "origin", BRANCH);

    queue = new WebhookQueue({ dbPath: join(dir, "queue.db"), maxRetries: 3 });
    runtime.queue = queue;
    settled = spyOn(queue, "completeDelivery");
    const client = GitHubReviewsClient.prototype;
    spies.push(
      spyOn(client, "getPullRequestReviewComments").mockResolvedValue([]),
      spyOn(client, "getBotUsername").mockResolvedValue("devintern"),
      spyOn(client, "getCollaboratorPermission").mockResolvedValue({ permission: "write" }),
      spyOn(client, "getPullRequest").mockResolvedValue({
        ...review.pull_request,
        head: { ref: BRANCH, sha: "" },
      } as never),
      spyOn(Utils, "isGitRepository").mockResolvedValue(true),
      // Like the real one: a rerun starts over from the remote branch.
      spyOn(Utils, "prepareReviewWorktree").mockImplementation(async () => {
        git("reset", "-q", "--hard");
        git("checkout", "-q", "-B", BRANCH, `origin/${BRANCH}`);
        return { success: true, path: worktree };
      }),
      spyOn(Utils, "releaseReviewWorktree").mockImplementation(() => {}),
    );
  });

  afterEach(async () => {
    await reviewQueue.onIdle();
    for (const spy of spies.splice(0)) spy.mockRestore();
    runtime.queue = null;
    runtime.failover = null;
    resetWorkerFailover();
    queue.close();
    if (savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir;
    if (savedCliPath === undefined) delete process.env.CLAUDE_CLI_PATH;
    else process.env.CLAUDE_CLI_PATH = savedCliPath;
    if (savedCodexPath === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = savedCodexPath;
    rmSync(dir, { recursive: true, force: true });
  });

  const config = (autoReview = false) =>
    ({ autoReview, autoReviewMaxIterations: 2, debug: false }) as WebhookServerConfig;

  test.each([
    [
      "review",
      "pull_request_review",
      review,
      (id: string) => processReviewWithPersistence(id, review, config(), DELIVERY),
    ],
    [
      "PR comment",
      "issue_comment",
      comment,
      (id: string) => processIssueCommentWithPersistence(id, comment, config(), DELIVERY),
    ],
  ])(
    "a blocked %s waits without an attempt, then runs again and settles once",
    async (_name, type, event, run) => {
      installAgent({ reports: BLOCKED }, { does: commits("a.txt", "review fix"), reports: DONE });
      const failover = await startFailover();
      const id = deliver(type, event);

      await blockedJustBefore(() => run(id));

      expect(agentRuns()).toBe(1);
      expectWaiting(id);
      expect(failover.windows()).toEqual({});

      await untilSettled();
      expect(agentRuns()).toBe(2);
      expect(publishedSubjects()).toEqual(["review fix"]);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(queue.getEvent(id)).toBeNull();
      expect(queue.beginDelivery(DELIVERY.source, DELIVERY.externalId)).toBe("handled");
    },
    20_000,
  );

  test("an event that arrives during a block is held before any agent starts", async () => {
    installAgent({ does: commits("a.txt", "review fix"), reports: DONE });
    const failover = await startFailover();
    await blockedJustBefore(() => void failover.reportProviderBlocked("claude-code"));
    const id = deliver("pull_request_review", review);

    await processReviewWithPersistence(id, review, config(), DELIVERY);

    expect(agentRuns()).toBe(0);
    expectWaiting(id);

    await untilSettled();
    expect(agentRuns()).toBe(1);
    expect(settled).toHaveBeenCalledTimes(1);
  }, 20_000);

  test.each([
    ["with persisted failover state", true],
    ["without persisted failover state", false],
  ])(
    "a fallback takes over during a block and the primary returns after it, %s",
    async (_name, persisted) => {
      installAgent({ reports: BLOCKED }, { reports: DONE });
      const fallback = join(dir, "codex");
      writeFileSync(fallback, `#!/bin/sh\necho run >> '${dir}/fallback-runs'\necho Done.\n`);
      chmodSync(fallback, 0o755);
      process.env.CODEX_CLI_PATH = fallback;
      const fallbackRuns = () =>
        readFileSync(join(dir, "fallback-runs"), "utf8").split("\n").length - 1;
      const failover = await startFailover("claude-code,codex", persisted ? queue : undefined);
      const sendReview = () =>
        processReviewWithPersistence(
          queue.enqueue("pull_request_review", review),
          review,
          config(),
        );
      const sendComment = () =>
        processIssueCommentWithPersistence(
          queue.enqueue("issue_comment", comment),
          comment,
          config(),
        );

      await sendReview();
      await reviewQueue.onIdle();
      expect([agentRuns(), fallbackRuns()]).toEqual([1, 1]);

      // Still blocked: stay on the fallback.
      await sendComment();
      expect([agentRuns(), fallbackRuns()]).toEqual([1, 2]);

      // The block ends with no timer, health check or quota report to notice it.
      clockLag = -(PROVIDER_BLOCK_COOLDOWN_MS + 1_000);
      expect(failover.activeName).toBe("codex");
      await (persisted ? sendReview() : sendComment());
      expect([agentRuns(), fallbackRuns()]).toEqual([2, 2]);
      expect(failover.activeName).toBe("claude-code");
    },
    20_000,
  );

  test.each([
    ["the first review is refused", [{ reports: BLOCKED }]],
    [
      "a later pass is refused after an unvalidated fix",
      [
        { reports: FINDING },
        { does: commits("partial.txt", "partial auto-review fix"), reports: DONE },
        { does: "echo x > leftover.txt; git checkout -q --detach", reports: BLOCKED },
      ],
    ],
  ])(
    "the finished fix is pushed when %s",
    async (_name, autoReviewSteps) => {
      installAgent({ does: commits("a.txt", "review fix"), reports: DONE }, ...autoReviewSteps);
      const failover = await startFailover();
      const id = queue.enqueue("pull_request_review", review);

      await processReviewWithPersistence(id, review, config(true));

      expect(agentRuns()).toBe(1 + autoReviewSteps.length);
      expect(publishedSubjects()).toEqual(["review fix"]);
      expect(git("status", "--porcelain")).toBe("");
      expect(queue.getEvent(id)).toBeNull();
      // The refusal is recorded, so the next event waits for the network.
      expect(failover.manager.isNetworkBlocked("claude-code")).toBe(true);
    },
    20_000,
  );
});
