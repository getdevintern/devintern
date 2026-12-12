/**
 * Loopback file host standing in for a tracker's upload host
 * (`uploads.linear.app`, GitHub user attachments), a foreign host an issue links
 * to, or the object storage a GitLab upload redirects to. A Linear or GitHub CLI
 * child reaches it through `helpers/linear-uploads-redirect-preload.cjs` or
 * `helpers/github-uploads-redirect-preload.cjs`.
 *
 * Each request records only its path and how its credential header
 * (`Authorization` unless configured) compared to the expected credential;
 * header values are never stored or logged. Full request targets are kept apart
 * in `targets`, to check query strings.
 */

export interface FakeUploadRequest {
  path: string;
  /** `none` also means no other header carried the credential. */
  authorization: "none" | "expected" | "other";
}

type FakeUploadRoute = { body: string } | { location: string } | { status: number };

export class FakeUploadHost {
  /** Every request received, oldest first. */
  readonly requests: FakeUploadRequest[] = [];

  /** Path plus query of every request, in the same order as `requests`. */
  readonly targets: string[] = [];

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

  /** Answer `path` with an error `status`. */
  fail(path: string, status: number): void {
    this.routes.set(path, { status });
  }

  stop(): void {
    this.server.stop(true);
  }

  private handle(request: Request): Response {
    const { pathname: path, search } = new URL(request.url);
    this.targets.push(path + search);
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
    if ("status" in route) return new Response("unavailable", { status: route.status });
    return new Response(route.body);
  }
}
