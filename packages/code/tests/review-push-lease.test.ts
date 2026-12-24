/**
 * Review feedback that asks for a rebase must still be published. Both review
 * paths (`address-review` and the webhook pipeline) run for real against a bare
 * remote, with a shell script as the agent CLI.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { execSync } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { Utils } from "../src/lib/utils";
import { processReviewWithPersistence } from "../src/lib/webhook/review-pipeline";
import { reviewQueue, runtime } from "../src/lib/webhook/runtime";
import { ensureWorkerFailover, WorkerFailover } from "../src/lib/worker/failover";
import type { PullRequestReviewEvent, WebhookServerConfig } from "../src/types/github-webhooks";

const realFactory = { ...(await import("../src/lib/code-host/review-provider-factory")) };
const BRANCH = "feature/dev-1";

mock.module("../src/lib/code-host/review-provider-factory", () => ({
  createReviewAdapter: async () => ({
    change: { title: "PR", state: "open", head: { ref: BRANCH, sha: "head" } },
    gitAuthor: undefined,
    loadFeedback: async () => ({
      feedback: {
        prNumber: 7,
        prTitle: "PR",
        repository: "acme/widgets",
        branch: BRANCH,
        reviewer: "dev",
        reviewState: "changes_requested",
        reviewBody: "please rebase on main",
        comments: [],
      },
      stageSummary: "feedback",
      stageDetail: {},
    }),
    beforePush: async () => {},
    acknowledge: async () => {},
  }),
}));

const { addressReview } = await import("../src/lib/review/address");

afterAll(() => {
  mock.module("../src/lib/code-host/review-provider-factory", () => ({ ...realFactory }));
});

function git(cwd: string, command: string): string {
  return execSync(`git ${command}`, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function writeScript(path: string, lines: string[]): void {
  writeFileSync(path, ["#!/bin/sh", ...lines, ""].join("\n"), "utf8");
  chmodSync(path, 0o755);
}

// One path for every test: the webhook runtime caches the resolved agent CLI.
const dir = mkdtempSync(join(tmpdir(), "review-push-lease-"));
let remote: string;
let work: string;
let other: string;
let queue: WebhookQueue;
let publishedSha: string;
const spies: { mockRestore: () => void }[] = [];
const savedEnv = { ...process.env };

function configure(cwd: string): void {
  git(cwd, "config user.email test@test.com");
  git(cwd, "config user.name Test");
  git(cwd, "config commit.gpgsign false");
}

function commitFile(cwd: string, file: string): void {
  writeFileSync(join(cwd, file), `${file}\n`, "utf8");
  git(cwd, `add ${file}`);
  git(cwd, `commit -m ${file}`);
}

beforeEach(() => {
  mkdirSync(dir, { recursive: true });
  remote = join(dir, "remote.git");
  work = join(dir, "work");
  other = join(dir, "other");
  git(dir, `init --bare -b main ${remote}`);
  git(dir, `clone ${remote} ${work}`);
  configure(work);
  git(work, "checkout -b main");
  commitFile(work, "README.md");
  git(work, "push origin main");
  git(work, `checkout -b ${BRANCH}`);
  commitFile(work, "feature.txt");
  git(work, `push -u origin ${BRANCH}`);
  publishedSha = git(work, "rev-parse HEAD");
  // main moves on, so a rebase rewrites the published commit.
  git(dir, `clone ${remote} ${other}`);
  configure(other);
  commitFile(other, "upstream.txt");
  git(other, "push origin main");

  // First agent session addresses the review; later ones fix the pre-push hook.
  writeScript(join(dir, "agent"), [
    `if [ -f "${dir}/reviewed" ]; then exec "${dir}/fix.sh"; fi`,
    `touch "${dir}/reviewed"`,
    `exec "${dir}/review.sh"`,
  ]);
  writeReviewScript([]);
  writeScript(join(dir, "fix.sh"), [
    "echo fixed > hook-fix.txt",
    "git add hook-fix.txt",
    "git commit -q --amend --no-edit",
  ]);

  process.env.AGENT_HARNESS = "claude-code";
  process.env.AGENT_CLI_PATH = join(dir, "agent");
  process.env.AGENT_SANDBOX = "none";
  process.env.DEVINTERN_OUTPUT_DIR = join(dir, "out");
  process.env.GITHUB_TOKEN = "test-token";
  process.env.HOOK_RETRIES = "2";

  queue = new WebhookQueue({ dbPath: join(dir, "queue.db"), maxRetries: 1 });
  runtime.queue = queue;
  spies.push(
    spyOn(Utils, "isGitRepository").mockResolvedValue(true),
    spyOn(Utils, "prepareReviewWorktree").mockImplementation(async () => ({
      success: true,
      path: work,
    })),
    spyOn(GitHubReviewsClient.prototype, "getPullRequestReviewComments").mockResolvedValue([]),
    spyOn(GitHubReviewsClient.prototype, "getBotUsername").mockResolvedValue("devintern"),
    spyOn(GitHubReviewsClient.prototype, "getCollaboratorPermission").mockResolvedValue({
      permission: "write",
    }),
  );
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  queue.close();
  runtime.queue = null;
  for (const key of [
    "AGENT_HARNESS",
    "AGENT_CLI_PATH",
    "CODEX_CLI_PATH",
    "CLAUDE_CODE_CLI_PATH",
    "AGENT_SANDBOX",
    "DEVINTERN_OUTPUT_DIR",
    "GITHUB_TOKEN",
    "HOOK_RETRIES",
  ]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

/** The review agent rebases the PR branch after running `before`. */
function writeReviewScript(before: string[]): void {
  writeScript(join(dir, "review.sh"), [
    "set -e",
    ...before,
    "git fetch -q origin main",
    "git rebase -q FETCH_HEAD",
  ]);
}

/**
 * Pre-push hook that rejects the branch until the fixer's file exists, after
 * letting the first `passes` runs through.
 */
function installFailingHook(passes: number): void {
  writeScript(join(work, ".git", "hooks", "pre-push"), [
    "[ -f hook-fix.txt ] && exit 0",
    `echo run >> "${dir}/hook-runs"`,
    `[ "$(wc -l < "${dir}/hook-runs")" -le ${passes} ] && exit 0`,
    "echo 'lint failed'",
    "exit 1",
  ]);
}

async function runWebhookReview(): Promise<void> {
  const event = {
    action: "submitted",
    review: {
      id: 1,
      body: "@devintern please rebase",
      state: "changes_requested",
      user: { login: "dev", type: "User" },
    },
    pull_request: {
      number: 7,
      title: "PR",
      state: "open",
      html_url: "https://github.com/acme/widgets/pull/7",
      head: { ref: BRANCH },
      base: { ref: "main" },
    },
    repository: { full_name: "acme/widgets" },
  } as unknown as PullRequestReviewEvent;
  const config = {
    autoReview: false,
    autoReviewMaxIterations: 0,
    debug: false,
  } as WebhookServerConfig;
  await processReviewWithPersistence(queue.enqueue("pull_request_review", event), event, config);
}

const remoteTip = () => git(remote, `rev-parse ${BRANCH}`);
const remoteFiles = () => git(remote, `ls-tree --name-only ${BRANCH}`).split("\n");

describe.each([
  { path: "address-review", run: () => addressReview("https://github.com/acme/widgets/pull/7") },
  { path: "webhook review", run: runWebhookReview },
])("$path publishing a rebased PR branch", ({ path, run }) => {
  test("publishes the rebase with a lease when origin is unchanged", async () => {
    await run();

    expect(remoteTip()).not.toBe(publishedSha);
    expect(remoteTip()).toBe(git(work, "rev-parse HEAD"));
    expect(remoteFiles()).toContain("upstream.txt");
  });

  test("refuses to overwrite a commit someone else pushed during the run", async () => {
    writeReviewScript([
      `git -C "${other}" fetch -q origin`,
      `git -C "${other}" checkout -q ${BRANCH}`,
      `echo theirs > "${other}/theirs.txt"`,
      `git -C "${other}" add theirs.txt`,
      `git -C "${other}" commit -qm theirs`,
      `git -C "${other}" push -q origin ${BRANCH}`,
    ]);

    // The CLI rejects; the webhook pipeline records the failure and returns.
    const outcome = run();
    if (path === "address-review") await expect(outcome).rejects.toThrow("branch diverged");
    else await outcome;

    expect(remoteTip()).toBe(git(other, "rev-parse HEAD"));
    expect(remoteFiles()).toContain("theirs.txt");
  });

  // The webhook path validates the hook locally before it pushes, so it reaches
  // the fixer from two places; `passes: 1` gets past the validation.
  test.each(path === "address-review" ? [{ passes: 0 }] : [{ passes: 0 }, { passes: 1 }])(
    "fixes a failing pre-push hook and still publishes (after $passes passing run(s))",
    async ({ passes }) => {
      installFailingHook(passes);

      await run();

      expect(existsSync(join(dir, "hook-runs"))).toBe(true);
      expect(readFileSync(join(dir, "hook-runs"), "utf8")).toContain("run");
      expect(remoteTip()).toBe(git(work, "rev-parse HEAD"));
      expect(remoteFiles()).toContain("hook-fix.txt");
      expect(remoteFiles()).toContain("upstream.txt");
    },
  );
});

test("a completed webhook review forgets the harness's unconfirmed text limit", async () => {
  const { manager } = ensureWorkerFailover();
  manager.setLimitState("claude-code", {
    source: "text",
    confirmed: false,
    unconfirmedUntilMs: Date.now() - 1,
  });

  await runWebhookReview();

  expect(remoteTip()).not.toBe(publishedSha);
  expect(manager.limitState("claude-code")).toBeUndefined();
});

describe("a limit reported after the primary's window ended mid-run", () => {
  const HOUR = 3_600_000;
  let failover: WorkerFailover;

  beforeEach(() => {
    process.env.AGENT_HARNESS = "codex,claude-code";
    delete process.env.AGENT_CLI_PATH;
    process.env.CODEX_CLI_PATH = join(dir, "agent");
    process.env.CLAUDE_CODE_CLI_PATH = join(dir, "agent");
    failover = new WorkerFailover({ checkInstalled: false, log: () => {} });
    runtime.failover = failover;
    // Keeps the requeued review from running.
    reviewQueue.pause();
  });

  afterEach(() => {
    reviewQueue.clear();
    reviewQueue.start();
    failover.stop();
    runtime.failover = null;
  });

  test.each([
    { turn: "review", script: "review.sh" },
    { turn: "hook repair", script: "fix.sh" },
  ])("is charged to the fallback that ran the $turn turn", async ({ script }) => {
    const resetMs = Math.floor(Date.now() / 1000) * 1000 + 5 * HOUR;
    const started = join(dir, "started");
    const release = join(dir, "release");
    const events = [
      {
        type: "rate_limit_event",
        session_id: "s1",
        rate_limit_info: {
          status: "rejected",
          rateLimitType: "five_hour",
          resetsAt: resetMs / 1000,
        },
      },
      {
        type: "result",
        session_id: "s1",
        is_error: true,
        api_error_status: 429,
        api_error: "usage_limit_reached",
        result: "Request refused",
      },
    ];
    if (script === "fix.sh") installFailingHook(0);
    writeScript(join(dir, script), [
      `touch "${started}"`,
      `while [ ! -f "${release}" ]; do sleep 0.02; done`,
      ...events.map((event) => `echo '${JSON.stringify(event)}'`),
      "exit 1",
    ]);
    failover.reportFromHint({ untilMs: Date.now() + HOUR, source: "event" }, "codex");
    expect(failover.activeName).toBe("claude-code");

    const run = runWebhookReview();
    while (!existsSync(started)) await Bun.sleep(10);
    // Same effect as the failback timer: the primary is active again.
    expect(failover.clearLimit("codex")).toBe("codex");
    writeFileSync(release, "");
    await run;

    expect(failover.windows()).toEqual({ "claude-code": resetMs });
    expect(failover.activeName).toBe("codex");
    expect(reviewQueue.size).toBe(1);
  });
});
