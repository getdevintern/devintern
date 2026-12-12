/**
 * Loopback file host standing in for `uploads.linear.app`, a foreign host an
 * issue links to, or the object storage a GitLab upload redirects to. A Linear
 * CLI child reaches it through `helpers/linear-uploads-redirect-preload.cjs`.
 *
 * Each request records only its path and how its credential header
 * (`Authorization` unless configured) compared to the expected credential;
 * header values are never stored or logged.
 */

export interface FakeUploadRequest {
  path: string;
  /** `none` also means no other header carried the credential. */
  authorization: "none" | "expected" | "other";
}

type FakeUploadRoute = { body: string } | { location: string };

export class FakeUploadHost {
  /** Every request received, oldest first. */
  readonly requests: FakeUploadRequest[] = [];

  private readonly routes = new Map<string, FakeUploadRoute>();
  private readonly server: ReturnType<typeof Bun.serve>;

  /**
   * @param credential - The header value that counts as `expected`.
   * @param header - Header the product sends the credential in.
   */
  constructor(
    private readonly credential: string,
    private readonly header = "authorization",
  ) {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.handle(request),
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** Serve `body` with HTTP 200 at `path`. */
  file(path: string, body: string): void {
    this.routes.set(path, { body });
  }

  /** Answer `path` with a 302 to `location`. */
  redirect(path: string, location: string): void {
    this.routes.set(path, { location });
  }

  stop(): void {
    this.server.stop(true);
  }

  private handle(request: Request): Response {
    const path = new URL(request.url).pathname;
    const header = request.headers.get(this.header);
    const carried = [...request.headers.values()].some((value) => value.includes(this.credential));
    this.requests.push({
      path,
      authorization: header === this.credential ? "expected" : carried || header ? "other" : "none",
    });
    const route = this.routes.get(path);
    if (!route) return new Response("not found", { status: 404 });
    if ("location" in route) {
      return new Response(null, { status: 302, headers: { location: route.location } });
    }
    return new Response(route.body);
  }
}
