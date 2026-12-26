/**
 * A delivery that a redelivery already handled must not run again when the
 * server restarts, and an abandoned delivery with no redelivery must still be
 * replayed. Each "restart" boots `startWebhookServer` on the same queue DB.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import type { Server } from "http";
import { tmpdir } from "os";
import { join } from "path";

import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import { GitLabReviewsClient } from "../src/lib/code-host/gitlab/reviews";
import { FEEDBACK_REPLY_MARKER } from "../src/lib/review/feedback-outcomes";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";
import { reviewQueue, runtime } from "../src/lib/webhook/runtime";
import { startWebhookServer } from "../src/webhook-server";

const SECRET = "test-secret";
const ENV_KEYS = [
  "DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST",
  "GITLAB_CODE_HOST_TOKEN",
  "GITLAB_CODE_HOST_URL",
  "WEBHOOK_QUEUE_DB",
];

const repository = { full_name: "acme/widgets", name: "widgets", owner: { login: "acme" } };
const user = { login: "dev", type: "User" };

const reviewPayload = {
  action: "submitted",
  review: { id: 1, body: "@devintern please fix", state: "changes_requested", user },
  pull_request: { number: 7, state: "open", head: { ref: "feature/x" } },
  repository,
};

const commentPayload = {
  action: "created",
  comment: { id: 2, body: "@devintern please fix", user },
  issue: { number: 7, state: "open", pull_request: {}, user },
  repository,
};

/** A failed pipeline with no MR iid matches every registered MR on the branch. */
const pipelinePayload = {
  project: { id: 42, path_with_namespace: "acme/widgets" },
  object_attributes: { id: 80, status: "failed", ref: "feature/a", sha: "abc" },
};

describe("webhook delivery recovery across restarts", () => {
  let dir: string;
  let dbPath: string;
  let server: Server | null = null;
  let saved: Record<string, string | undefined>;
  const spies: { mockRestore: () => void }[] = [];

  /** One entry per attempt to process a GitHub event (its permission lookup). */
  let githubAttempts: number;
  let githubDown: boolean;
  /** MR numbers processed, one entry per attempt. */
  let gitlabAttempts: number[];
  let gitlabDown: Set<number>;
  /** Provider lookups wait on this, so a test can hold a run open. */
  let gate: Promise<void>;
  let openGate: () => void;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "webhook-recovery-"));
    dbPath = join(dir, "queue.db");
    saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.WEBHOOK_QUEUE_DB = dbPath;
    process.env.DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true";
    process.env.GITLAB_CODE_HOST_TOKEN = "test-token";
    delete process.env.GITLAB_CODE_HOST_URL;
    // Create the DB first so startup never copies a legacy database over it.
    new WebhookQueue({ dbPath }).close();

    githubAttempts = 0;
    githubDown = false;
    gitlabAttempts = [];
    gitlabDown = new Set();
    gate = Promise.resolve();
    openGate = () => {};
    spies.push(
      spyOn(GitHubReviewsClient.prototype, "getPullRequestReviewComments").mockResolvedValue([]),
      spyOn(GitHubReviewsClient.prototype, "getBotUsername").mockResolvedValue("devintern"),
      spyOn(GitHubReviewsClient.prototype, "getPullRequest").mockResolvedValue({
        number: 7,
        state: "open",
        head: { ref: "feature/x", sha: "abc" },
        base: { ref: "main" },
      } as Awaited<ReturnType<GitHubReviewsClient["getPullRequest"]>>),
      spyOn(GitHubReviewsClient.prototype, "getCollaboratorPermission").mockImplementation(
        async () => {
          githubAttempts += 1;
          await gate;
          if (githubDown) throw new Error("GitHub API error (503): Service Unavailable");
          // A confirmed denial handles the event without running an agent.
          return { permission: "read" };
        },
      ),
      spyOn(GitLabReviewsClient.prototype, "getChangeRequest").mockImplementation(
        async (_project, number) => {
          gitlabAttempts.push(number);
          await gate;
          if (gitlabDown.has(number)) throw new Error("GitLab API error (503)");
          return { state: "closed" } as Awaited<
            ReturnType<GitLabReviewsClient["getChangeRequest"]>
          >;
        },
      ),
    );
  });

  afterEach(async () => {
    openGate();
    await stop();
    for (const spy of spies.splice(0)) spy.mockRestore();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  /** Boot the server without waiting for recovered runs to finish. */
  async function boot(): Promise<void> {
    server = await startWebhookServer({
      port: 0,
      host: "127.0.0.1",
      webhookSecret: SECRET,
      gitlabWebhookSecret: SECRET,
      autoReview: false,
      validateIp: false,
      debug: false,
    });
    if (!server.listening) await new Promise((resolve) => server!.once("listening", resolve));
  }

  async function start(): Promise<void> {
    await boot();
    await reviewQueue.onIdle();
  }

  async function stop(): Promise<void> {
    if (!server) return;
    await reviewQueue.onIdle();
    await new Promise((resolve) => server!.close(resolve));
    server = null;
    runtime.queue?.close();
    runtime.queue = null;
    runtime.failover = null;
  }

  async function restart(): Promise<void> {
    await stop();
    await start();
  }

  /** Restart and leave the recovered run blocked until `openGate()`. */
  async function restartWithHeldRecovery(): Promise<void> {
    await stop();
    gate = new Promise((resolve) => {
      openGate = resolve;
    });
    await boot();
  }

  function send(path: string, headers: Record<string, string>, body: string): Promise<Response> {
    const address = server!.address();
    if (!address || typeof address === "string") throw new Error("no port");
    return fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST", headers, body });
  }

  /** Wait for processing of an accepted delivery and return the response message. */
  async function accepted(request: Promise<Response>): Promise<string> {
    const response = await request;
    expect(response.status).toBe(200);
    const json = (await response.json()) as { message: string };
    await reviewQueue.onIdle();
    return json.message;
  }

  function sendGithub(eventType: string, payload: unknown): Promise<Response> {
    const body = JSON.stringify(payload);
    return send(
      "/webhooks/github",
      {
        "x-github-event": eventType,
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
      },
      body,
    );
  }

  function github(eventType: string, payload: unknown): Promise<string> {
    return accepted(sendGithub(eventType, payload));
  }

  function sendGitlab(): Promise<Response> {
    return send(
      "/webhooks/gitlab",
      {
        "x-gitlab-event": "Pipeline Hook",
        "x-gitlab-token": SECRET,
        "webhook-id": "delivery-1",
      },
      JSON.stringify(pipelinePayload),
    );
  }

  function gitlab(): Promise<string> {
    return accepted(sendGitlab());
  }

  function registerMergeRequests(...numbers: number[]): void {
    const state = new WorkerState(dbPath);
    for (const number of numbers) {
      state.recordAgentChangeRequest(
        {
          provider: "gitlab",
          instanceUrl: "https://gitlab.com",
          projectId: "42",
          projectPath: "acme/widgets",
          number,
          webUrl: `https://gitlab.com/acme/widgets/-/merge_requests/${number}`,
        },
        { branch: "feature/a" },
      );
    }
    state.close();
  }

  test("a comment the worker posted itself is not processed", async () => {
    await start();
    const body = `> @devintern please fix\n\nNo change made. Yes.\n\n${FEEDBACK_REPLY_MARKER}`;
    const message = await github("issue_comment", {
      ...commentPayload,
      comment: { ...commentPayload.comment, body },
    });
    expect(message).toBe("Comment does not require processing");
    expect(githubAttempts).toBe(0);
  });

  for (const [eventType, payload] of [
    ["pull_request_review", reviewPayload],
    ["issue_comment", commentPayload],
  ] as const) {
    test(`GitHub ${eventType}: a successful redelivery is not run again after restart`, async () => {
      await start();
      githubDown = true;
      await github(eventType, payload);
      githubDown = false;
      await github(eventType, payload);
      expect(githubAttempts).toBe(2);

      await restart();

      expect(githubAttempts).toBe(2);
      expect(runtime.queue!.getPendingEvents()).toEqual([]);
    });

    test(`GitHub ${eventType}: with no redelivery it is replayed once`, async () => {
      await start();
      githubDown = true;
      await github(eventType, payload);
      githubDown = false;

      await restart();
      expect(githubAttempts).toBe(2);
      expect(await github(eventType, payload)).toBe("Duplicate delivery");

      await restart();
      expect(githubAttempts).toBe(2);
    });

    test(`GitHub ${eventType}: a redelivery during recovery is rejected`, async () => {
      await start();
      githubDown = true;
      await github(eventType, payload);
      githubDown = false;
      await restartWithHeldRecovery();

      expect((await sendGithub(eventType, payload)).status).toBe(409);

      openGate();
      await reviewQueue.onIdle();
      expect(githubAttempts).toBe(2);
    });
  }

  test("GitLab: a successful redelivery is not run again after restart", async () => {
    registerMergeRequests(7);
    await start();
    gitlabDown.add(7);
    await gitlab();
    gitlabDown.clear();
    await gitlab();

    await restart();

    expect(gitlabAttempts).toEqual([7, 7]);
    expect(runtime.queue!.getPendingEvents()).toEqual([]);
  });

  test("GitLab: with no redelivery it is replayed once", async () => {
    registerMergeRequests(7);
    await start();
    gitlabDown.add(7);
    await gitlab();
    gitlabDown.clear();

    await restart();
    expect(gitlabAttempts).toEqual([7, 7]);
    expect(await gitlab()).toBe("Duplicate delivery");

    await restart();
    expect(gitlabAttempts).toEqual([7, 7]);
  });

  test("GitLab: a redelivery during recovery is rejected", async () => {
    registerMergeRequests(7);
    await start();
    gitlabDown.add(7);
    await gitlab();
    gitlabDown.clear();
    await restartWithHeldRecovery();

    expect((await sendGitlab()).status).toBe(409);

    openGate();
    await reviewQueue.onIdle();
    expect(gitlabAttempts).toEqual([7, 7]);
  });

  test("GitLab fan-out: a redelivery runs only the unfinished target", async () => {
    registerMergeRequests(7, 8);
    await start();
    gitlabDown.add(8);
    await gitlab();
    await gitlab();
    expect([...gitlabAttempts].sort()).toEqual([7, 8, 8]);
    // The second failure superseded the first row.
    expect(runtime.queue!.getPendingEvents()).toHaveLength(1);

    gitlabDown.clear();
    await gitlab();
    await restart();

    expect([...gitlabAttempts].sort()).toEqual([7, 8, 8, 8]);
    expect(runtime.queue!.getPendingEvents()).toEqual([]);
  });

  test("GitLab fan-out: recovery finishes the delivery without rerunning targets", async () => {
    registerMergeRequests(7, 8);
    await start();
    gitlabDown.add(8);
    await gitlab();
    gitlabDown.clear();

    await restart();

    expect([...gitlabAttempts].sort()).toEqual([7, 8, 8]);
    expect(await gitlab()).toBe("Duplicate delivery");
    expect(gitlabAttempts).toHaveLength(3);
  });

  test("startup removes a queued row whose delivery is already recorded as handled", async () => {
    const queue = new WebhookQueue({ dbPath });
    const delivery = { source: "github", externalId: "delivery-1" };
    queue.markProcessed(delivery.source, delivery.externalId);
    queue.enqueueDelivery(delivery, [{ eventType: "pull_request_review", payload: reviewPayload }]);
    queue.close();

    await start();

    expect(githubAttempts).toBe(0);
    expect(runtime.queue!.getPendingEvents()).toEqual([]);
  });

  test("a database from an older version opens and its rows are still replayed", async () => {
    rmSync(dbPath, { force: true });
    const { Database } = require("bun:sqlite");
    const raw = new Database(dbPath);
    raw.run(`CREATE TABLE webhook_events (
      id TEXT PRIMARY KEY, event_type TEXT NOT NULL, payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)`);
    raw.run(
      `INSERT INTO webhook_events (id, event_type, payload, created_at, updated_at)
       VALUES ('old', 'pull_request_review', ?, 1, 1)`,
      [JSON.stringify(reviewPayload)],
    );
    raw.close();
    const readonly = new WebhookQueue({ dbPath, readonly: true });
    expect(readonly.getPendingEvents().map((event) => event.id)).toEqual(["old"]);
    readonly.close();

    await start();

    expect(githubAttempts).toBe(1);
    expect(runtime.queue!.getPendingEvents()).toEqual([]);
  });
});
