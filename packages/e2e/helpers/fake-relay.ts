/**
 * Loopback stand-in for the DevIntern relay control plane.
 *
 * Implements only the worker long-poll contract the relay acquirer
 * (`packages/code/src/lib/relay/acquirer.ts`) consumes:
 * `GET /v1/events?cursor=<n>` with `Authorization: Bearer <relay token>`,
 * answered with `{ events: RelayEnvelope[], cursor: number }`, plus the
 * worker identity registration the worker makes at startup
 * (`POST /v1/worker/register`, and the `GET /v1/status` read that follows).
 * With {@link FakeRelayOptions.accessToken} it also mints the relay token
 * `devintern worker connect` asks for (`POST /v1/connect`, `issue-token`).
 * With {@link FakeRelayOptions.sources} it also registers tracker sources
 * (`register-source`) and serves the returned ingest URLs, answering the
 * reachability probes trackers send while creating a webhook.
 *
 * Envelopes are published by the test with a monotonically increasing `seq`;
 * a request returns every buffered envelope whose `seq` is greater than the
 * cursor it carried, and otherwise holds the long poll until something is
 * published or {@link FakeRelayOptions.holdMs} elapses (a real relay holds up
 * to 25s; an immediate empty response would make the worker spin).
 *
 * The request logs store the route, cursor, and whether the bearer token
 * matched, never the header value. The server binds `127.0.0.1:0` and never makes
 * outbound requests.
 */

/** Envelope shape the relay acquirer parses (mirrors `RelayEnvelope`). */
export interface FakeRelayEnvelope {
  version?: 1 | 2;
  seq: number;
  source: string;
  team?: string;
  eventType: string;
  repo?: string;
  codeHost?: FakeRelayCodeHostIdentity;
  ref: {
    task?: string;
    pr?: number;
    commentId?: number;
    change?: number;
    branch?: string;
    headSha?: string;
    /** Linear agent session id (`task.delegated`, `task.prompted`). */
    agentSession?: string;
    /** Sentry organization slug (`source: "sentry"`). */
    org?: string;
    /** Sentry project slug (`issue.*`). */
    project?: string;
    /** Sentry issue id (`issue.*`). */
    issueId?: string;
    /** Sentry installation uuid (`installation.deleted`). */
    installation?: string;
  };
  deliveryId: string;
  ts: string;
  /** `task.delegated`: Linear's agent guidance rules. */
  guidance?: unknown;
  /** `task.delegated`: Linear's formatted prompt context. */
  promptContext?: unknown;
}

/** Code-host identity a v2 envelope carries (mirrors `RelayCodeHostIdentity`). */
export interface FakeRelayCodeHostIdentity {
  provider: string;
  instanceUrl: string;
  projectId: string;
  projectPath: string;
}

/** Input for {@link FakeRelay.publishCodeHostEvent}. */
export interface FakeRelayCodeHostEventInput {
  eventType: string;
  source: string;
  deliveryId: string;
  /** Envelope version; the acquirer only acts on code-host events at 2. */
  version?: 1 | 2;
  /** Omitted to publish an envelope without code-host identity. */
  codeHost?: FakeRelayCodeHostIdentity;
  ref: { change?: number; branch?: string; headSha?: string };
}

/** One received long poll. */
export interface FakeRelayRequest {
  /** Raw `cursor` query parameter, or null when absent. */
  cursor: string | null;
  /** Whether `Authorization` was exactly `Bearer <expected token>`. */
  authorized: boolean;
  /** HTTP status the fake answered with. */
  status: number;
  /** Number of envelopes returned. */
  delivered: number;
}

export interface FakeRelayOptions {
  /** Expected relay token. Requests without it get 401. */
  token: string;
  /** Maximum time an empty long poll is held before answering. */
  holdMs?: number;
  /**
   * Answer a new worker identity with the buffer head (what the real relay
   * does). Off by default: the identity then starts at 0, as if it had been
   * registered by `worker connect` before the test published anything.
   */
  startAtHead?: boolean;
  /** Answer `POST /v1/worker/register` with 404, like a relay without worker identities. */
  legacy?: boolean;
  /**
   * Signed-in access token allowed to mint the relay token. Without it
   * `/v1/connect` is an unexpected request.
   */
  accessToken?: string;
  /**
   * Answer `GET /v1/capabilities` with these flags (for example `jiraOAuth`).
   * Without it the route is an unexpected request.
   */
  capabilities?: Record<string, boolean>;
  /**
   * Answer `POST /v1/connect` actions other than `issue-token` (the OAuth
   * start, poll, token and registration actions). Returning undefined leaves
   * the action rejected with 400. Needs {@link FakeRelayOptions.accessToken}.
   */
  connectActions?: (
    action: string,
    body: Record<string, unknown>,
  ) => { status?: number; body: unknown } | undefined;
  /** Accept `register-source` and serve its ingest URLs. Needs `accessToken`. */
  sources?: boolean;
  /**
   * Keep sources like the real relay: registering the same source and team
   * again returns the same ingest URL, and every answer lists all sources
   * registered so far. Off by default: each call gets a new URL and lists
   * only itself.
   */
  persistentSources?: boolean;
}

/** One accepted `register-source` connect request. */
export interface FakeRelaySourceRegistration {
  source: string | null;
  team: string | null;
  workerId: string | null;
  /** Ingest URL the fake answered with. */
  ingestUrl: string;
}

/** One request a tracker sent to an ingest URL; the hook secret is not stored. */
export interface FakeRelayIngestRequest {
  method: string;
  url: string;
  /** Whether it carried `X-Hook-Secret` (Asana's webhook handshake). */
  handshake: boolean;
  status: number;
}

/** One received `GET /v1/status` or `POST /v1/connect`. */
export interface FakeRelayAuthedRequest {
  authorized: boolean;
  /** HTTP status the fake answered with. */
  status: number;
}

/** One received `POST /v1/worker/register`. */
export interface FakeRelayRegistration {
  authorized: boolean;
  label: string | null;
  /** `workerId` the worker sent (its persisted identity), or null for a new one. */
  workerId: string | null;
  /** Start cursor the fake answered with. */
  cursor: number;
}

/** A registration another worker of the account owns (`/v1/worker/register` `conflicts`). */
export interface FakeRelayOwnershipConflict {
  kind: "repo" | "source" | "code-host";
  key: string;
  ownerWorkerId: string;
  ownerLabel: string;
  lastSeenAt: number;
}

/** Worker id the fake hands out. */
export const FAKE_RELAY_WORKER_ID = `wkr_${"e2".repeat(16)}`;

interface Hold {
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Minimal relay `/v1/events` long-poll server bound to `127.0.0.1`. */
export class FakeRelay {
  readonly requests: FakeRelayRequest[] = [];
  /** Requests to any route other than the ones the worker is expected to call. */
  readonly unexpectedRequests: string[] = [];
  /** Worker identity registrations received. */
  readonly registrations: FakeRelayRegistration[] = [];
  /** `METHOD /path` of every request received, expected or not. */
  readonly received: string[] = [];
  readonly statusRequests: FakeRelayAuthedRequest[] = [];
  /** `POST /v1/connect` requests, with the `action` each asked for. */
  readonly connectRequests: Array<FakeRelayAuthedRequest & { action: string | null }> = [];
  readonly sourceRegistrations: FakeRelaySourceRegistration[] = [];
  readonly ingestRequests: FakeRelayIngestRequest[] = [];
  /** Signing secrets by ingest URL, kept out of {@link sourceRegistrations}. */
  private readonly sourceSecrets = new Map<string, string>();
  private sourceRejection: { status: number; error: string } | null = null;
  /** Set false to answer Asana's handshake without echoing `X-Hook-Secret`. */
  echoHookSecret = true;
  readonly url: string;

  private readonly server: ReturnType<typeof Bun.serve>;
  private readonly token: string;
  private readonly holdMs: number;
  private readonly envelopes: FakeRelayEnvelope[] = [];
  private readonly holds = new Set<Hold>();
  private nextSeq = 1;
  private failuresRemaining = 0;
  private failureStatus = 503;
  private stopped = false;
  private readonly startAtHead: boolean;
  private readonly legacy: boolean;
  private identityCursor: number | null = null;
  private readonly accessToken: string | undefined;
  private readonly capabilities: Record<string, boolean> | undefined;
  private readonly connectActions: FakeRelayOptions["connectActions"];
  private readonly sources: boolean;
  private readonly persistentSources: boolean;
  private statusOverrides: Record<string, unknown> = {};
  private statusFailure: { status: number; error: string } | null = null;
  private registrationConflicts: FakeRelayOwnershipConflict[] = [];
  private capabilityFailuresRemaining = 0;

  constructor(options: FakeRelayOptions) {
    this.token = options.token;
    this.holdMs = options.holdMs ?? 1_000;
    this.startAtHead = options.startAtHead ?? false;
    this.legacy = options.legacy ?? false;
    this.accessToken = options.accessToken;
    this.capabilities = options.capabilities;
    this.connectActions = options.connectActions;
    this.sources = options.sources ?? false;
    this.persistentSources = options.persistentSources ?? false;
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      // Longer than any hold so Bun never cuts a held poll short.
      idleTimeout: 30,
      fetch: (request) => this.handle(request),
    });
    const port = this.server.port;
    if (port === undefined || port === 0) {
      this.server.stop(true);
      throw new Error("Fake relay did not receive a loopback port");
    }
    this.url = `http://127.0.0.1:${port}`;
  }

  /** Total long polls received, including scripted failures. */
  get requestCount(): number {
    return this.requests.length;
  }

  /** Highest `seq` published so far (0 before any). */
  get lastSeq(): number {
    return this.nextSeq - 1;
  }

  /**
   * Buffer one `task.changed` envelope and wake held polls.
   *
   * @returns The published envelope, with its assigned `seq`
   */
  publishTaskChanged(input: {
    task: string;
    source: string;
    deliveryId: string;
    team?: string;
  }): FakeRelayEnvelope {
    const envelope: FakeRelayEnvelope = {
      version: 1,
      seq: this.nextSeq++,
      source: input.source,
      ...(input.team ? { team: input.team } : {}),
      eventType: "task.changed",
      ref: { task: input.task },
      deliveryId: input.deliveryId,
      ts: new Date().toISOString(),
    };
    this.envelopes.push(envelope);
    this.wakeHolds();
    return envelope;
  }

  /**
   * Buffer one GitHub PR envelope (`pr.review_submitted`, `pr.comment_created`)
   * and wake held polls. Pass the same `deliveryId` again for a redelivery.
   *
   * @returns The published envelope, with its assigned `seq`
   */
  publishPullRequestEvent(input: {
    eventType: "pr.review_submitted" | "pr.comment_created";
    repo: string;
    pr: number;
    commentId?: number;
    deliveryId: string;
    ts?: string;
  }): FakeRelayEnvelope {
    const envelope: FakeRelayEnvelope = {
      version: 1,
      seq: this.nextSeq++,
      source: "github",
      eventType: input.eventType,
      repo: input.repo,
      ref: {
        pr: input.pr,
        ...(input.commentId === undefined ? {} : { commentId: input.commentId }),
      },
      deliveryId: input.deliveryId,
      ts: input.ts ?? new Date().toISOString(),
    };
    this.envelopes.push(envelope);
    this.wakeHolds();
    return envelope;
  }

  /**
   * Buffer one Linear agent-session envelope: `task.delegated` when an issue
   * is delegated to the app, `task.prompted` for a user reply in the session.
   *
   * @returns The published envelope, with its assigned `seq`
   */
  publishAgentSessionEvent(input: {
    eventType: "task.delegated" | "task.prompted";
    task: string;
    agentSession: string;
    deliveryId: string;
    team?: string;
    guidance?: unknown;
    promptContext?: unknown;
  }): FakeRelayEnvelope {
    const envelope: FakeRelayEnvelope = {
      version: 1,
      seq: this.nextSeq++,
      source: "linear",
      ...(input.team ? { team: input.team } : {}),
      eventType: input.eventType,
      ref: { task: input.task, agentSession: input.agentSession },
      deliveryId: input.deliveryId,
      ts: new Date().toISOString(),
      ...(input.guidance === undefined ? {} : { guidance: input.guidance }),
      ...(input.promptContext === undefined ? {} : { promptContext: input.promptContext }),
    };
    this.envelopes.push(envelope);
    this.wakeHolds();
    return envelope;
  }

  /**
   * Buffer one code-host envelope (`change.feedback`, `change.changed`, …)
   * exactly as given, so a test can publish both valid v2 envelopes and the
   * malformed variants the acquirer must ignore. `version` defaults to 2.
   *
   * @returns The published envelope, with its assigned `seq`
   */
  publishCodeHostEvent(input: FakeRelayCodeHostEventInput): FakeRelayEnvelope {
    const envelope: FakeRelayEnvelope = {
      version: input.version ?? 2,
      seq: this.nextSeq++,
      source: input.source,
      eventType: input.eventType,
      ...(input.codeHost ? { codeHost: { ...input.codeHost } } : {}),
      ref: { ...input.ref },
      deliveryId: input.deliveryId,
      ts: new Date().toISOString(),
    };
    this.envelopes.push(envelope);
    this.wakeHolds();
    return envelope;
  }

  /**
   * Buffer one v2 `ci.changed` envelope for `codeHost`, with `source` set to
   * its provider (the only shape the acquirer acts on).
   *
   * @returns The published envelope, with its assigned `seq`
   */
  publishCiChanged(input: {
    codeHost: FakeRelayCodeHostIdentity;
    ref: FakeRelayCodeHostEventInput["ref"];
    deliveryId: string;
  }): FakeRelayEnvelope {
    return this.publishCodeHostEvent({
      eventType: "ci.changed",
      source: input.codeHost.provider,
      codeHost: input.codeHost,
      ref: input.ref,
      deliveryId: input.deliveryId,
    });
  }

  /**
   * Buffer one `source: "sentry"` envelope (`issue.created`, `installation.deleted`, …).
   * Only the ref fields given are set, so a test can also publish the sparse
   * shapes the worker must tolerate (a deletion with only an organization).
   *
   * @returns The published envelope, with its assigned `seq`
   */
  bufferSentryEvent(input: {
    eventType: string;
    org?: string;
    project?: string;
    issueId?: string;
    installation?: string;
    deliveryId?: string;
  }): FakeRelayEnvelope {
    const seq = this.nextSeq++;
    const envelope: FakeRelayEnvelope = {
      version: 1,
      seq,
      source: "sentry",
      eventType: input.eventType,
      ref: {
        ...(input.org === undefined ? {} : { org: input.org }),
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(input.issueId === undefined ? {} : { issueId: input.issueId }),
        ...(input.installation === undefined ? {} : { installation: input.installation }),
      },
      deliveryId: input.deliveryId ?? `sentry-e2e-${seq}-${crypto.randomUUID()}`,
      ts: new Date().toISOString(),
    };
    this.envelopes.push(envelope);
    this.wakeHolds();
    return envelope;
  }

  /** Answer the next `count` polls with `status` (default 503) instead of events. */
  failNext(count: number, status = 503): void {
    this.failuresRemaining = count;
    this.failureStatus = status;
  }

  /** Report these registrations as owned by another worker on every later registration. */
  scriptRegistrationConflicts(conflicts: FakeRelayOwnershipConflict[]): void {
    this.registrationConflicts = conflicts.map((conflict) => ({ ...conflict }));
  }

  /** Replace top-level fields of the `/v1/status` body. */
  scriptStatus(fields: Record<string, unknown>): void {
    this.statusOverrides = fields;
  }

  /** Answer every later `/v1/status` with this error instead of a body. */
  failStatus(status: number, error: string): void {
    this.statusFailure = { status, error };
  }

  /** Answer the next `count` capability probes with 503 (`Infinity`: always). */
  failCapabilitiesNext(count = 1): void {
    this.capabilityFailuresRemaining = count;
  }

  /** Refuse every later `register-source` with this status and error. */
  rejectSourceRegistrations(status: number, error: string): void {
    this.sourceRejection = { status, error };
  }

  /** The signing secret the source behind `ingestUrl` was registered with, if any. */
  sourceSecret(ingestUrl: string): string | undefined {
    return this.sourceSecrets.get(ingestUrl);
  }

  /** Stop the server, releasing held polls first. */
  async cleanup(): Promise<void> {
    this.stop();
  }

  /** Synchronous stop for paths that cannot await. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.wakeHolds();
    this.server.stop(true);
  }

  private async handleRegister(request: Request): Promise<Response> {
    const authorized = request.headers.get("authorization") === `Bearer ${this.token}`;
    const body = (await request.json().catch(() => null)) as {
      label?: unknown;
      workerId?: unknown;
    } | null;
    const created = this.identityCursor === null;
    this.identityCursor ??= this.startAtHead ? this.lastSeq : 0;
    this.registrations.push({
      authorized,
      label: typeof body?.label === "string" ? body.label : null,
      workerId: typeof body?.workerId === "string" ? body.workerId : null,
      cursor: this.identityCursor,
    });
    if (!authorized) return Response.json({ error: "unauthorized" }, { status: 401 });
    return Response.json({
      customerId: "e2e-customer",
      licenseSource: "e2e",
      worker: {
        workerId: FAKE_RELAY_WORKER_ID,
        label: body?.label,
        createdAt: 0,
        lastSeenAt: Date.now(),
      },
      created,
      // A new identity starts here; a known one is told the current head.
      cursor: created ? this.identityCursor : this.lastSeq,
      claimed: [],
      conflicts: this.registrationConflicts,
    });
  }

  private handleStatus(request: Request): Response {
    const authorized = request.headers.get("authorization") === `Bearer ${this.token}`;
    const failure = authorized ? this.statusFailure : { status: 401, error: "unauthorized" };
    this.statusRequests.push({ authorized, status: failure?.status ?? 200 });
    if (failure) return Response.json({ error: failure.error }, { status: failure.status });
    return Response.json({
      customerId: "e2e-customer",
      licenseSource: "e2e",
      buffered: this.envelopes.length,
      registrations: [],
      worker: { workerId: FAKE_RELAY_WORKER_ID, label: "e2e", lastSeenAt: Date.now() },
      ...this.statusOverrides,
    });
  }

  private async handleConnect(request: Request): Promise<Response> {
    const authorized = request.headers.get("authorization") === `Bearer ${this.accessToken}`;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const action = typeof body?.action === "string" ? body.action : null;
    const scripted =
      authorized && action && action !== "issue-token"
        ? (this.connectActions?.(action, body ?? {}) ??
          (action === "register-source" && this.sources
            ? this.registerSource(body ?? {})
            : undefined))
        : undefined;
    const status = !authorized
      ? 401
      : action === "issue-token"
        ? 200
        : scripted
          ? (scripted.status ?? 200)
          : 400;
    this.connectRequests.push({ authorized, status, action });
    if (scripted) return Response.json(scripted.body, { status });
    if (status !== 200) return Response.json({ error: "rejected" }, { status });
    return Response.json({
      customerId: "e2e-customer",
      licenseSource: "e2e",
      relayToken: this.token,
    });
  }

  private registerSource(body: Record<string, unknown>): { status?: number; body: unknown } {
    if (this.sourceRejection) {
      return { status: this.sourceRejection.status, body: { error: this.sourceRejection.error } };
    }
    const text = (value: unknown) => (typeof value === "string" ? value : null);
    const source = text(body.source);
    const team = text(body.team);
    const workerId = text(body.workerId);
    const known = this.persistentSources
      ? this.sourceRegistrations.find((entry) => entry.source === source && entry.team === team)
      : undefined;
    const ingestUrl = known?.ingestUrl ?? `${this.url}/ingest/${source}/${crypto.randomUUID()}`;
    this.sourceRegistrations.push({ source, team, workerId, ingestUrl });
    if (typeof body.secret === "string") this.sourceSecrets.set(ingestUrl, body.secret);
    return {
      body: {
        customerId: "e2e-customer",
        licenseSource: "e2e",
        ingestUrl,
        registrations: this.sourceRows({ source, team, workerId, ingestUrl }),
      },
    };
  }

  /** `registrations` rows answering one `register-source`. */
  private sourceRows(latest: FakeRelaySourceRegistration): unknown[] {
    const listed = new Map(
      (this.persistentSources ? this.sourceRegistrations : [latest]).map((entry) => [
        entry.ingestUrl,
        entry,
      ]),
    );
    return [...listed.values()].map(({ source, team, workerId }) => ({
      kind: "source",
      key: source,
      ...(team ? { team } : {}),
      createdAt: 0,
      lastEventAt: null,
      ...(workerId ? { ownerWorkerId: workerId } : {}),
    }));
  }

  /** Trello probes with `HEAD`; Asana expects its `X-Hook-Secret` echoed. */
  private handleIngest(request: Request): Response {
    const secret = request.headers.get("x-hook-secret");
    const known = this.sourceRegistrations.some((entry) => entry.ingestUrl === request.url);
    const status = known ? 200 : 404;
    this.ingestRequests.push({
      method: request.method,
      url: request.url,
      handshake: secret !== null,
      status,
    });
    return new Response(null, {
      status,
      headers: secret && this.echoHookSecret ? { "x-hook-secret": secret } : {},
    });
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    this.received.push(`${request.method} ${url.pathname}`);
    if (request.method === "GET" && url.pathname === "/v1/capabilities" && this.capabilities) {
      if (this.capabilityFailuresRemaining > 0) {
        if (this.capabilityFailuresRemaining !== Number.POSITIVE_INFINITY) {
          this.capabilityFailuresRemaining -= 1;
        }
        return Response.json({ error: "scripted capability outage" }, { status: 503 });
      }
      return Response.json(this.capabilities);
    }
    if (this.sources && url.pathname.startsWith("/ingest/")) return this.handleIngest(request);
    if (request.method === "POST" && url.pathname === "/v1/connect" && this.accessToken) {
      return this.handleConnect(request);
    }
    if (request.method === "POST" && url.pathname === "/v1/worker/register" && !this.legacy) {
      return this.handleRegister(request);
    }
    if (request.method === "GET" && url.pathname === "/v1/status" && !this.legacy) {
      return this.handleStatus(request);
    }
    if (request.method === "POST" && url.pathname === "/v1/worker/register") {
      // A relay without worker identities: 404, which the worker tolerates.
      this.registrations.push({ authorized: false, label: null, workerId: null, cursor: 0 });
      return Response.json({ error: "not found" }, { status: 404 });
    }
    if (request.method !== "GET" || url.pathname !== "/v1/events") {
      this.unexpectedRequests.push(`${request.method} ${url.pathname}`);
      return Response.json({ error: "not found" }, { status: 404 });
    }

    const cursor = url.searchParams.get("cursor");
    const authorized = request.headers.get("authorization") === `Bearer ${this.token}`;
    const entry: FakeRelayRequest = { cursor, authorized, status: 0, delivered: 0 };
    this.requests.push(entry);

    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      entry.status = this.failureStatus;
      return Response.json({ error: "scripted outage" }, { status: this.failureStatus });
    }
    if (!authorized) {
      entry.status = 401;
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const after = Number(cursor ?? "0");
    if (!Number.isFinite(after) || after < 0) {
      entry.status = 400;
      return Response.json({ error: "invalid cursor" }, { status: 400 });
    }

    let events = this.pendingAfter(after);
    if (events.length === 0 && !this.stopped) {
      await this.hold(request.signal);
      events = this.pendingAfter(after);
    }
    entry.status = 200;
    entry.delivered = events.length;
    return Response.json({ events, cursor: events.at(-1)?.seq ?? after });
  }

  private pendingAfter(cursor: number): FakeRelayEnvelope[] {
    return this.envelopes.filter((envelope) => envelope.seq > cursor);
  }

  private hold(signal: AbortSignal): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const hold: Hold = {
      resolve: () => {
        clearTimeout(hold.timer);
        this.holds.delete(hold);
        resolve();
      },
      timer: setTimeout(() => hold.resolve(), this.holdMs),
    };
    this.holds.add(hold);
    signal.addEventListener("abort", () => hold.resolve(), { once: true });
    return promise;
  }

  private wakeHolds(): void {
    // Deleting the current entry during Set iteration is well-defined.
    for (const hold of this.holds) hold.resolve();
  }
}
