/**
 * In-process fake of the Datadog Error Tracking API: the issue search and the
 * issue details with samples, as documented at
 * https://docs.datadoghq.com/api/latest/error-tracking/. It is independent of
 * the production client, so a wrong path, body, or response field fails
 * instead of being mirrored by shared code.
 *
 * Requests it does not implement get a 404 and are recorded in
 * `unexpectedRequests`; a write to an issue would land there. It binds
 * `127.0.0.1:0` and never makes outbound requests. Received tokens are
 * compared, never logged.
 *
 * The details route alone can be held open (`holdDetails`) or fail
 * (`detailsFailure`); both are off by default, and the read is recorded first.
 */

export interface FakeDatadogFrame {
  text: string;
  filepath?: string;
  line?: number;
}

export interface FakeDatadogIssue {
  id: string;
  errorType: string;
  errorMessage: string;
  filePath: string;
  functionName: string;
  service: string;
  totalCount: number;
  /** ISO time of the latest regression; omitted from the payload when unset. */
  regressedAt?: string;
  frames: FakeDatadogFrame[];
  /** Raw sample event, which the product must never use. */
  event: Record<string, unknown>;
}

export interface FakeDatadogSearch {
  /** Datadog API host the client addressed, from the redirect preload. */
  host: string | null;
  include: string | null;
  query: unknown;
  from: unknown;
  to: unknown;
  persona: unknown;
  states: unknown;
}

const DEFAULT_ISSUE: FakeDatadogIssue = {
  id: "c1726a66-1f64-11ee-b338-da7ad0900002",
  errorType: "TypeError",
  errorMessage: "cannot read properties of undefined (reading 'greeting')",
  filePath: "src/greeting.ts",
  functionName: "greet",
  service: "e2e-service",
  totalCount: 12,
  frames: [{ text: "at greet", filepath: "src/greeting.ts", line: 1 }],
  event: {},
};

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export class FakeDatadogServer {
  readonly unexpectedRequests: string[] = [];
  /** Every accepted search, oldest first. */
  readonly searches: FakeDatadogSearch[] = [];
  /** Issue id of every details request, oldest first. */
  readonly detailsReads: string[] = [];
  /** Answer every request with this status, such as 401 or 403; undefined answers normally. */
  failWith: number | undefined;
  /** Answer only details reads with this error; undefined answers normally. */
  detailsFailure: { status: number; retryAfterSeconds?: number } | undefined;
  /** `Date.now()` at the arrival of every request, whatever its route or answer. */
  readonly requestTimes: number[] = [];
  /** Services whose search is refused with a 400. */
  readonly failServices = new Set<string>();
  /** Services without open issues. */
  readonly silentServices = new Set<string>();
  readonly issue: FakeDatadogIssue;
  private readonly server: ReturnType<typeof Bun.serve>;
  private detailsGate: ReturnType<typeof Promise.withResolvers<void>> | undefined;

  constructor(
    private readonly options: { expectedToken: string; issue?: Partial<FakeDatadogIssue> },
  ) {
    this.issue = { ...DEFAULT_ISSUE, ...options.issue };
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.handle(request),
    });
  }

  /** Loopback URL for `E2E_DATADOG_API_URL`. */
  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** Leave details reads unanswered until {@link releaseDetails}. */
  holdDetails(): void {
    this.detailsGate ??= Promise.withResolvers<void>();
  }

  /** Answer every held details read, and later ones at once. */
  releaseDetails(): void {
    this.detailsGate?.resolve();
    this.detailsGate = undefined;
  }

  async cleanup(): Promise<void> {
    this.releaseDetails();
    await this.server.stop(true);
  }

  private async handle(request: Request): Promise<Response> {
    this.requestTimes.push(Date.now());
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    if (this.failWith !== undefined) return json({ errors: ["Forced failure"] }, this.failWith);
    if (request.headers.get("authorization") !== `Bearer ${this.options.expectedToken}`) {
      return json({ errors: ["Unauthorized"] }, 401);
    }
    if (route === "POST /api/v2/error-tracking/issues/search") return this.search(request, url);
    if (route === `GET /api/v2/error-tracking/issues/${this.issue.id}`) return this.details(url);
    this.unexpectedRequests.push(route);
    return json({ errors: [`Fake Datadog has no route ${route}`] }, 404);
  }

  private async search(request: Request, url: URL): Promise<Response> {
    const data = record(record(await request.json().catch(() => null)).data);
    const { query, from, to, persona, track, states } = record(data.attributes);
    if (data.type !== "search_request" || typeof query !== "string" || !(persona || track)) {
      this.unexpectedRequests.push("invalid search body");
      return json({ errors: ["Bad Request"] }, 400);
    }
    const service = /^service:"([^"]*)"/.exec(query)?.[1] ?? "";
    if (this.failServices.has(service)) return json({ errors: ["Bad Request"] }, 400);
    const include = url.searchParams.get("include");
    const host = request.headers.get("x-e2e-original-host");
    this.searches.push({ host, include, query, from, to, persona, states });
    if (this.silentServices.has(service)) return json({ data: [], included: [] });
    return json({
      data: [
        {
          id: this.issue.id,
          type: "error_tracking_search_result",
          attributes: { total_count: this.issue.totalCount },
          relationships: { issue: { data: { id: this.issue.id, type: "issue" } } },
        },
      ],
      included: include === "issue" ? [this.issueResource()] : [],
    });
  }

  private async details(url: URL): Promise<Response> {
    this.detailsReads.push(this.issue.id);
    await this.detailsGate?.promise;
    if (this.detailsFailure) {
      const { status, retryAfterSeconds } = this.detailsFailure;
      const response = json({ errors: ["Forced failure"] }, status);
      if (retryAfterSeconds !== undefined) {
        response.headers.set("retry-after", String(retryAfterSeconds));
      }
      return response;
    }
    const sample = (id: string, biases: string[], frames: FakeDatadogFrame[]) => ({
      id,
      type: "error_tracking_issue_sample",
      attributes: {
        biases,
        timestamp: "2026-01-02T00:00:00Z",
        event: this.issue.event,
        error_stack: {
          language: "javascript",
          frames: frames.map(({ text, filepath, line }) => ({
            text,
            code_snippet: { lines: [], offset: 0 },
            git_file_location: filepath ? { filepath, first_line: line, last_line: line } : {},
          })),
        },
      },
    });
    return json({
      data: this.issueResource(),
      included:
        url.searchParams.get("include") === "samples"
          ? [
              sample("sample-1", ["other"], []),
              sample("sample-2", ["git_metadata"], this.issue.frames),
            ]
          : [],
    });
  }

  private issueResource() {
    const { issue } = this;
    return {
      id: issue.id,
      type: "issue",
      attributes: {
        error_type: issue.errorType,
        error_message: issue.errorMessage,
        file_path: issue.filePath,
        function_name: issue.functionName,
        service: issue.service,
        state: "OPEN",
        platform: "BACKEND",
        languages: ["JAVASCRIPT"],
        first_seen: Date.parse("2026-01-01T00:00:00Z"),
        last_seen: Date.parse("2026-01-02T00:00:00Z"),
        first_seen_version: "1.0.0",
        last_seen_version: "1.1.0",
        is_crash: false,
        ...(issue.regressedAt ? { regression: { regressed_at: issue.regressedAt } } : {}),
      },
    };
  }
}
