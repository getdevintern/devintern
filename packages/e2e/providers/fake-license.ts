/**
 * In-process fake of the two services that can judge a `LICENSE_KEY`: Polar's
 * public customer-portal validate route and devintern.com's
 * `/api/license/validate-key` fallback. The devintern.com listener also serves
 * `GET /api/license/check`, the entitlement check for a signed-in session, and
 * `POST /api/license/trial`, which starts its Worker Pilot.
 *
 * It is deliberately independent of the production license code: requests are
 * parsed as raw HTTP, and the organization id and benefit ids below are copied
 * literals, so a changed path, body field, or benefit table in the product
 * fails a test instead of being mirrored by shared code.
 *
 * Each service gets its own loopback listener, so one can refuse connections
 * while the other answers; both write to one request log, which keeps the order
 * they were asked in. The listeners bind `127.0.0.1:0` and never make outbound
 * requests. The license key travels in the request body: the log keeps only
 * whether it was the expected key, never the key or any header value. A `stall`
 * answer keeps the request open until {@link FakeLicenseServer.close}. The same
 * holds for the session token: the log keeps only whether the bearer matched.
 */

/** `POLAR_ORGANIZATION_ID` the product must send to Polar. */
const ORGANIZATION_ID = "64a2bf56-c294-40f7-8971-39d32da0c254";

/** Polar benefit ids that grant DevIntern Code automation. */
export const SOLO_BENEFIT_ID = "d15d2b30-390b-45e3-8adf-b6e32080b704";
export const TEAM_BENEFIT_ID = "5d9628d5-2ee8-44eb-9b32-f75c4c4daf0a";

const POLAR_PATH = "/v1/customer-portal/license-keys/validate";
const WEBSITE_PATH = "/api/license/validate-key";
const CHECK_PATH = "/api/license/check";
const TRIAL_PATH = "/api/license/trial";

export type LicenseService = "polar" | "website";

/**
 * No complete answer until `close()`: nothing at all, or with `afterHeaders`
 * the headers of a 200 and the start of its body.
 */
export interface StallAnswer {
  kind: "stall";
  afterHeaders?: boolean;
}

export type LicenseAnswer =
  | StallAnswer
  /** The key is granted for `benefitId`. */
  | { kind: "granted"; benefitId: string }
  /** The service knows the key and says it no longer grants anything. */
  | { kind: "revoked" }
  /** 404, Polar's answer for an unknown key. */
  | { kind: "not-found" }
  /** No verdict: an error status (5xx outage, or a 403 from an edge block). */
  | { kind: "error"; status: number }
  /** Nothing listens; connections are refused. */
  | { kind: "refused" };

/** How `/api/license/check` answers a request carrying the accepted session token. */
export type EntitlementAnswer =
  | StallAnswer
  /** 200 with this JSON body (`entitled`, `source`, `trial`, `reason`, …). */
  | { kind: "verdict"; body: Record<string, unknown> }
  /** 401: the session is rejected although the token is the accepted one. */
  | { kind: "unauthorized" }
  /** No verdict: an error status such as a 5xx outage. */
  | { kind: "error"; status: number };

/** How `POST /api/license/trial` answers a request carrying the accepted session token. */
export type TrialAnswer =
  /** 200 with an active Pilot; later checks of this session report it too. */
  | { kind: "activated"; endsAt: string }
  /** The activation fails with this status and `reason`. */
  | { kind: "error"; status: number; reason: string };

export interface LicenseRequest {
  service: LicenseService;
  method: string;
  path: string;
  /** 0 for a stalled request. */
  status: number;
  /**
   * The body carried the expected key (and, for Polar, the organization id). For
   * `/api/license/check`: a `GET` for `devintern/code` with `server=1`, `trial`
   * and `publicRepos` each absent or `1`, and the accepted bearer token. For `/api/license/trial`: a
   * `POST` of `{ "productKey": "devintern/code" }` with that bearer.
   */
  wellFormed: boolean;
  /** `/api/license/check` only: whether the query asked for a Worker Pilot (`trial=1`). */
  trial?: boolean;
  /** `/api/license/check` only: whether the query accepts `public-repos` (`publicRepos=1`). */
  publicRepos?: boolean;
}

export interface FakeLicenseServer {
  /** Stands in for `https://api.polar.sh`. */
  readonly polarUrl: string;
  /** Stands in for `https://devintern.com`. */
  readonly websiteUrl: string;
  /** Every request answered so far, in arrival order. */
  requests(): LicenseRequest[];
  /** Change how a service answers from now on. */
  answer(service: LicenseService, answer: LicenseAnswer): Promise<void>;
  /**
   * Change how `/api/license/check` answers requests bearing `accessToken`; any
   * other bearer gets 401. To refuse connections, use `answer("website", …)`.
   */
  answerCheck(accessToken: string, answer: EntitlementAnswer): void;
  /**
   * Set how `/api/license/trial` answers the session given to `answerCheck`
   * (unset: 404). `onRequest` runs as each activation arrives, before the
   * answer, so a test can record the caller's state at that moment.
   */
  answerTrial(answer: TrialAnswer, onRequest?: () => void): void;
  /** Forget recorded requests, e.g. between two runs sharing one fake. */
  reset(): void;
  close(): Promise<void>;
}

function verdict(service: LicenseService, answer: Exclude<LicenseAnswer, StallAnswer>): Response {
  if (answer.kind === "error") {
    return Response.json({ detail: "Fake outage" }, { status: answer.status });
  }
  if (answer.kind === "not-found") {
    return Response.json({ error: "ResourceNotFound", detail: "Not found" }, { status: 404 });
  }
  const granted = answer.kind === "granted";
  const benefitId = granted ? answer.benefitId : SOLO_BENEFIT_ID;
  return Response.json(
    service === "polar"
      ? {
          status: granted ? "granted" : "revoked",
          benefit_id: benefitId,
          customer_id: "e2e-fake-customer",
        }
      : { valid: granted, benefitId },
  );
}

/** Responses held open by a `stall` answer; `release` ends them all. */
function stalls() {
  const held = new Set<() => void>();
  return {
    hold({ afterHeaders }: StallAnswer): Response | Promise<Response> {
      if (!afterHeaders) {
        return new Promise((resolve) => {
          held.add(() => resolve(new Response(null, { status: 503 })));
        });
      }
      const body = new ReadableStream<string | Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"status":'));
          held.add(() => {
            try {
              controller.close();
            } catch {
              // The client already gave up, which closed the stream.
            }
          });
        },
      });
      return new Response(body, { headers: { "Content-Type": "application/json" } });
    },
    release(): void {
      for (const release of held) release();
      held.clear();
    },
  };
}

/** Start both fake services; every request must carry `expectedKey`. */
export async function startFakeLicenseServer(expectedKey: string): Promise<FakeLicenseServer> {
  const log: LicenseRequest[] = [];
  const stalled = stalls();
  const answers: Record<LicenseService, LicenseAnswer> = {
    polar: { kind: "not-found" },
    website: { kind: "not-found" },
  };

  let session: { accessToken: string; answer: EntitlementAnswer } | undefined;

  const handleCheck = (request: Request, url: URL): Response | Promise<Response> => {
    const trial = url.searchParams.get("trial");
    const publicRepos = url.searchParams.get("publicRepos");
    const expectedQuery =
      request.method === "GET" &&
      url.searchParams.get("productKey") === "devintern/code" &&
      url.searchParams.get("server") === "1" &&
      (trial === null || trial === "1") &&
      (publicRepos === null || publicRepos === "1");
    const authorized =
      session !== undefined &&
      request.headers.get("authorization") === `Bearer ${session.accessToken}`;
    let response: Response;
    let stall: StallAnswer | undefined;
    if (!expectedQuery) {
      response = Response.json({ reason: "Unexpected request" }, { status: 422 });
    } else if (!authorized || session!.answer.kind === "unauthorized") {
      response = Response.json({ reason: "Invalid session" }, { status: 401 });
    } else if (session!.answer.kind === "error") {
      response = Response.json({ detail: "Fake outage" }, { status: session!.answer.status });
    } else if (session!.answer.kind === "stall") {
      stall = session!.answer;
      response = Response.error();
    } else {
      response = Response.json(session!.answer.body);
    }
    log.push({
      service: "website",
      method: request.method,
      path: url.pathname,
      status: stall ? 0 : response.status,
      wellFormed: expectedQuery && authorized,
      trial: trial === "1",
      publicRepos: publicRepos === "1",
    });
    return stall ? stalled.hold(stall) : response;
  };

  let trialRoute: { answer: TrialAnswer; onRequest?: () => void } | undefined;

  const handleTrial = async (request: Request): Promise<Response> => {
    const body = (await request.json().catch(() => null)) as { productKey?: unknown } | null;
    const expected = request.method === "POST" && body?.productKey === "devintern/code";
    const authorized =
      session !== undefined &&
      request.headers.get("authorization") === `Bearer ${session.accessToken}`;
    let response: Response;
    if (!expected) {
      response = Response.json({ reason: "Unexpected request" }, { status: 422 });
    } else if (!authorized) {
      response = Response.json({ reason: "Invalid session" }, { status: 401 });
    } else if (!trialRoute) {
      response = Response.json({ reason: "No trial configured" }, { status: 404 });
    } else {
      const { answer, onRequest } = trialRoute;
      onRequest?.();
      if (answer.kind === "error") {
        response = Response.json({ reason: answer.reason }, { status: answer.status });
      } else {
        const active = {
          entitled: true,
          source: "worker-trial",
          trial: { status: "active", endsAt: answer.endsAt },
        };
        session!.answer = { kind: "verdict", body: active };
        response = Response.json(active);
      }
    }
    log.push({
      service: "website",
      method: request.method,
      path: TRIAL_PATH,
      status: response.status,
      wellFormed: expected && authorized,
    });
    return response;
  };

  const handle = async (service: LicenseService, request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (service === "website" && path === CHECK_PATH) return handleCheck(request, url);
    if (service === "website" && path === TRIAL_PATH) return handleTrial(request);
    const body = (await request.json().catch(() => null)) as {
      key?: unknown;
      organization_id?: unknown;
    } | null;
    const routed =
      request.method === "POST" && path === (service === "polar" ? POLAR_PATH : WEBSITE_PATH);
    const wellFormed =
      routed &&
      body?.key === expectedKey &&
      (service !== "polar" || body.organization_id === ORGANIZATION_ID);
    const answer = answers[service];
    if (wellFormed && answer.kind === "stall") {
      log.push({ service, method: request.method, path, status: 0, wellFormed });
      return stalled.hold(answer);
    }
    // A malformed request must not read as a verdict about the key.
    const response =
      wellFormed && answer.kind !== "stall"
        ? verdict(service, answer)
        : Response.json({ detail: "Unexpected request" }, { status: 422 });
    log.push({ service, method: request.method, path, status: response.status, wellFormed });
    return response;
  };

  const listen = (service: LicenseService, port: number) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: (request, server) => {
        // Bun would otherwise drop a held request after 10 idle seconds.
        server.timeout(request, 0);
        return handle(service, request);
      },
    });

  const servers: Record<LicenseService, ReturnType<typeof listen> | undefined> = {
    polar: listen("polar", 0),
    website: listen("website", 0),
  };
  const ports: Record<LicenseService, number> = {
    polar: servers.polar!.port!,
    website: servers.website!.port!,
  };

  const stop = async (service: LicenseService): Promise<void> => {
    const server = servers[service];
    servers[service] = undefined;
    await server?.stop(true);
  };

  return {
    polarUrl: `http://127.0.0.1:${ports.polar}`,
    websiteUrl: `http://127.0.0.1:${ports.website}`,
    requests: () => [...log],
    answer: async (service, answer) => {
      answers[service] = answer;
      if (answer.kind === "refused") await stop(service);
      else servers[service] ??= listen(service, ports[service]);
    },
    answerCheck: (accessToken, answer) => {
      session = { accessToken, answer };
    },
    answerTrial: (answer, onRequest) => {
      trialRoute = { answer, onRequest };
    },
    reset: () => {
      log.length = 0;
    },
    close: async () => {
      stalled.release();
      await Promise.all([stop("polar"), stop("website")]);
    },
  };
}
