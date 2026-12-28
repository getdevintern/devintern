import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { loadLinearOAuthCredential, saveLinearOAuthCredential } from "@devintern/task-trackers";

import { parseConnectArgs, runWorkerConnectCommand } from "../src/lib/init/worker-connect";
import { collectWorkerDoctorChecks } from "../src/lib/observability/worker-readiness";
import { buildWorkerDoctorReport } from "../src/lib/observability/readiness-json";
import { connectRelayTarget, loadRelayState, saveRelayState } from "../src/lib/relay/connect";
import {
  codeChallengeFor,
  createPkce,
  loadPendingLinearAuthorization,
  parseLinearCallback,
} from "../src/lib/relay/linear-oauth";
import { exchangeLinearOAuthToken } from "../src/lib/relay/linear-oauth-token";
import { describeWorkerConflicts } from "../src/lib/relay/worker-identity";
import { resetLinearOAuthAvailability } from "../src/lib/relay/linear-oauth-availability";
import { startMockRelay } from "./helpers/mock-linear-relay";
import { shortenRelayProbeTimeout } from "./helpers/short-relay-probe-timeout";

let workspaceDir: string;
let output: string[];
let spies: Array<{ mockRestore: () => void }>;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "linear-connect-"));
  writeFileSync(
    join(workspaceDir, "workspace.toml"),
    `[defaults]
tracker = "linear"
task_query = "{}"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"
`,
  );
  saveRelayState(
    {
      relayUrl: "https://relay.test",
      customerId: "customer-1",
      connectedAt: "2026-01-01T00:00:00.000Z",
      registrations: [],
      relayToken: "drt_test",
    },
    workspaceDir,
  );
  resetLinearOAuthAvailability();
  output = [];
  spies = (["log", "warn", "error"] as const).map((method) =>
    spyOn(console, method).mockImplementation((...values: unknown[]) => {
      output.push(values.join(" "));
    }),
  );
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  rmSync(workspaceDir, { recursive: true, force: true });
});

/** Mock relay + Linear GraphQL. The relay exchanges and refreshes Linear tokens. */
function backend(
  options: {
    polls?: unknown[];
    registerStatus?: number[];
    viewerStatus?: number[];
    /** What `GET /v1/capabilities` does; defaults to Linear sign-in enabled. */
    capabilities?: "disabled" | "older" | "timeout" | "network" | "error";
    /** Make `linear-oauth-start` answer with this status and error. */
    start?: { status: number; error: string };
    /** Set to make the relay support per-worker routing. */
    workerId?: string;
    /** `linear-oauth-token` responses, in order; the default returns a token pair. */
    token?: Array<{ status?: number; body?: unknown }>;
    /** `linear-oauth-refresh` responses, in order; the default rotates the pair. */
    refresh?: Array<{ status?: number; body?: unknown }>;
  } = {},
) {
  // Restored with the console spies after each test.
  if (options.capabilities === "timeout") spies.push(shortenRelayProbeTimeout());
  const viewerStatus = [...(options.viewerStatus ?? [])];
  const polls = [...(options.polls ?? [{ status: "authorized", code: "code-1" }])];
  const registerStatus = [...(options.registerStatus ?? [])];
  const tokenResponses = [...(options.token ?? [])];
  const refreshResponses = [...(options.refresh ?? [])];
  const calls = {
    relay: [] as Array<Record<string, unknown>>,
    /** Direct use of Linear's token endpoint; must stay empty. */
    directToken: [] as string[],
  };
  const defaultToken = (action: string) => ({
    accessToken: action === "linear-oauth-token" ? "lin-access" : "lin-access-2",
    refreshToken: "lin-refresh",
    expiresIn: 86_400,
    scope: "read write app:assignable app:mentionable",
    tokenType: "Bearer",
  });
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://api.linear.app/oauth/token") {
      calls.directToken.push(url);
      return new Response("Linear's token endpoint must not be called", { status: 500 });
    }
    if (url.includes("api.linear.app/graphql")) {
      const failure = viewerStatus.shift();
      if (failure) return new Response("unavailable", { status: failure });
      return Response.json({
        data: { viewer: { id: "app-user", organization: { id: "org-1", name: "Acme" } } },
      });
    }
    if (url.endsWith("/v1/worker/register") && options.workerId) {
      return Response.json({ worker: { workerId: options.workerId }, cursor: 0 });
    }
    if (url.endsWith("/v1/capabilities")) {
      if (options.capabilities === "older") return new Response("not found", { status: 404 });
      if (options.capabilities === "error") return new Response("boom", { status: 500 });
      if (options.capabilities === "network") throw new TypeError("fetch failed");
      if (options.capabilities === "timeout") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      }
      return Response.json({ linearOAuth: options.capabilities !== "disabled" });
    }
    if (!url.endsWith("/v1/connect")) return new Response("not found", { status: 404 });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.relay.push(body);
    if (body.action === "register-source") {
      return Response.json({
        ingestUrl: "https://relay.test/v1/in/linear",
        registrations: [{ kind: "source", key: "linear", createdAt: 1, lastEventAt: null }],
      });
    }
    if (body.action === "linear-oauth-start" && options.start) {
      return Response.json({ error: options.start.error }, { status: options.start.status });
    }
    if (body.action === "linear-oauth-start") {
      return Response.json({
        authorizeUrl: `https://linear.app/oauth/authorize?state=${String(body.state)}`,
        clientId: "client-1",
        redirectUri: "https://relay.test/v1/linear/callback",
        expiresAt: Date.now() + 900_000,
      });
    }
    if (body.action === "linear-oauth-poll") return Response.json(polls.shift());
    if (body.action === "linear-oauth-token" || body.action === "linear-oauth-refresh") {
      const queue = body.action === "linear-oauth-token" ? tokenResponses : refreshResponses;
      const next = queue.shift();
      if (next?.status && next.status !== 200) {
        return Response.json(next.body ?? {}, { status: next.status });
      }
      return Response.json(next?.body ?? defaultToken(body.action));
    }
    const status = registerStatus.shift() ?? 200;
    if (status !== 200) return Response.json({ error: "relay down" }, { status });
    return Response.json({
      organizationId: "org-1",
      organizationName: "Acme",
      registrations: [{ kind: "source", key: "linear", createdAt: 1, lastEventAt: null }],
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** The relay actions that asked it to exchange a Linear authorization code. */
function tokenExchanges(
  calls: ReturnType<typeof backend>["calls"],
): Array<Record<string, unknown>> {
  return calls.relay.filter((body) => body.action === "linear-oauth-token");
}

async function runJson(args: string[], fetchImpl: typeof fetch) {
  let stdout = "";
  const code = await runWorkerConnectCommand(["linear", ...args, "--json"], {
    workspaceDir,
    relayUrl: "https://relay.test",
    fetchImpl,
    getAccessToken: async () => "session",
    writeStdout: (text) => {
      stdout += text;
    },
    writeStderr: (text) => {
      output.push(text);
    },
  });
  return { code, doc: JSON.parse(stdout) };
}

const pending = () => loadPendingLinearAuthorization(workspaceDir)!;
const stored = () => loadLinearOAuthCredential({ workspaceDir });

describe("PKCE and callback parsing", () => {
  test("derives the S256 challenge (RFC 7636 appendix B)", () => {
    expect(codeChallengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
    const pkce = createPkce();
    expect(pkce.codeChallenge).toBe(codeChallengeFor(pkce.codeVerifier));
    expect(Buffer.from(pkce.state, "base64url")).toHaveLength(32);
  });

  test("reads code, state, and errors from a pasted address", () => {
    expect(parseLinearCallback(" 'https://relay.test/v1/linear/callback?code=c&state=s' ")).toEqual(
      { code: "c", state: "s" },
    );
    expect(parseLinearCallback("code=c&state=s#frag")).toEqual({ code: "c", state: "s" });
    expect(parseLinearCallback("https://x/cb?error=access_denied&state=s")).toEqual({
      error: "access_denied",
      state: "s",
    });
    expect(parseLinearCallback("https://x/cb?code=c")).toBeNull();
    expect(parseLinearCallback("nonsense")).toBeNull();
  });

  test("never echoes a key passed as an argument", () => {
    for (const args of [
      ["linear", "--api-key", "lin_api_secret"],
      ["linear", "--api-key=lin_api_secret"],
    ]) {
      const parsed = parseConnectArgs(args);
      expect(parsed.error).toContain("never accepted");
      expect(parsed.error).not.toContain("lin_api_secret");
    }
  });
});

describe("devintern worker connect linear", () => {
  test("waits for approval, exchanges with PKCE, saves, and registers", async () => {
    const { fetchImpl, calls } = backend({
      polls: [{ status: "pending" }, { status: "authorized", code: "code-1" }],
    });
    const opened: string[] = [];

    const code = await connectRelayTarget("linear", {
      workingDir: workspaceDir,
      relayUrl: "https://relay.test",
      fetchImpl,
      getAccessToken: async () => "session",
      sleep: async () => {},
      openUrl: async (url) => {
        opened.push(url);
      },
    });

    expect(code).toBe(0);
    const start = calls.relay[0]!;
    expect(opened).toEqual([`https://linear.app/oauth/authorize?state=${String(start.state)}`]);
    const exchange = tokenExchanges(calls)[0]!;
    expect(exchange).toMatchObject({ state: start.state });
    expect(codeChallengeFor(String(exchange.codeVerifier))).toBe(String(start.codeChallenge));
    expect(exchange.clientSecret).toBeUndefined();
    expect(calls.directToken).toEqual([]);
    expect(stored()).toMatchObject({
      accessToken: "lin-access",
      refreshToken: "lin-refresh",
      organizationName: "Acme",
      appUserId: "app-user",
      clientId: "client-1",
    });
    expect(calls.relay.at(-1)).toMatchObject({
      action: "register-linear-app",
      accessToken: "lin-access",
    });
    expect(loadRelayState(workspaceDir)?.sources).toEqual([{ source: "linear" }]);
    expect(loadPendingLinearAuthorization(workspaceDir)).toBeNull();
    expect(output.join("\n")).toContain('then click "Connect Linear" on the DevIntern page');
    expect(output.join("\n")).toContain(
      'Waiting for the approval in Linear and the "Connect Linear" click...',
    );
    expect(output.join("\n")).not.toContain("lin-access");
  });

  test("--no-wait exits 2 with a linear_authorize step; --status finishes", async () => {
    const { fetchImpl } = backend({
      polls: [{ status: "pending" }, { status: "authorized", code: "code-1" }],
    });

    const started = await runJson(["--no-wait"], fetchImpl);

    expect(started.code).toBe(2);
    expect(started.doc.result).toBe("action_required");
    expect(started.doc.nextSteps).toEqual([
      expect.objectContaining({
        id: "linear_authorize",
        url: pending().authorizeUrl,
        message: expect.stringContaining('clicks "Connect Linear" on the DevIntern page'),
        command: expect.stringContaining("devintern worker connect linear --status --json"),
      }),
    ]);
    expect(JSON.stringify(started.doc)).not.toContain(pending().codeVerifier);
    const file = join(workspaceDir, "state", "code", "linear-oauth.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const waiting = await runJson(["--status"], fetchImpl);
    expect(waiting.code).toBe(0);
    expect(waiting.doc.result).toBe("pending");

    const done = await runJson(["--status"], fetchImpl);
    expect(done.code).toBe(0);
    expect(done.doc.result).toBe("connected");
    expect(existsSync(file)).toBe(false);
    expect(stored()?.accessToken).toBe("lin-access");
  });

  test("replaces the pending authorization atomically with mode 0600", async () => {
    const { fetchImpl } = backend();
    const dir = join(workspaceDir, "state", "code");
    const file = join(dir, "linear-oauth.json");
    await runJson(["--no-wait"], fetchImpl);
    chmodSync(file, 0o644);
    // A hard link keeps the old contents only if the file is replaced, not rewritten.
    const previous = join(workspaceDir, "previous.json");
    linkSync(file, previous);
    const before = readFileSync(previous, "utf8");

    await runJson(["--no-wait"], fetchImpl);

    expect(readFileSync(previous, "utf8")).toBe(before);
    expect(readFileSync(file, "utf8")).not.toBe(before);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("--complete exchanges the pasted code only for the matching state", async () => {
    const { fetchImpl, calls } = backend();
    await runJson(["--no-wait"], fetchImpl);
    const { state } = pending();

    const wrong = await runJson(["--complete", "https://x/cb?code=c&state=other"], fetchImpl);
    expect(wrong.code).toBe(1);
    expect(wrong.doc.code).toBe("state_mismatch");
    expect(tokenExchanges(calls)).toHaveLength(0);

    const done = await runJson(["--complete", `https://x/cb?code=c&state=${state}`], fetchImpl);
    expect(done.code).toBe(0);
    // The relay may not have stored the code when the callback never reached it.
    expect(tokenExchanges(calls)[0]).toMatchObject({ state, code: "c" });
  });

  test("a relay that still has no code for the state fails cleanly", async () => {
    const { fetchImpl } = backend({
      token: [{ status: 400, body: { error: "no code for this state" } }],
    });
    await runJson(["--no-wait"], fetchImpl);
    const { state } = pending();

    const result = await runJson(["--complete", `https://x/cb?code=c&state=${state}`], fetchImpl);

    expect(result.code).toBe(1);
    expect(result.doc.code).toBe("token_exchange_failed");
    expect(result.doc.error).toContain("no code for this state");
    expect(loadPendingLinearAuthorization(workspaceDir)).toBeNull();
    expect(stored()).toBeNull();
  });

  test("a permanent relay exchange failure forgets the attempt", async () => {
    const { fetchImpl, calls } = backend({
      token: [{ status: 400, body: { error: "invalid_client", status: 400 } }],
    });
    await runJson(["--no-wait"], fetchImpl);

    const result = await runJson(["--status"], fetchImpl);

    expect(result.code).toBe(1);
    expect(result.doc.code).toBe("token_exchange_failed");
    expect(result.doc.error).toContain("invalid_client");
    expect(result.doc.error).toContain("devintern worker connect linear");
    expect(loadPendingLinearAuthorization(workspaceDir)).toBeNull();
    expect(stored()).toBeNull();
    expect(calls.directToken).toEqual([]);
  });

  test("a transient relay exchange failure keeps the approval for --status", async () => {
    const { fetchImpl, calls } = backend({
      token: [{ status: 502, body: { error: "linear_unavailable" } }, {}],
    });
    await runJson(["--no-wait"], fetchImpl);

    const failed = await runJson(["--status"], fetchImpl);
    expect(failed.code).toBe(1);
    expect(failed.doc.error).toContain("Linear token exchange failed");
    expect(failed.doc.error).toContain("The approval is saved");
    expect(pending().code).toBe("code-1");

    const done = await runJson(["--status"], fetchImpl);
    expect(done.code).toBe(0);
    expect(stored()?.accessToken).toBe("lin-access");
    expect(tokenExchanges(calls)).toHaveLength(2);
    expect(calls.directToken).toEqual([]);
  });

  test("an older relay without the token actions keeps the approval", async () => {
    const { fetchImpl, calls } = backend({
      token: [{ status: 400, body: { error: "unsupported action: linear-oauth-token" } }],
    });
    await runJson(["--no-wait"], fetchImpl);

    const failed = await runJson(["--status"], fetchImpl);

    expect(failed.code).toBe(1);
    expect(failed.doc.code).toBe("relay_too_old");
    expect(failed.doc.error).toContain("Update the relay");
    expect(failed.doc.error).toContain("LINEAR_API_KEY");
    expect(pending().code).toBe("code-1");
    expect(stored()).toBeNull();
    expect(calls.directToken).toEqual([]);
  });

  test("a 401 from the relay asks for a new session and keeps the approval", async () => {
    const { fetchImpl, calls } = backend({
      token: [{ status: 401, body: { error: "unauthorized" } }, {}],
    });
    await runJson(["--no-wait"], fetchImpl);

    const failed = await runJson(["--status"], fetchImpl);
    expect(failed.code).toBe(1);
    expect(failed.doc.code).toBe("relay_login_required");
    expect(failed.doc.error).toContain("devintern worker login");
    expect(pending().code).toBe("code-1");
    expect(stored()).toBeNull();

    expect((await runJson(["--status"], fetchImpl)).code).toBe(0);
    expect(stored()?.accessToken).toBe("lin-access");
    expect(tokenExchanges(calls)).toHaveLength(2);
    expect(calls.directToken).toEqual([]);
  });

  test.each([403, 404, 409])(
    "a %i from the relay is permanent and forgets the attempt",
    async (status) => {
      const { fetchImpl } = backend({
        token: [{ status, body: { error: `refused_${status}` } }],
      });
      await runJson(["--no-wait"], fetchImpl);

      const result = await runJson(["--status"], fetchImpl);

      expect(result.code).toBe(1);
      expect(result.doc.code).toBe("token_exchange_failed");
      expect(result.doc.error).toContain(`refused_${status}`);
      expect(loadPendingLinearAuthorization(workspaceDir)).toBeNull();
      expect(stored()).toBeNull();
    },
  );

  test("a failed registration is retried by --status without a new authorization", async () => {
    const { fetchImpl, calls } = backend({ registerStatus: [503] });
    await runJson(["--no-wait"], fetchImpl);

    const failed = await runJson(["--status"], fetchImpl);
    expect(failed.code).toBe(1);
    expect(failed.doc.error).toContain("The approval is saved");
    expect((await runJson(["--status"], fetchImpl)).code).toBe(0);
    expect(tokenExchanges(calls)).toHaveLength(1);
  });

  test("a failed organization lookup keeps the tokens for --status", async () => {
    // 400: a retryable status would be absorbed by the client's own retry.
    const { fetchImpl, calls } = backend({ viewerStatus: [400] });
    await runJson(["--no-wait"], fetchImpl);
    const { state } = pending();
    const file = join(workspaceDir, "credentials", "pending-linear.json");

    const failed = await runJson(["--complete", `https://x/cb?code=c&state=${state}`], fetchImpl);
    expect(failed.code).toBe(1);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    expect((await runJson(["--status"], fetchImpl)).code).toBe(0);
    expect(tokenExchanges(calls)).toHaveLength(1);
    expect(stored()?.accessToken).toBe("lin-access");
    expect(existsSync(file)).toBe(false);
  });

  test("a late registration retry refreshes through the relay", async () => {
    const { fetchImpl, calls } = backend({ registerStatus: [503] });
    await runJson(["--no-wait"], fetchImpl);
    await runJson(["--status"], fetchImpl);
    await saveLinearOAuthCredential({ ...stored()!, expiresAt: Date.now() - 1 }, { workspaceDir });

    expect((await runJson(["--status"], fetchImpl)).code).toBe(0);
    expect(calls.relay.at(-1)).toMatchObject({ accessToken: "lin-access-2" });
    const refreshed = calls.relay.find((body) => body.action === "linear-oauth-refresh")!;
    expect(refreshed).toMatchObject({
      refreshToken: "lin-refresh",
      organizationId: "org-1",
    });
    expect(calls.directToken).toEqual([]);
  });

  test("a denied authorization fails and forgets the attempt", async () => {
    const { fetchImpl } = backend({ polls: [{ status: "denied", error: "access_denied" }] });
    await runJson(["--no-wait"], fetchImpl);

    const result = await runJson(["--status"], fetchImpl);

    expect(result.doc.code).toBe("authorization_denied");
    expect(loadPendingLinearAuthorization(workspaceDir)).toBeNull();
    expect(stored()).toBeNull();
  });

  /** Start a waiting `connect linear` and run `meanwhile` during its first sleep. */
  async function waitWhile(fetchImpl: typeof fetch, meanwhile: () => Promise<unknown>) {
    let ran = false;
    return connectRelayTarget("linear", {
      workingDir: workspaceDir,
      relayUrl: "https://relay.test",
      fetchImpl,
      getAccessToken: async () => "session",
      openUrl: async () => {},
      sleep: async () => {
        if (ran) return;
        ran = true;
        await meanwhile();
      },
    });
  }
  const completePending = (fetchImpl: typeof fetch) =>
    runJson(["--complete", `https://x/cb?code=c&state=${pending().state}`], fetchImpl);

  test("a waiting command succeeds when --complete finishes elsewhere", async () => {
    const { fetchImpl, calls } = backend({ polls: [{ status: "pending" }] });

    const code = await waitWhile(fetchImpl, () => completePending(fetchImpl));

    expect(code).toBe(0);
    expect(tokenExchanges(calls)).toHaveLength(1);
    expect(output.join("\n")).not.toContain("Linear connect failed");
  });

  test("a waiting command picks up a --status retry of a failed --complete", async () => {
    const { fetchImpl, calls } = backend({
      polls: [{ status: "pending" }],
      registerStatus: [503],
    });
    let sleeps = 0;

    const code = await connectRelayTarget("linear", {
      workingDir: workspaceDir,
      relayUrl: "https://relay.test",
      fetchImpl,
      getAccessToken: async () => "session",
      openUrl: async () => {},
      sleep: async () => {
        sleeps++;
        if (sleeps === 1) await completePending(fetchImpl);
        if (sleeps === 2) await runJson(["--status"], fetchImpl);
      },
    });

    expect(code).toBe(0);
    // The approved attempt is left to its holder instead of being polled.
    expect(calls.relay.filter((body) => body.action === "linear-oauth-poll")).toHaveLength(1);
  });

  test("a waiting command leaves a newer attempt alone", async () => {
    const { fetchImpl } = backend({ polls: [{ status: "pending" }] });
    let newer = "";

    const code = await waitWhile(fetchImpl, async () => {
      await runJson(["--no-wait"], fetchImpl);
      newer = pending().state;
    });

    expect(code).toBe(1);
    expect(pending().state).toBe(newer);
    expect(output.join("\n")).toContain("ended or replaced this authorization");
  });

  test("--api-key and OAuth flags cannot be combined", async () => {
    const result = await runJson(["--api-key", "--no-wait"], backend().fetchImpl);

    expect(result.code).toBe(1);
    expect(result.doc.error).toBe("--api-key and --no-wait cannot be combined.");
  });
});

describe("connect linear on a relay without Linear sign-in", () => {
  const NOT_AVAILABLE = "Linear sign-in isn't available on this relay yet";
  const saved = process.env.LINEAR_API_KEY;
  let webhooks: string[];

  beforeEach(() => {
    delete process.env.LINEAR_API_KEY;
    webhooks = [];
    // The webhook is looked up and created with the global fetch.
    spies.push(
      spyOn(globalThis, "fetch").mockImplementation((async (
        _input: unknown,
        init?: RequestInit,
      ) => {
        const body = String(init?.body);
        if (body.includes("query Webhooks")) {
          return Response.json({
            data: { webhooks: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
          });
        }
        webhooks.push(body);
        return Response.json({
          data: { webhookCreate: { success: true, webhook: { id: "wh-1" } } },
        });
      }) as typeof fetch),
    );
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = saved;
  });

  /** The relay definitely has no Linear OAuth. */
  const cases = [
    ["linearOAuth false", { capabilities: "disabled" }],
    ["an older relay (404)", { capabilities: "older" }],
    ["an unsupported action", { start: { status: 400, error: "unsupported action" } }],
  ] as const;

  /** The relay gave no answer, so it may well have Linear OAuth. */
  const unknownCases = [
    ["a timeout", { capabilities: "timeout" }],
    ["a network error", { capabilities: "network" }],
    ["a 500 from capabilities", { capabilities: "error" }],
    ["a 503 from the start", { start: { status: 503, error: "not configured" } }],
  ] as const;

  /** A failed run that registered neither a relay source nor a Linear webhook. */
  async function expectRefused(options: Parameters<typeof backend>[0], code: string) {
    const { fetchImpl, calls } = backend(options);

    const run = await runJson(["--no-wait"], fetchImpl);

    expect(run.code).toBe(1);
    expect(run.doc).toMatchObject({ result: "failure", code });
    expect(run.doc.error).toContain("devintern worker connect linear --workspace");
    expect(run.doc.error).toContain("--api-key");
    expect(run.doc.nextSteps).toBeUndefined();
    expect(calls.relay.map((body) => body.action)).not.toContain("register-source");
    expect(webhooks).toHaveLength(0);
    expect(loadPendingLinearAuthorization(workspaceDir)).toBeNull();
    return run.doc.error as string;
  }

  test.each(cases)(
    "%s fails with linear_oauth_unavailable without a key",
    async (_name, options) => {
      const error = await expectRefused(options, "linear_oauth_unavailable");

      expect(error).toStartWith(`${NOT_AVAILABLE}. Set LINEAR_API_KEY and run`);
    },
  );

  test.each(cases)("%s registers the webhook with LINEAR_API_KEY", async (_name, options) => {
    process.env.LINEAR_API_KEY = "lin_api_set";
    const { fetchImpl, calls } = backend(options);

    const { code, doc } = await runJson([], fetchImpl);

    expect(code).toBe(0);
    expect(doc.result).toBe("connected");
    expect(doc.warnings).toEqual([
      `${NOT_AVAILABLE}; registering a webhook with LINEAR_API_KEY instead.`,
    ]);
    expect(calls.relay.map((body) => body.action)).toContain("register-source");
    expect(webhooks).toHaveLength(1);
    expect(output.join("\n")).not.toContain("lin_api_set");
  });

  describe.each(["", "lin_api_set"])("with LINEAR_API_KEY=%p", (key) => {
    test.each(unknownCases)(
      "%s asks to retry and registers nothing",
      async (_name, options) => {
        if (key) process.env.LINEAR_API_KEY = key;

        const error = await expectRefused(options, "linear_oauth_unknown");

        expect(error).toStartWith("Could not check whether this relay offers Linear sign-in.");
        expect(error).toContain("Try again later");
      },
      15_000,
    );
  });

  test.each([...cases, ...unknownCases])(
    "%s keeps a saved OAuth connection instead of registering a webhook",
    async (_name, options) => {
      await runJson([], backend().fetchImpl);
      expect(loadLinearOAuthCredential({ workspaceDir })).not.toBeNull();
      resetLinearOAuthAvailability();
      process.env.LINEAR_API_KEY = "lin_api_set";
      const { fetchImpl, calls } = backend(options);

      const { code, doc } = await runJson([], fetchImpl);

      expect(code).toBe(1);
      expect(doc.error).toContain("A Linear OAuth connection is already saved");
      expect(calls.relay.map((body) => body.action)).not.toContain("register-source");
      expect(webhooks).toHaveLength(0);
    },
    15_000,
  );

  test("a signed-out run without a key still says sign-in is unavailable", async () => {
    let stdout = "";
    const code = await runWorkerConnectCommand(["linear", "--json"], {
      workspaceDir,
      relayUrl: "https://relay.test",
      fetchImpl: backend({ capabilities: "disabled" }).fetchImpl,
      getAccessToken: async () => {
        throw new Error("Not authenticated");
      },
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
    });

    expect(code).toBe(1);
    expect(JSON.parse(stdout).code).toBe("linear_oauth_unavailable");
  });

  test("a takeover step after the fallback keeps --api-key", async () => {
    process.env.LINEAR_API_KEY = "lin_api_set";
    const { fetchImpl } = backend({ capabilities: "disabled", workerId: `wkr_${"a".repeat(32)}` });
    const conflicted = (async (input: unknown, init?: RequestInit) =>
      String(input).endsWith("/v1/worker/register")
        ? Response.json({
            worker: { workerId: `wkr_${"a".repeat(32)}` },
            cursor: 0,
            conflicts: [
              {
                kind: "source",
                key: "linear",
                ownerWorkerId: `wkr_${"b".repeat(32)}`,
                ownerLabel: "other-host",
                lastSeenAt: 1_700_000_000_000,
              },
            ],
          })
        : fetchImpl(input as string, init)) as typeof fetch;

    const { doc } = await runJson([], conflicted);

    expect(doc.nextSteps[0].command).toStartWith(
      "devintern worker connect linear --api-key --takeover --json",
    );
  });

  test("--status still finishes an authorization already started", async () => {
    await runJson(["--no-wait"], backend().fetchImpl);
    resetLinearOAuthAvailability();

    const done = await runJson(["--status"], backend({ capabilities: "disabled" }).fetchImpl);

    expect(done.doc.result).toBe("connected");
  });
});

describe("worker doctor with Linear OAuth", () => {
  let relay: ReturnType<typeof startMockRelay>;
  beforeEach(() => {
    relay = startMockRelay("available");
  });
  afterEach(() => relay.stop());

  const doctor = (probeError?: Error) =>
    collectWorkerDoctorChecks(
      { offline: !probeError },
      {
        probeCredentials: async () => {
          if (probeError) throw probeError;
        },
        processEnv: { WORKER_RELAY_URL: relay.url },
        resolveWorkspaceDir: () => workspaceDir,
        checkHarness: async () => ({ id: "harness", label: "Agent", status: "ok" }),
        checkSandbox: async () => ({ id: "sandbox", label: "Sandbox", status: "ok" }),
      },
    );

  const save = (needsReauth: boolean) =>
    saveLinearOAuthCredential(
      {
        version: 1,
        accessToken: "a",
        refreshToken: "r",
        expiresAt: Date.parse("2030-01-02T03:04:05.000Z"),
        organizationId: "org-1",
        organizationName: "Acme",
        appUserId: "u",
        scopes: [],
        clientId: "c",
        ...(needsReauth ? { needsReauth: true } : {}),
      },
      { workspaceDir },
    );

  test("reports kind, organization, and expiry", async () => {
    await save(false);

    const row = (await doctor()).find((check) => check.id === "credentials");

    expect(row).toMatchObject({
      status: "ok",
      detail:
        "linear ([defaults]): OAuth, organization Acme, access token expires 2030-01-02T03:04:05.000Z",
    });
  });

  test("needsReauth fails with the connect linear next step", async () => {
    await save(true);

    const checks = await doctor();
    const row = checks.find((check) => check.id === "credentials");
    const report = buildWorkerDoctorReport(checks, { workspaceDir, offline: true, env: {} });

    expect(row?.status).toBe("fail");
    expect(row?.hint).toContain("devintern worker connect linear");
    expect(report.nextSteps).toContainEqual(
      expect.objectContaining({
        id: "linear_authorize",
        command: expect.stringContaining("devintern worker connect linear --no-wait --json"),
      }),
    );
  });

  /** Next step ids and the credentials row for a healthy connection whose probe throws. */
  const probed = async (message: string) => {
    await save(false);
    const checks = await doctor(new Error(message));
    const row = checks.find((check) => check.id === "credentials");
    const report = buildWorkerDoctorReport(checks, { workspaceDir, offline: false, env: {} });
    return { row, steps: report.nextSteps.map((step) => step.id) };
  };

  test("a 503 probe asks for a re-check, not a new authorization", async () => {
    const { row, steps } = await probed("Linear API error (503): unavailable");

    expect(row?.status).toBe("fail");
    expect(row?.detail).toContain("Linear API error (503)");
    expect(row?.hint).toContain("devintern worker doctor");
    expect(row?.hint).not.toContain("connect linear");
    expect(steps).toContain("retry-credentials");
    expect(steps).not.toContain("linear_authorize");
    expect(steps).not.toContain("fix-credentials");
  });

  test("a 401 probe asks to authorize again", async () => {
    const { row, steps } = await probed("Linear API error (401): unauthorized");

    expect(row?.hint).toContain("devintern worker connect linear");
    expect(steps).toContain("linear_authorize");
  });
});

describe("follow-up commands", () => {
  test("--takeover given with --no-wait applies when --status registers", async () => {
    const { fetchImpl, calls } = backend({
      registerStatus: [503],
      workerId: "wkr_0123456789abcdef0123456789abcdef",
    });
    await runJson(["--no-wait", "--takeover"], fetchImpl);

    expect((await runJson(["--status"], fetchImpl)).code).toBe(1);
    expect((await runJson(["--status"], fetchImpl)).code).toBe(0);

    const registrations = calls.relay.filter((body) => body.action === "register-linear-app");
    expect(registrations).toHaveLength(2);
    for (const body of registrations) expect(body.takeover).toBe(true);
  });

  test("printed commands name a non-default workspace", async () => {
    const { fetchImpl } = backend({ registerStatus: [503] });
    const flag = `--workspace ${join(workspaceDir, "workspace.toml")}`;

    await runJson(["--no-wait"], fetchImpl);
    expect(output.join("\n")).toContain(`${flag} --complete '<address>'`);
    expect(output.join("\n")).toContain(`${flag} --status`);

    const failed = await runJson(["--status"], fetchImpl);
    expect(failed.doc.error).toContain(`${flag} --status`);
  });
});

describe("registration during the code exchange", () => {
  const workerId = `wkr_${"a".repeat(32)}`;
  const exchanged = (registration: unknown) => ({
    token: [
      {
        body: {
          accessToken: "lin-access",
          refreshToken: "lin-refresh",
          expiresIn: 86_400,
          scope: "read write",
          registration,
        },
      },
    ],
  });
  const registers = (calls: ReturnType<typeof backend>["calls"]) =>
    calls.relay.filter((body) => body.action === "register-linear-app");

  test("sends the worker fields and takeover with the exchange", async () => {
    const { fetchImpl, calls } = backend({ workerId });
    await runJson(["--no-wait", "--takeover"], fetchImpl);
    await runJson(["--status"], fetchImpl);

    expect(tokenExchanges(calls)).toEqual([expect.objectContaining({ workerId, takeover: true })]);
  });

  test("sends the team with the exchange", async () => {
    let sent: Record<string, unknown> = {};
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return Response.json({ accessToken: "a", refreshToken: "r", expiresIn: 60 });
    }) as typeof fetch;

    await exchangeLinearOAuthToken(
      { state: "s", codeVerifier: "v", relayUrl: "https://relay.test", team: "web" },
      { accessToken: "session", fetchImpl },
    );

    expect(sent.team).toBe("web");
  });

  test("a registered response skips register-linear-app and records the source", async () => {
    const registrations = [{ kind: "source", key: "linear", createdAt: 7, lastEventAt: null }];
    const { fetchImpl, calls } = backend(
      exchanged({
        status: "registered",
        organizationId: "org-1",
        organizationName: "Acme",
        registrations,
      }),
    );
    await runJson(["--no-wait"], fetchImpl);

    const result = await runJson(["--status"], fetchImpl);

    expect(result.code).toBe(0);
    expect(result.doc.result).toBe("connected");
    expect(output.join("\n")).toContain("✅ Connected Linear (Acme) with OAuth");
    expect(registers(calls)).toEqual([]);
    expect(loadRelayState(workspaceDir)).toMatchObject({
      sources: [{ source: "linear" }],
      registrations,
    });
    expect(loadPendingLinearAuthorization(workspaceDir)).toBeNull();
    expect(stored()?.accessToken).toBe("lin-access");
  });

  test("refreshes worker.owned from annotated registrations after the exchange", async () => {
    const workerId = `wkr_${"a".repeat(32)}`;
    const otherId = `wkr_${"b".repeat(32)}`;
    saveRelayState(
      {
        relayUrl: "https://relay.test",
        customerId: "customer-1",
        connectedAt: "2026-01-01T00:00:00.000Z",
        registrations: [],
        relayToken: "drt_test",
        worker: {
          workerId,
          label: "host-a:ws-00000000",
          registeredAt: "2026-01-01T00:00:00.000Z",
          startCursor: 0,
          owned: [{ kind: "source", key: "jira" }],
        },
      },
      workspaceDir,
    );
    const registrations = [
      {
        kind: "source",
        key: "linear",
        createdAt: 7,
        lastEventAt: null,
        ownerWorkerId: workerId,
      },
      {
        kind: "source",
        key: "jira",
        createdAt: 8,
        lastEventAt: null,
        ownerWorkerId: otherId,
      },
    ];
    const { fetchImpl } = backend({
      workerId,
      ...exchanged({
        status: "registered",
        organizationId: "org-1",
        organizationName: "Acme",
        registrations,
      }),
    });
    await runJson(["--no-wait"], fetchImpl);

    const result = await runJson(["--status"], fetchImpl);

    expect(result.code).toBe(0);
    expect(loadRelayState(workspaceDir)?.worker?.owned).toEqual([
      { kind: "source", key: "linear" },
    ]);
  });

  test.each([
    ["an older relay (no registration field)", undefined],
    ["a failed registration", { status: "failed", error: "Linear is down" }],
    ["an unknown status", { status: "later" }],
  ])("calls register-linear-app after %s", async (_name, registration) => {
    const { fetchImpl, calls } = backend(exchanged(registration));
    await runJson(["--no-wait"], fetchImpl);

    expect((await runJson(["--status"], fetchImpl)).code).toBe(0);
    expect(registers(calls)).toHaveLength(1);
  });

  test("a refused response fails like the 409, and --takeover registers separately", async () => {
    const error = "Organization is connected to another account. Rerun with --takeover.";
    const code = "linear_org_owned_by_other_account";
    const refused = backend({ workerId, ...exchanged({ status: "refused", code, error }) });
    await runJson(["--no-wait"], refused.fetchImpl);

    output = [];
    const result = await runJson(["--status"], refused.fetchImpl);
    const refusedOutput = output.filter((line) => line.includes("Linear connect failed"));

    expect(result.code).toBe(1);
    expect(result.doc.error).toContain(error);
    expect(registers(refused.calls)).toEqual([]);
    expect(stored()?.accessToken).toBe("lin-access");
    expect(pending().registrationOnly).toBe(true);

    // The same attempt against a relay that refuses at register-linear-app.
    const conflicting = (async (input: unknown, init?: RequestInit) => {
      const body = init?.body ? String(init.body) : "";
      return body.includes('"register-linear-app"')
        ? Response.json({ error, code }, { status: 409 })
        : refused.fetchImpl(input as string, init);
    }) as typeof fetch;
    output = [];
    const conflict = await runJson(["--status"], conflicting);
    expect(conflict.code).toBe(result.code);
    expect(conflict.doc).toEqual(result.doc);
    expect(output.filter((line) => line.includes("Linear connect failed"))).toEqual(refusedOutput);

    expect((await runJson(["--status", "--takeover"], refused.fetchImpl)).code).toBe(0);
    expect(tokenExchanges(refused.calls)).toHaveLength(1);
    expect(registers(refused.calls)).toEqual([expect.objectContaining({ takeover: true })]);
  });
});

describe("takeover next step after a Linear ownership conflict", () => {
  const conflict = {
    kind: "source",
    key: "linear",
    ownerWorkerId: `wkr_${"b".repeat(32)}`,
    ownerLabel: "other-host",
    lastSeenAt: 1_700_000_000_000,
  };
  const refusal = () =>
    Response.json(
      { error: "owned", code: "registration_owned_by_other_worker", conflicts: [conflict] },
      { status: 409 },
    );

  /** The relay refuses the claim at worker registration, or the later source registration. */
  function conflicted(at: "identity" | "source") {
    const { fetchImpl } = backend({ workerId: `wkr_${"a".repeat(32)}` });
    return (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const body = url.includes("/v1/") && init?.body ? JSON.parse(String(init.body)) : {};
      if (at === "identity" && url.endsWith("/v1/worker/register") && !body.takeover) {
        return Response.json({
          worker: { workerId: `wkr_${"a".repeat(32)}` },
          cursor: 0,
          conflicts: [conflict],
        });
      }
      if (at === "source" && body.action === "register-linear-app" && !body.takeover) {
        return refusal();
      }
      return fetchImpl(input as string, init);
    }) as typeof fetch;
  }

  const step = (doc: { nextSteps: Array<{ command: string }> }) =>
    doc.nextSteps[0]!.command.replace(/ --workspace .*$/, "");

  /** The step's flags, as an agent would pass them back. */
  const flags = (command: string) =>
    command
      .split(" ")
      .slice(4)
      .filter((flag) => flag !== "--json");

  test("--api-key keeps the webhook flow", async () => {
    const { doc } = await runJson(["--api-key"], conflicted("identity"));
    expect(step(doc)).toBe("devintern worker connect linear --api-key --takeover --json");
    expect(parseConnectArgs(["linear", ...flags(step(doc))])).toMatchObject({
      apiKey: true,
      takeover: true,
    });
    expect(output.join("\n")).toContain("connect linear --api-key --takeover");
    expect(output.join("\n")).not.toContain("(OAuth)");
  });

  test("OAuth does not wait for the browser", async () => {
    const { doc } = await runJson(["--no-wait"], conflicted("identity"));
    expect(step(doc)).toBe("devintern worker connect linear --takeover --no-wait --json");
    expect((await runJson(flags(step(doc)), conflicted("identity"))).code).toBe(2);
  });

  test("a saved approval is finished with --status, not approved again", async () => {
    const fetchImpl = conflicted("source");
    await runJson(["--no-wait"], fetchImpl);
    const { doc } = await runJson(["--status"], fetchImpl);
    expect(doc.code).toBe("registration_owned_by_other_worker");
    expect(step(doc)).toBe("devintern worker connect linear --status --takeover --json");
    expect((await runJson(flags(step(doc)), fetchImpl)).doc.result).toBe("connected");
  });

  test("names both forms when the mode is unknown", () => {
    const [line] = describeWorkerConflicts([{ ...conflict, kind: "source" }]);
    expect(line).toContain("devintern worker connect linear --takeover (OAuth)");
    expect(line).toContain("devintern worker connect linear --api-key --takeover");
  });
});
