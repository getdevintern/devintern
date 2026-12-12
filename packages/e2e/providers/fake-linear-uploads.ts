/**
 * Loopback file host standing in for a tracker's upload host
 * (`uploads.linear.app`, GitHub user attachments) or for a foreign host an issue
 * links to. A CLI child reaches it through
 * `helpers/linear-uploads-redirect-preload.cjs` or
 * `helpers/github-uploads-redirect-preload.cjs`.
 *
 * Each request records only its path and how its `Authorization` header
 * compared to the expected credential; header values are never stored or logged.
 * Full request targets are kept apart in `targets`, to check query strings.
 */

export interface FakeUploadRequest {
  path: string;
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

  /** @param credential - The `Authorization` value that counts as `expected`. */
  constructor(private readonly credential: string) {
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
    const header = request.headers.get("authorization");
    this.requests.push({
      path,
      authorization: header === null ? "none" : header === this.credential ? "expected" : "other",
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
