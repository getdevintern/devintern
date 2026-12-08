/**
 * In-process fake of the two services that can judge a `LICENSE_KEY`: Polar's
 * public customer-portal validate route and devintern.com's
 * `/api/license/validate-key` fallback.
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
 * whether it was the expected key, never the key or any header value.
 */

/** `POLAR_ORGANIZATION_ID` the product must send to Polar. */
const ORGANIZATION_ID = "64a2bf56-c294-40f7-8971-39d32da0c254";

/** Polar benefit ids that grant DevIntern Code automation. */
export const SOLO_BENEFIT_ID = "d15d2b30-390b-45e3-8adf-b6e32080b704";
export const TEAM_BENEFIT_ID = "5d9628d5-2ee8-44eb-9b32-f75c4c4daf0a";

const POLAR_PATH = "/v1/customer-portal/license-keys/validate";
const WEBSITE_PATH = "/api/license/validate-key";

export type LicenseService = "polar" | "website";

export type LicenseAnswer =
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

export interface LicenseRequest {
  service: LicenseService;
  method: string;
  path: string;
  status: number;
  /** The body carried the expected key (and, for Polar, the organization id). */
  wellFormed: boolean;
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
  /** Forget recorded requests, e.g. between two runs sharing one fake. */
  reset(): void;
  close(): Promise<void>;
}

function verdict(service: LicenseService, answer: LicenseAnswer): Response {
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

/** Start both fake services; every request must carry `expectedKey`. */
export async function startFakeLicenseServer(expectedKey: string): Promise<FakeLicenseServer> {
  const log: LicenseRequest[] = [];
  const answers: Record<LicenseService, LicenseAnswer> = {
    polar: { kind: "not-found" },
    website: { kind: "not-found" },
  };

  const handle = async (service: LicenseService, request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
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
    // A malformed request must not read as a verdict about the key.
    const response = wellFormed
      ? verdict(service, answers[service])
      : Response.json({ detail: "Unexpected request" }, { status: 422 });
    log.push({ service, method: request.method, path, status: response.status, wellFormed });
    return response;
  };

  const listen = (service: LicenseService, port: number) =>
    Bun.serve({ hostname: "127.0.0.1", port, fetch: (request) => handle(service, request) });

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
    reset: () => {
      log.length = 0;
    },
    close: async () => {
      await Promise.all([stop("polar"), stop("website")]);
    },
  };
}
