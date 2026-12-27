/**
 * Offline scenario for signed GitHub deliveries to `devintern webhook serve`.
 *
 * Reuses {@link GitHubStandaloneScenario} (seeded bare repository, checkout
 * whose `origin` is `https://github.com/e2e-org/fixture.git`, loopback
 * `FakeGitHubWorkerPulls` reached through the fetch preload, deterministic
 * agent) and runs the built CLI's `webhook serve` from that checkout with the
 * review queue live. The token's user is a `Bot` so the `@mention` gate has a
 * bot name to look for. A logging `git` wrapper records every argv so tests can
 * assert the push was a fast-forward. Deliveries are signed with
 * `X-Hub-Signature-256`. Secrets are per run and never printed.
 */

import { Database } from "bun:sqlite";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join, relative } from "node:path";
import { inflateSync } from "node:zlib";
import { FAKE_GITHUB_LOGIN } from "../providers/fake-github-pulls";
import { GitHubStandaloneScenario } from "./github-standalone-scenario";
import { AGENT_BRANCH, BASE_BRANCH } from "./gitlab-webhook-scenario";
import { containsSecret } from "./notification-delivery";
import { checkedCommand } from "./process";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { WebhookServerFixture } from "./webhook-server";

const WAIT_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 100;
/** Git stores these zlib-compressed, so they are inflated before a secret scan. */
const LOOSE_GIT_OBJECT = /\/objects\/[0-9a-f]{2}\/[0-9a-f]{38,}$/;
/** How long to watch for something that must NOT happen after a delivery settles. */
export const QUIET_PERIOD_MS = 1_500;

export const REVIEWER_LOGIN = "e2e-reviewer";
/** The mention that addresses the fake token's bot user. */
export const BOT_MENTION = `@${FAKE_GITHUB_LOGIN}`;

export interface GitHubDelivery {
  status: number;
  body: { success?: boolean; message?: string; error?: string; eventId?: string };
  deliveryId: string;
}

export interface GitHubReviewPayloadOptions {
  /** `dismissed` also sends GitHub's `dismissed` action instead of `submitted`. */
  state?: "changes_requested" | "approved" | "commented" | "dismissed";
  body?: string;
  reviewId?: number;
  reviewerType?: "User" | "Bot";
  prNumber?: number;
  /**
   * State of the pull request (default `open`). GitHub leaves `merged` out of
   * review payloads, so a merged PR is `closed` with a `merged_at`.
   */
  pullState?: "open" | "closed" | "merged";
}

export class GitHubWebhookScenario {
  readonly standalone = new GitHubStandaloneScenario();
  readonly webhookSecret = `e2e-gh-${randomBytes(24).toString("hex")}`;
  server!: WebhookServerFixture;
  gitLogPath = "";
  private omitEnv: readonly string[] = [];
  private proxy: RecordingProxy | undefined;

  get github() {
    return this.standalone.github;
  }

  /**
   * Seed everything, then start `webhook serve` with the review queue live.
   * `prBranch` serves PR #7 from a new branch at the agent branch's head
   * instead; `env` is added to the server environment and `omitEnv` removed
   * from it. `prepare` runs on the seeded checkout before the server starts.
   * `recordEgress` sends non-loopback requests to a refusing proxy, see
   * {@link egress}.
   */
  async open(
    options: {
      prBranch?: string;
      env?: Record<string, string>;
      omitEnv?: readonly string[];
      prepare?: () => void;
      recordEgress?: boolean;
    } = {},
  ): Promise<void> {
    const s = this.standalone;
    await s.open();
    s.github.userType = "Bot";
    if (options.prBranch) {
      await checkedCommand(
        [s.gitBin, "--git-dir", s.remote, "branch", options.prBranch, AGENT_BRANCH],
        s.root,
        s.env,
      );
      s.github.servePull(options.prBranch, BASE_BRANCH);
    }
    if (options.recordEgress) {
      this.proxy = await startRecordingProxy();
      Object.assign(s.env, proxyEnvironment(this.proxy.url));
    }
    Object.assign(s.env, options.env);
    this.omitEnv = options.omitEnv ?? [];
    this.installGitLog();
    options.prepare?.();
    this.server = await this.startServer();
  }

  /** Stop `webhook serve` and start it again on the same checkout and queue DB. */
  async restartServer(): Promise<void> {
    await this.server.stop();
    this.server = await this.startServer();
  }

  private startServer(): Promise<WebhookServerFixture> {
    const s = this.standalone;
    return WebhookServerFixture.start({
      root: s.root,
      env: s.env,
      omitEnv: this.omitEnv,
      cwd: s.seed,
      webhookSecret: this.webhookSecret,
    });
  }

  /** Put a logging `git` wrapper ahead of the rewrite wrapper on PATH. */
  private installGitLog(): void {
    const s = this.standalone;
    const dir = join(s.root, "git-log-bin");
    mkdirSync(dir, { recursive: true });
    this.gitLogPath = join(dir, "git-argv.log");
    const next = Bun.which("git", { PATH: s.env.PATH });
    if (!next) throw new Error("git wrapper not found on the scenario PATH");
    const wrapper = join(dir, "git");
    writeFileSync(
      wrapper,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${this.gitLogPath}'\nexec '${next}' "$@"\n`,
      { mode: 0o700 },
    );
    chmodSync(wrapper, 0o700);
    s.env.PATH = `${dir}${delimiter}${s.env.PATH}`;
  }

  /** Hosts the server and its children tried to reach beyond loopback. */
  egress(): string[] {
    if (!this.proxy) throw new Error("open the scenario with recordEgress to observe egress");
    return this.proxy.requests().map((request) => request.host);
  }

  /** Every `git` argv line the server's children ran. */
  gitLines(): string[] {
    return existsSync(this.gitLogPath)
      ? readFileSync(this.gitLogPath, "utf8").split("\n").filter(Boolean)
      : [];
  }

  /** `git push` argv lines. */
  pushLines(): string[] {
    return this.gitLines().filter((line) => line === "push" || line.startsWith("push "));
  }

  /** `pull_request_review` payload for PR #7 (or `prNumber`). */
  reviewPayload(options: GitHubReviewPayloadOptions = {}): Record<string, unknown> {
    const { github } = this;
    const number = options.prNumber ?? github.number;
    const repository = {
      id: 42,
      name: github.repo,
      full_name: github.slug,
      private: false,
      owner: { login: github.owner, id: 1, avatar_url: "", type: "Organization" },
      html_url: `https://github.com/${github.slug}`,
      default_branch: github.pr.baseRef,
    };
    const reviewer = {
      login: REVIEWER_LOGIN,
      id: 2,
      avatar_url: "",
      type: options.reviewerType ?? "User",
    };
    const reviewId = options.reviewId ?? 9001;
    const pullState = options.pullState ?? "open";
    return {
      action: options.state === "dismissed" ? "dismissed" : "submitted",
      review: {
        id: reviewId,
        user: reviewer,
        body: options.body ?? `${BOT_MENTION} please address the inline comment`,
        state: options.state ?? "changes_requested",
        commit_id: github.pr.headSha,
        submitted_at: new Date().toISOString(),
        html_url: `${github.prUrl}#pullrequestreview-${reviewId}`,
      },
      pull_request: {
        number,
        title: "Update greeting",
        body: null,
        ...(pullState === "open"
          ? { state: "open", merged: false }
          : {
              state: "closed",
              merged_at: pullState === "merged" ? new Date().toISOString() : null,
            }),
        html_url: `https://github.com/${github.slug}/pull/${number}`,
        user: { login: FAKE_GITHUB_LOGIN, id: 1, avatar_url: "", type: "Bot" },
        head: { ref: github.pr.headRef, sha: github.pr.headSha, repo: repository },
        base: { ref: github.pr.baseRef, sha: github.pr.baseSha, repo: repository },
      },
      repository,
      sender: reviewer,
    };
  }

  /** `issue_comment` payload: a top-level comment on PR #7. */
  issueCommentPayload(
    body: string,
    options: { authorType?: "User" | "Bot" } = {},
  ): Record<string, unknown> {
    const { github } = this;
    const author = {
      login: REVIEWER_LOGIN,
      id: 2,
      avatar_url: "",
      type: options.authorType ?? "User",
    };
    return {
      action: "created",
      issue: {
        number: github.number,
        title: "Update greeting",
        state: "open",
        user: { login: FAKE_GITHUB_LOGIN, id: 1, avatar_url: "", type: "Bot" },
        pull_request: {
          url: `https://api.github.com/repos/${github.slug}/pulls/${github.number}`,
          html_url: github.prUrl,
        },
      },
      comment: {
        id: 7001,
        body,
        user: author,
        html_url: `${github.prUrl}#issuecomment-7001`,
        created_at: new Date().toISOString(),
      },
      repository: (this.reviewPayload().repository as Record<string, unknown>) ?? {},
      sender: author,
    };
  }

  /**
   * POST one signed delivery to `/webhooks/github`. `headers` are added last,
   * e.g. a proxy's client address or a wrong signature.
   */
  async deliver(
    event: "pull_request_review" | "issue_comment" | "pull_request_review_comment",
    payload: unknown,
    deliveryId: string = randomUUID(),
    headers: Record<string, string> = {},
  ): Promise<GitHubDelivery> {
    const body = JSON.stringify(payload);
    const signature = `sha256=${createHmac("sha256", this.webhookSecret).update(body).digest("hex")}`;
    const response = await fetch(`${this.server.baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": deliveryId,
        "x-hub-signature-256": signature,
        ...headers,
      },
      body,
    });
    return {
      status: response.status,
      body: (await response.json()) as GitHubDelivery["body"],
      deliveryId,
    };
  }

  /** `processed_events` has the delivery id under source `github`. */
  deliverySettled(deliveryId: string): boolean {
    const db = new Database(this.server.queueDbPath, { readonly: true });
    try {
      db.run("PRAGMA busy_timeout = 5000");
      return (
        db
          .query("SELECT 1 FROM processed_events WHERE source = 'github' AND external_id = ?")
          .get(deliveryId) !== null
      );
    } catch {
      return false;
    } finally {
      db.close();
    }
  }

  /** Statuses of the `webhook_events` rows still in the queue (completed rows are removed). */
  queuedEventStatuses(): string[] {
    const db = new Database(this.server.queueDbPath, { readonly: true });
    try {
      db.run("PRAGMA busy_timeout = 5000");
      return (
        db.query("SELECT status FROM webhook_events ORDER BY created_at").all() as Array<{
          status: string;
        }>
      ).map((row) => row.status);
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  /** Run records the server wrote, oldest first. */
  runs(): Array<{ status: string; outcome_reason: string | null; failure_stage: string | null }> {
    const db = new Database(this.server.queueDbPath, { readonly: true });
    try {
      db.run("PRAGMA busy_timeout = 5000");
      return db
        .query("SELECT status, outcome_reason, failure_stage FROM runs ORDER BY id")
        .all() as ReturnType<GitHubWebhookScenario["runs"]>;
    } finally {
      db.close();
    }
  }

  /** The token, the webhook secret, and the credentials of a configured GitHub App. */
  private secrets(): string[] {
    return [this.github.token, this.webhookSecret, ...(this.github.app?.secrets() ?? [])];
  }

  /** Server output with every secret redacted, plus the fake's request log. */
  diagnostics(): string {
    const redact = (text: string) =>
      this.secrets().reduce(
        (out, secret) =>
          out.split(secret).join("[redacted]").split(encodeURIComponent(secret)).join("[redacted]"),
        text,
      );
    const out = `stdout:\n${this.server.stdout}\nstderr:\n${this.server.stderr}`;
    return [
      ...redact(out).split("\n").slice(-120),
      `github requests: ${JSON.stringify(this.github.requests)}`,
      `github unexpected: ${JSON.stringify(this.github.unexpectedRequests)}`,
    ].join("\n");
  }

  async waitFor(label: string, condition: () => boolean, timeoutMs = WAIT_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (condition()) return;
      await Bun.sleep(POLL_INTERVAL_MS);
    }
    throw new Error(`timed out waiting for ${label}\n${this.diagnostics()}`);
  }

  /** Secrets the server output contains, raw or URL-encoded. */
  secretsInOutput(): string[] {
    const output = `${this.server.stdout}\n${this.server.stderr}`;
    return this.secrets().filter(
      (secret) => output.includes(secret) || output.includes(encodeURIComponent(secret)),
    );
  }

  /**
   * Files under the scenario root (git argv log, agent invocations, state DB,
   * checkouts, bare remote) holding a secret, raw or URL-encoded. No file is
   * exempt; an App key file the test wrote is reported too.
   */
  secretsInFiles(): string[] {
    const { root } = this.standalone;
    const secrets = this.secrets();
    return readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => {
        const bytes = readFileSync(path);
        const content = LOOSE_GIT_OBJECT.test(path) ? inflateSync(bytes) : bytes;
        return containsSecret(content.toString("latin1"), secrets);
      })
      .map((path) => relative(root, path));
  }

  /** Stop the server and the fake and remove the root; throw listing anything left. */
  async dispose(): Promise<void> {
    const errors: unknown[] = [];
    try {
      await this.server?.dispose();
    } catch (error) {
      errors.push(error);
    }
    try {
      await this.proxy?.close();
    } catch (error) {
      errors.push(error);
    }
    try {
      this.standalone.dispose();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) throw new AggregateError(errors, "GitHub webhook cleanup failed");
  }
}
