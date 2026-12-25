/**
 * Loopback stand-in for the devintern.com sign-in pickup endpoint
 * (`POST /api/cli-auth/<id>`), where `devintern login` collects what the
 * browser brought back. Pair it with `helpers/license-api-redirect-preload.cjs`
 * (`E2E_DEVINTERN_URL`).
 *
 * Only the one id armed with {@link FakeCliAuth.arm} is served, only for a
 * `POST` with a JSON content type (the site's origin check needs it) and the
 * body `{}`. Anything else is answered 4xx and logged as `rejected`. Like the
 * site, it hands a result out once. The path and shapes are copied literals,
 * not imports, so a changed request fails a test. The server code lives in
 * another repository, so this fake cannot notice when the live site changes.
 *
 * The log keeps the outcome only, never an id, code, header, or body. The
 * server binds `127.0.0.1:0` and never makes outbound requests.
 */

/** What the browser brought back. */
export type CliAuthResult =
  | { status: "complete"; code: string }
  | { status: "error"; error: string };

const PICKUP_PREFIX = "/api/cli-auth/";

export class FakeCliAuth {
  /** How each request was answered, in arrival order. */
  readonly outcomes: Array<"pending" | CliAuthResult["status"] | "rejected"> = [];
  readonly url: string;

  private server: ReturnType<typeof Bun.serve>;
  private armed: { id: string; result: CliAuthResult; pendingAnswers: number } | undefined;

  constructor() {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.handle(request),
    });
    this.url = `http://127.0.0.1:${this.server.port}`;
  }

  /** Finish the sign-in `id` in the "browser"; the first pickup still finds it pending. */
  arm(id: string, result: CliAuthResult): void {
    this.armed = { id, result, pendingAnswers: 1 };
  }

  stop(): void {
    this.server.stop(true);
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = await request.text();
    const armed = this.armed;
    if (
      !armed ||
      request.method !== "POST" ||
      url.pathname !== `${PICKUP_PREFIX}${armed.id}` ||
      url.search !== "" ||
      request.headers.get("content-type") !== "application/json" ||
      body !== "{}"
    ) {
      this.outcomes.push("rejected");
      return Response.json({ error: "Unexpected request" }, { status: 422 });
    }
    if (armed.pendingAnswers > 0) {
      armed.pendingAnswers--;
      this.outcomes.push("pending");
      return Response.json({ status: "pending" }, { status: 202 });
    }
    this.armed = undefined;
    this.outcomes.push(armed.result.status);
    return Response.json(armed.result);
  }
}
