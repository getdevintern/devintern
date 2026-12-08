/**
 * Loopback stand-in for the Supabase Auth API behind `devintern worker login`
 * sessions.
 *
 * Implements only the user lookup an unexpired stored session needs
 * (`GET /auth/v1/user`, which supabase-js calls from `setSession` and
 * `getUser`): one fake access token resolves to one fake user, any other token
 * is rejected the way Supabase rejects a bad JWT. Pair it with
 * `helpers/supabase-redirect-preload.cjs`, which sends the CLI's hardcoded
 * Supabase origin here.
 *
 * The request log stores the method, path, and whether the bearer token
 * matched, never a header or body value. The server binds `127.0.0.1:0` and
 * never makes outbound requests.
 */

/** One received request. */
export interface FakeSupabaseAuthRequest {
  method: string;
  path: string;
  /** Whether `Authorization` was exactly `Bearer <accepted access token>`. */
  authorized: boolean;
}

/**
 * An unsigned, unexpired JWT. supabase-js decodes a stored access token
 * locally (for `exp`) before asking the server about it, so an opaque string
 * would never reach the user lookup.
 */
export function fakeAccessToken(subject: string, lifetimeSeconds = 3_600): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + lifetimeSeconds;
  return [
    encode({ alg: "HS256", typ: "JWT" }),
    encode({ sub: subject, aud: "authenticated", exp }),
    Buffer.from(`e2e-signature-${crypto.randomUUID()}`).toString("base64url"),
  ].join(".");
}

/** Minimal Supabase Auth server bound to `127.0.0.1`. */
export class FakeSupabaseAuth {
  readonly requests: FakeSupabaseAuthRequest[] = [];
  readonly url: string;

  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(private readonly accessToken: string) {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.handle(request),
    });
    this.url = `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  private handle(request: Request): Response {
    const path = new URL(request.url).pathname;
    const authorized = request.headers.get("authorization") === `Bearer ${this.accessToken}`;
    this.requests.push({ method: request.method, path, authorized });
    if (request.method !== "GET" || path !== "/auth/v1/user") {
      return Response.json({ code: 404, msg: "not found" }, { status: 404 });
    }
    if (!authorized) {
      return Response.json(
        { code: 403, error_code: "bad_jwt", msg: "invalid JWT" },
        { status: 403 },
      );
    }
    return Response.json({
      id: "00000000-0000-4000-8000-0000000000e2",
      aud: "authenticated",
      role: "authenticated",
      email: "e2e@example.invalid",
      created_at: "2026-01-01T00:00:00Z",
      app_metadata: {},
      user_metadata: {},
    });
  }
}
