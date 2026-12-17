/**
 * {@link FakeGitHubWorkerPulls} for a stored GitHub App user connection: it
 * accepts one `ghu_` user access token, serves that user on `GET /user`, and
 * keeps the `Authorization` header of every request so a test can prove which
 * token reached GitHub, including requests it refused.
 */

import { FakeGitHubWorkerPulls } from "./fake-github-worker-pulls";

/** The GitHub user behind the accepted token. */
export interface FakeGitHubUser {
  login: string;
  id: number;
  /** Profile name; `null` is a user who set none. */
  name: string | null;
}

interface SeenRequest {
  method: string;
  path: string;
  authorization: string | null;
}

export class FakeGitHubUserToken extends FakeGitHubWorkerPulls {
  private readonly seen: SeenRequest[] = [];

  constructor(
    bare: string,
    baseRef: string,
    accessToken: string,
    private readonly user: FakeGitHubUser,
  ) {
    super(bare, baseRef);
    this.token = accessToken;
  }

  protected override onRequest(request: Request): void {
    this.seen.push({
      method: request.method,
      path: new URL(request.url).pathname,
      authorization: request.headers.get("authorization"),
    });
  }

  protected override userJson(): Record<string, unknown> {
    return { ...this.user, type: "User" };
  }

  /** Requests received, whether or not they were authorized. */
  get requestCount(): number {
    return this.seen.length;
  }

  /**
   * `METHOD /path` of every request that did not carry exactly
   * `Bearer <accessToken>`. Never includes the header, so it is safe to print.
   */
  requestsWithoutToken(accessToken = this.token): string[] {
    return this.seen
      .filter((entry) => entry.authorization !== `Bearer ${accessToken}`)
      .map((entry) => `${entry.method} ${entry.path}`);
  }

  /** Whether any request carried `token` in its `Authorization` header. */
  sawToken(token: string): boolean {
    return this.seen.some((entry) => entry.authorization?.includes(token) ?? false);
  }

  /** How many PR creation requests (`POST /pulls` with a head) carried `accessToken`. */
  pullCreatesWith(accessToken: string): number {
    return this.seen.filter(
      (entry) =>
        entry.method === "POST" &&
        entry.path === `/repos/${this.slug}/pulls` &&
        entry.authorization === `Bearer ${accessToken}`,
    ).length;
  }
}
