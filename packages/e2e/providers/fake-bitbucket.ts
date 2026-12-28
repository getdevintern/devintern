/**
 * In-process Bitbucket Cloud (REST 2.0) fake for offline delivery suites.
 *
 * The product client hard-codes `https://api.bitbucket.org/2.0`, so a process
 * reaches this fake through `helpers/bitbucket-api-redirect-preload.cjs`. It
 * serves the one route PR delivery calls:
 *
 * - `POST /2.0/repositories/:workspace/:repo/pullrequests`
 *
 * A test that sets {@link FakeBitbucket.reads} also gets the pull request's
 * description, diff and comments (`fake-bitbucket-pr-reads.ts`).
 *
 * Any other route answers 404 and is kept in
 * {@link FakeBitbucket.unexpectedRequests}. Requests without the per-run token
 * answer 401. The request log keeps method, path with query, status, the parsed JSON body
 * and whether the bearer matched, never a header value.
 */

import { serveBitbucketPrRead } from "./fake-bitbucket-pr-reads";
import type { FakeBitbucketPrReads } from "./fake-bitbucket-pr-reads";

/** One request the fake answered. */
export interface FakeBitbucketRequest {
  method: string;
  path: string;
  status: number;
  /** The `Authorization` header was exactly `Bearer <token>`. */
  bearerMatched: boolean;
  body?: unknown;
}

/** Repository-scoped fake Bitbucket Cloud API on `127.0.0.1:0`. */
export class FakeBitbucket {
  readonly workspace = "e2e-ws";
  readonly repo = "fixture";
  readonly pullRequestId = 7;
  /** The only accepted token; assign another one to revoke it. */
  token = `bb_e2e+/=${crypto.randomUUID().replace(/-/g, "")}`;
  readonly requests: FakeBitbucketRequest[] = [];
  readonly unexpectedRequests: FakeBitbucketRequest[] = [];
  /** When set, PR creation is rejected with Bitbucket's error body carrying it. */
  rejectionMessage?: string;
  /** HTTP status of those rejections. */
  rejectionStatus = 400;
  /** Reject only this many more creations with {@link rejectionMessage}; unset, all of them. */
  rejectionsLeft?: number;
  /** Number each created pull request after the last one, not always {@link pullRequestId}. */
  numberPullRequests = false;
  private created = 0;
  /** Pull request reads to serve; unset, every read is an unexpected request. */
  reads?: FakeBitbucketPrReads;
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.handle(request),
    });
  }

  /** Base URL standing in for `https://api.bitbucket.org`. */
  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** The HTTPS clone URL a checkout of this repository has as `origin`. */
  get remoteUrl(): string {
    return `https://bitbucket.org/${this.workspace}/${this.repo}.git`;
  }

  /** `links.html.href` of the pull request this fake creates. */
  get pullRequestUrl(): string {
    return this.webUrl(this.pullRequestId);
  }

  private webUrl(id: number): string {
    return `https://bitbucket.org/${this.workspace}/${this.repo}/pull-requests/${id}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname + url.search;
    const text = await request.text();
    const entry: FakeBitbucketRequest = {
      method: request.method,
      path,
      status: 200,
      bearerMatched: request.headers.get("authorization") === `Bearer ${this.token}`,
      ...(text ? { body: parseBody(text) } : {}),
    };
    this.requests.push(entry);

    const reply = (status: number, body: unknown): Response => {
      entry.status = status;
      return Response.json(body, { status });
    };
    const failure = (status: number, message: string) =>
      reply(status, { type: "error", error: { message } });

    const repoRoute = `/2.0/repositories/${this.workspace}/${this.repo}`;
    if (this.reads && request.method === "GET") {
      const read = serveBitbucketPrRead(this.reads, url, repoRoute, this.pullRequestId);
      if (read && !entry.bearerMatched) return failure(401, "Access token is invalid");
      if (read) {
        entry.status = read.status;
        return read;
      }
    }
    if (request.method !== "POST" || path !== `${repoRoute}/pullrequests`) {
      this.unexpectedRequests.push(entry);
      return failure(404, "Resource not found");
    }
    if (!entry.bearerMatched) return failure(401, "Access token is invalid");
    if (this.rejectionMessage !== undefined && this.rejectionsLeft !== 0) {
      if (this.rejectionsLeft !== undefined) this.rejectionsLeft--;
      return failure(this.rejectionStatus, this.rejectionMessage);
    }
    const id = this.pullRequestId + (this.numberPullRequests ? this.created++ : 0);
    return reply(201, { type: "pullrequest", id, links: { html: { href: this.webUrl(id) } } });
  }
}

/** Parsed JSON, or the raw text when the client sent something else. */
function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
