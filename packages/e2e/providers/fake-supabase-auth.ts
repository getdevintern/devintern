/**
 * Loopback stand-in for the Supabase Auth API behind `devintern worker login`
 * sessions.
 *
 * Implements the user lookup a stored session needs (`GET /auth/v1/user`,
 * which supabase-js calls from `setSession` and `getUser`): one fake access
 * token resolves to one fake user, any other token is rejected the way Supabase
 * rejects a bad JWT. It also serves the refresh grant
 * (`POST /auth/v1/token?grant_type=refresh_token`): once {@link
 * FakeSupabaseAuth.allowRefresh} arms it, the matching refresh token buys a new
 * session exactly once, and only the new access token is accepted afterwards.
 * Any other refresh attempt is `invalid_grant`. The PKCE grant that finishes a
 * sign-in (`grant_type=pkce`) works for the one code armed with {@link
 * FakeSupabaseAuth.allowCodeExchange}, and only with the verifier of its
 * challenge when one was given. A sign-out (`POST /auth/v1/logout`) revokes the
 * accepted access token. {@link FakeSupabaseAuth.stallRefresh} makes the
 * refresh route accept requests and never answer them. Pair it with
 * `helpers/supabase-redirect-preload.cjs`, which sends the CLI's hardcoded
 * Supabase origin here.
 *
 * The request log stores the method, path, and whether the bearer token
 * matched, never a header or body value. The server binds `127.0.0.1:0` and
 * never makes outbound requests. {@link FakeSupabaseAuth.goDown} and {@link
 * FakeSupabaseAuth.comeUp} take it away and bring it back on the same port.
 */

/** One received request. */
export interface FakeSupabaseAuthRequest {
  method: string;
  path: string;
  /**
   * Whether `Authorization` was exactly `Bearer <accepted access token>`; for
   * the refresh grant, whether the body held the unspent refresh token; for
   * the PKCE grant, whether the code and its verifier matched.
   */
  authorized: boolean;
}

/** One armed refresh: `from` is spent and answered with the rotated pair. */
export interface FakeSupabaseRefresh {
  from: string;
  accessToken: string;
  refreshToken: string;
}

/** Optional parts of an armed PKCE exchange. */
export interface FakeSupabaseCodeExchange {
  /** `code_challenge` (S256) of the sign-in address the code belongs to. */
  challenge?: string;
  /** Refresh token of the new session. */
  refreshToken?: string;
}

const USER = {
  id: "00000000-0000-4000-8000-0000000000e2",
  aud: "authenticated",
  role: "authenticated",
  email: "e2e@example.invalid",
  created_at: "2026-01-01T00:00:00Z",
  app_metadata: {},
  user_metadata: {},
};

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

  private server: ReturnType<typeof Bun.serve>;
  private refresh: FakeSupabaseRefresh | undefined;
  private exchange: ({ code: string } & FakeSupabaseCodeExchange) | undefined;
  private signedOut = false;
  private refreshStalled = false;
  private readonly held = new Set<() => void>();

  constructor(private accessToken: string) {
    this.server = this.listen(0);
    this.url = `http://127.0.0.1:${this.server.port}`;
  }

  /** Accept one refresh of `refresh.from`. */
  allowRefresh(refresh: FakeSupabaseRefresh): void {
    this.refresh = refresh;
  }

  /** Exchange `code` once for a session holding the accepted access token. */
  allowCodeExchange(code: string, options: FakeSupabaseCodeExchange = {}): void {
    this.exchange = { code, ...options };
  }

  /**
   * While `stalled`, refresh requests are logged and left unanswered, and the
   * armed refresh stays unspent.
   */
  stallRefresh(stalled: boolean): void {
    this.refreshStalled = stalled;
  }

  stop(): void {
    this.release();
    this.server.stop(true);
  }

  /** Stop listening, so connections to {@link url} are refused. */
  goDown(): void {
    this.stop();
  }

  /** Listen on the same port again, after {@link goDown}. */
  comeUp(): void {
    this.server = this.listen(Number(new URL(this.url).port));
  }

  private listen(port: number): ReturnType<typeof Bun.serve> {
    return Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: (request, server) => {
        // Bun would otherwise drop a held request after 10 idle seconds.
        server.timeout(request, 0);
        return this.handle(request);
      },
    });
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (
      request.method === "POST" &&
      path === "/auth/v1/token" &&
      url.searchParams.get("grant_type") === "refresh_token"
    ) {
      return this.handleRefresh(request, path);
    }
    if (
      request.method === "POST" &&
      path === "/auth/v1/token" &&
      url.searchParams.get("grant_type") === "pkce"
    ) {
      return this.handleCodeExchange(request, path);
    }
    const authorized =
      !this.signedOut && request.headers.get("authorization") === `Bearer ${this.accessToken}`;
    this.requests.push({ method: request.method, path, authorized });
    if (request.method === "POST" && path === "/auth/v1/logout" && authorized) {
      this.signedOut = true;
      return new Response(null, { status: 204 });
    }
    if (request.method !== "GET" || path !== "/auth/v1/user") {
      return Response.json({ code: 404, msg: "not found" }, { status: 404 });
    }
    if (!authorized) {
      return Response.json(
        { code: 403, error_code: "bad_jwt", msg: "invalid JWT" },
        { status: 403 },
      );
    }
    return Response.json(USER);
  }

  private release(): void {
    for (const release of this.held) release();
    this.held.clear();
  }

  private async handleCodeExchange(request: Request, path: string): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      auth_code?: unknown;
      code_verifier?: unknown;
    } | null;
    const { exchange } = this;
    const authorized =
      exchange !== undefined &&
      body?.auth_code === exchange.code &&
      (exchange.challenge === undefined ||
        new Bun.CryptoHasher("sha256").update(String(body.code_verifier)).digest("base64url") ===
          exchange.challenge);
    this.requests.push({ method: request.method, path, authorized });
    if (!authorized) {
      return Response.json(
        { code: 400, error_code: "flow_state_not_found", msg: "invalid flow state" },
        { status: 400 },
      );
    }
    this.exchange = undefined;
    return this.session(this.accessToken, exchange.refreshToken ?? "e2e-session-refresh");
  }

  private session(accessToken: string, refreshToken: string): Response {
    return Response.json({
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "bearer",
      expires_in: 3_600,
      expires_at: Math.floor(Date.now() / 1000) + 3_600,
      user: USER,
    });
  }

  private async handleRefresh(request: Request, path: string): Promise<Response> {
    const body = (await request.json().catch(() => null)) as { refresh_token?: unknown } | null;
    const refresh = this.refresh;
    const authorized = refresh !== undefined && body?.refresh_token === refresh.from;
    this.requests.push({ method: request.method, path, authorized });
    if (this.refreshStalled) {
      return new Promise<Response>((resolve) => {
        this.held.add(() => resolve(new Response(null, { status: 503 })));
      });
    }
    if (!authorized) {
      return Response.json(
        { code: 400, error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" },
        { status: 400 },
      );
    }
    this.refresh = undefined;
    this.accessToken = refresh.accessToken;
    return this.session(refresh.accessToken, refresh.refreshToken);
  }
}
