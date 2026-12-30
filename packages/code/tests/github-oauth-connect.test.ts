/**
 * "Sign in with GitHub": `devintern worker connect github`, `worker init` and
 * `worker doctor` against a mock relay. Nothing here talks to GitHub or the
 * hosted relay.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { LoginSkippedError } from "@devintern/auth";
import {
  githubOAuthCredentialPath,
  loadGitHubOAuthCredential,
  PromptAttemptsExceededError,
  saveGitHubOAuthCredential,
} from "@devintern/task-trackers";

import { isPromptAbort, promptInterruptedError } from "../src/lib/cli/prompt-abort";
import { licenseStep, relayStep } from "../src/lib/init/worker-init-activation";
import { runWorkerConnectCommand } from "../src/lib/init/worker-connect";
import type { WorkerConnectCommandDeps } from "../src/lib/init/worker-connect";
import { defaultSampleTicketOps, offerFirstTask } from "../src/lib/init/worker-init-first-task";
import { defaultDevinternLabelOps } from "../src/lib/init/worker-init-label";
import { githubTokenStep } from "../src/lib/init/worker-init-github-token";
import { reconfigureTracker } from "../src/lib/init/worker-init-tracker";
import {
  initExitCode,
  runNonInteractiveWorkerInit,
} from "../src/lib/init/worker-init-noninteractive";
import { emptyOutcome } from "../src/lib/init/worker-init-run";
import type { PromptRun } from "../src/lib/init/worker-init-run";
import { githubCredentialChecks } from "../src/lib/observability/github-credential-check";
import { collectWorkerDoctorChecks } from "../src/lib/observability/worker-readiness";
import type { WorkerDoctorDeps } from "../src/lib/observability/worker-readiness";
import { runServiceAction } from "../src/lib/worker/service-command";
import {
  markGitHubOAuthSupport,
  resetGitHubOAuthAvailability,
} from "../src/lib/relay/github-oauth";
import { failureOutcome } from "../src/lib/relay/connect-worker";
import {
  DEFAULT_RELAY_URL,
  RelayOwnershipConflictError,
  saveRelayState,
} from "../src/lib/relay/state";
import { renderNonInteractiveReport } from "../src/lib/init/worker-init-noninteractive-text";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";

const RELAY_URL = "https://relay.test";
const AUTHORIZE_URL = "https://github.com/login/oauth/authorize?client_id=Iv1.test";
const ENV_KEYS = [
  "DEVINTERN_WORKSPACE_DIR",
  "GITHUB_TOKEN",
  "WORKER_RELAY_URL",
  "LINEAR_API_KEY",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "GITHUB_APP_PRIVATE_KEY_BASE64",
];

type RelayMode = "supported" | "old";

interface MockRelay {
  fetchImpl: typeof fetch;
  actions: string[];
  poll: "pending" | "authorized" | "denied" | "expired";
  /** Replaces the `github-oauth-start` body. */
  start?: Record<string, unknown>;
  /** How many capability checks fail with 503; `"always"` fails every one. */
  capabilityFailures?: number | "always";
  /** Number of `GET /v1/capabilities` requests received. */
  capabilityRequests: number;
}

function mockRelay(mode: RelayMode): MockRelay {
  const relay: MockRelay = {
    actions: [],
    poll: "authorized",
    capabilityRequests: 0,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/capabilities")) {
        relay.capabilityRequests++;
        if (relay.capabilityFailures === "always") {
          return new Response("unavailable", { status: 503 });
        }
        if (typeof relay.capabilityFailures === "number" && relay.capabilityFailures > 0) {
          relay.capabilityFailures--;
          return new Response("unavailable", { status: 503 });
        }
        return Response.json(mode === "old" ? {} : { githubUserTokens: true });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      relay.actions.push(body.action ?? "");
      switch (body.action) {
        // The shapes below are the deployed relay's: no `clientId` on start,
        // epoch-millisecond expiries, and only `status` on poll.
        case "github-oauth-start":
          return Response.json(
            relay.start ?? { authorizeUrl: AUTHORIZE_URL, expiresAt: Date.now() + 600_000 },
          );
        case "github-oauth-poll":
          return Response.json({ status: relay.poll });
        case "github-oauth-token":
          return Response.json({
            accessToken: "ghu_test",
            expiresAt: Date.now() + 8 * 3600_000,
            refreshToken: "ghr_test",
            refreshTokenExpiresAt: Date.now() + 182 * 24 * 3600_000,
            login: "octocat",
            userId: 583231,
          });
        default:
          return Response.json({ error: "unsupported action" }, { status: 400 });
      }
    }) as typeof fetch,
  };
  return relay;
}

let workspaceDir: string;
let logs: string[];
const saved: Record<string, string | undefined> = {};
const original = { log: console.log, error: console.error };

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "github-oauth-connect-"));
  writeFileSync(
    join(workspaceDir, "workspace.toml"),
    `[defaults]
tracker = "linear"
worker_task_args = "--auto-commit"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"
`,
  );
  saveRelayState(
    {
      relayUrl: RELAY_URL,
      customerId: "customer-1",
      connectedAt: new Date().toISOString(),
      registrations: [],
      relayToken: "drt_test",
    },
    workspaceDir,
  );
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
  resetGitHubOAuthAvailability();
  logs = [];
  console.log = (...values: unknown[]) => logs.push(values.join(" "));
  console.error = console.log;
});

afterEach(() => {
  Object.assign(console, original);
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetGitHubOAuthAvailability();
  markGitHubOAuthSupport(DEFAULT_RELAY_URL, "no");
  rmSync(workspaceDir, { recursive: true, force: true });
});

/** Runs `connect github …` with the App pairing already done. */
function connect(
  relay: MockRelay,
  args: string[] = [],
  extra: Partial<WorkerConnectCommandDeps> = {},
): Promise<number> {
  return runWorkerConnectCommand(["github", ...args], {
    workspaceDir,
    relayUrl: RELAY_URL,
    fetchImpl: relay.fetchImpl,
    getAccessToken: async () => "session-token",
    openUrl: async () => {},
    sleep: async () => {},
    runConnect: async (_target, deps) => {
      deps.onOutcome?.({ kind: "connected", target: "github", repos: ["acme/api"] });
      return 0;
    },
    ...extra,
  });
}

async function connectJson(relay: MockRelay, args: string[]) {
  let stdout = "";
  const code = await connect(relay, [...args, "--json"], {
    writeStdout: (text) => {
      stdout += text;
    },
    writeStderr: () => {},
  });
  return { code, doc: JSON.parse(stdout) as Record<string, unknown> };
}

const stored = () => loadGitHubOAuthCredential({ workspaceDir });

describe("worker connect github", () => {
  test("signs in through a relay that issues user tokens and reports the login", async () => {
    const relay = mockRelay("supported");
    const opened: string[] = [];
    const code = await connect(relay, [], {
      openUrl: async (url) => {
        opened.push(url);
      },
    });

    expect(code).toBe(0);
    expect(opened).toEqual([AUTHORIZE_URL]);
    expect(relay.actions).toEqual([
      "github-oauth-start",
      "github-oauth-poll",
      "github-oauth-token",
    ]);
    expect(logs.join("\n")).toContain(AUTHORIZE_URL);
    expect(logs.join("\n")).toContain("will appear as octocat");
    expect(stored()).toMatchObject({
      accessToken: "ghu_test",
      refreshToken: "ghr_test",
      login: "octocat",
      clientId: "Iv1.test",
    });
    expect(statSync(githubOAuthCredentialPath({ workspaceDir })).mode & 0o777).toBe(0o600);
  });

  describe("client id of the authorization", () => {
    const start = (authorizeUrl: string, extra: Record<string, unknown> = {}) => ({
      authorizeUrl,
      expiresAt: Date.now() + 600_000,
      ...extra,
    });

    test("comes from the authorize URL when the relay sends none", async () => {
      const relay = mockRelay("supported");
      relay.start = start("https://github.com/login/oauth/authorize?state=s&client_id=Iv23.real");

      expect(await connect(relay)).toBe(0);
      expect(stored()?.clientId).toBe("Iv23.real");
    });

    test("prefers the relay's clientId when present", async () => {
      const relay = mockRelay("supported");
      relay.start = start(AUTHORIZE_URL, { clientId: "Iv1.explicit" });

      expect(await connect(relay)).toBe(0);
      expect(stored()?.clientId).toBe("Iv1.explicit");
    });

    test.each([
      ["neither has one", "https://github.com/login/oauth/authorize?state=s"],
      ["the URL's is empty", "https://github.com/login/oauth/authorize?client_id="],
      ["the URL is not on github.com", "https://evil.test/authorize?client_id=Iv1.evil"],
    ])("fails when %s", async (_case, authorizeUrl) => {
      const relay = mockRelay("supported");
      relay.start = start(authorizeUrl);

      expect(await connect(relay)).toBe(1);
      expect(logs.join("\n")).toContain("relay returned an invalid GitHub authorization");
      expect(stored()).toBeNull();
    });
  });

  test("does not ask again while the stored sign-in works, unless --reauthorize", async () => {
    const relay = mockRelay("supported");
    expect(await connect(relay)).toBe(0);
    relay.actions.length = 0;

    expect(await connect(relay)).toBe(0);
    expect(relay.actions).toEqual([]);

    expect(await connect(relay, ["--reauthorize"])).toBe(0);
    expect(relay.actions).toContain("github-oauth-start");
  });

  test("signs in again when the stored sign-in needs re-authorization", async () => {
    await saveGitHubOAuthCredential(
      { version: 1, accessToken: "ghu_old", clientId: "Iv1.test", needsReauth: true },
      { workspaceDir },
    );
    const relay = mockRelay("supported");

    expect(await connect(relay)).toBe(0);
    expect(stored()?.accessToken).toBe("ghu_test");
    expect(stored()?.needsReauth).toBeUndefined();
  });

  test("stores a team-scoped sign-in with --team", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `${readFileSync(join(workspaceDir, "workspace.toml"), "utf8")}
[[teams]]
name = "platform"
tracker = "github"
task_query = "is:open"
repo = "api"
`,
    );
    const relay = mockRelay("supported");

    expect(await connect(relay, ["--team", "platform"])).toBe(0);
    expect(loadGitHubOAuthCredential({ workspaceDir, team: "platform" })?.login).toBe("octocat");
    expect(stored()).toBeNull();
  });

  test("a denied sign-in fails and stores nothing", async () => {
    const relay = mockRelay("supported");
    relay.poll = "denied";

    expect(await connect(relay)).toBe(1);
    expect(logs.join("\n")).toContain("GitHub sign-in was denied");
    expect(stored()).toBeNull();
  });

  test("an old relay keeps the PAT flow and says why", async () => {
    const relay = mockRelay("old");

    expect(await connect(relay)).toBe(0);
    expect(relay.actions).toEqual([]);
    expect(logs.join("\n")).toContain("GitHub sign-in isn't available on this relay yet");
    expect(logs.join("\n")).toContain("set GITHUB_TOKEN");
  });

  test("an old relay is a warning in --json", async () => {
    const { code, doc } = await connectJson(mockRelay("old"), []);

    expect(code).toBe(0);
    expect(doc.result).toBe("connected");
    expect((doc.warnings as string[])[0]).toContain("isn't available on this relay yet");
  });

  test.each([
    ["an old relay without sign-in", "old"] as const,
    ["a relay whose capabilities cannot be checked", "unknown"] as const,
  ])("--reauthorize keeps the stored sign-in with %s", async (_name, mode) => {
    await saveGitHubOAuthCredential(
      {
        version: 1,
        accessToken: "ghu_stored",
        clientId: "Iv1.test",
        login: "octocat",
        userId: 583231,
      },
      { workspaceDir },
    );
    const relay = mockRelay(mode === "old" ? "old" : "supported");
    if (mode === "unknown") relay.capabilityFailures = "always";

    const { code, doc } = await connectJson(relay, ["--reauthorize"]);

    expect(code).toBe(0);
    expect(relay.actions).toEqual([]);
    expect(doc).toMatchObject({
      result: "connected",
      credential: { kind: "oauth" },
      login: "octocat",
    });
    expect((doc.warnings as string[])[0]).toMatch(
      mode === "old"
        ? /isn't available on this relay yet/
        : /Could not check whether this relay offers GitHub sign-in/,
    );
  });

  describe("when the relay cannot be asked about GitHub sign-in", () => {
    test("retries briefly and signs in when the check succeeds on retry", async () => {
      const relay = mockRelay("supported");
      relay.capabilityFailures = 1;

      const { code, doc } = await connectJson(relay, ["--no-wait"]);

      expect(code).toBe(2);
      expect(relay.capabilityRequests).toBe(2);
      expect(relay.actions).toContain("github-oauth-start");
      expect(doc).toMatchObject({
        result: "action_required",
        authorization: { state: "pending", authorizeUrl: AUTHORIZE_URL },
      });
      expect((doc.warnings as string[] | undefined)?.[0]).toBeUndefined();
    });

    test("is action_required with a start next step when no credential exists", async () => {
      const relay = mockRelay("supported");
      relay.capabilityFailures = "always";

      const { code, doc } = await connectJson(relay, ["--takeover"]);

      expect(code).toBe(2);
      expect(relay.actions).toEqual([]);
      expect(doc).toMatchObject({
        result: "action_required",
        code: "github_oauth_unknown",
      });
      expect((doc.warnings as string[])[0]).toContain(
        "Could not check whether this relay offers GitHub sign-in",
      );
      const [step] = doc.nextSteps as Array<{ id: string; command: string }>;
      expect(step?.id).toBe("github_authorize");
      expect(step?.command).toContain("devintern worker connect github");
      expect(step?.command).toContain("--no-wait --json");
    });

    test("is action_required with a --status next step when a sign-in is pending", async () => {
      const relay = mockRelay("supported");
      expect((await connectJson(relay, ["--no-wait"])).code).toBe(2);
      resetGitHubOAuthAvailability();
      relay.capabilityFailures = "always";
      relay.actions.length = 0;

      const { code, doc } = await connectJson(relay, ["--takeover"]);

      expect(code).toBe(2);
      expect(relay.actions).toEqual([]);
      expect(doc.result).toBe("action_required");
      const [step] = doc.nextSteps as Array<{ id: string; command: string }>;
      expect(step?.id).toBe("github_authorize");
      expect(step?.command).toContain("--status --json");
    });

    test("keeps the connected result when GITHUB_TOKEN is configured", async () => {
      process.env.GITHUB_TOKEN = "ghp_explicit";
      const relay = mockRelay("supported");
      relay.capabilityFailures = "always";

      const { code, doc } = await connectJson(relay, ["--no-wait"]);

      expect(code).toBe(0);
      expect(doc).toMatchObject({ result: "connected", credential: { kind: "pat" } });
      expect(relay.capabilityRequests).toBe(0);
    });

    test("treats a custom GitHub App as no credential and asks for sign-in", async () => {
      process.env.GITHUB_APP_ID = "12345";
      process.env.GITHUB_APP_PRIVATE_KEY_PATH = "/tmp/devintern-test-app.pem";
      const relay = mockRelay("supported");
      relay.capabilityFailures = "always";

      const { code, doc } = await connectJson(relay, ["--no-wait"]);

      expect(code).toBe(2);
      expect(doc).toMatchObject({
        result: "action_required",
        code: "github_oauth_unknown",
      });
      expect((doc.warnings as string[])[0]).toContain(
        "Could not check whether this relay offers GitHub sign-in",
      );
      const [step] = doc.nextSteps as Array<{ id: string }>;
      expect(step?.id).toBe("github_authorize");
    });

    test("starts the sign-in on a relay that offers it even with a custom GitHub App", async () => {
      process.env.GITHUB_APP_ID = "12345";
      process.env.GITHUB_APP_PRIVATE_KEY_PATH = "/tmp/devintern-test-app.pem";
      const relay = mockRelay("supported");

      const { code, doc } = await connectJson(relay, ["--no-wait"]);

      expect(code).toBe(2);
      expect(relay.actions).toContain("github-oauth-start");
      expect(doc).toMatchObject({
        result: "action_required",
        authorization: { state: "pending", authorizeUrl: AUTHORIZE_URL },
      });
    });

    test("keeps the connected result when a usable sign-in is stored", async () => {
      const relay = mockRelay("supported");
      expect((await connectJson(relay, [])).code).toBe(0);
      resetGitHubOAuthAvailability();
      relay.capabilityFailures = "always";
      relay.actions.length = 0;

      const { code, doc } = await connectJson(relay, []);

      expect(code).toBe(0);
      expect(doc).toMatchObject({
        result: "connected",
        credential: { kind: "oauth" },
        login: "octocat",
      });
      expect(relay.actions).toEqual([]);
    });
  });

  test("an explicit GITHUB_TOKEN wins and the output says how to switch", async () => {
    process.env.GITHUB_TOKEN = "ghp_explicit";
    const relay = mockRelay("supported");

    expect(await connect(relay)).toBe(0);
    expect(relay.actions).toEqual([]);
    expect(logs.join("\n")).toContain("using the personal access token in GITHUB_TOKEN");
    expect(logs.join("\n")).toContain("remove GITHUB_TOKEN");
    expect(stored()).toBeNull();
  });

  test("a token in the workspace .env counts as explicit", async () => {
    writeFileSync(join(workspaceDir, ".env"), "GITHUB_TOKEN=ghp_workspace\n");
    const { doc } = await connectJson(mockRelay("supported"), []);

    expect(doc.credential).toEqual({ kind: "pat" });
  });

  describe("a token only in a non-GitHub team's env_file", () => {
    const withLinearTeams = (teams: Array<{ name: string; token?: string }>) => {
      const entries = teams.map(({ name, token }) => {
        writeFileSync(join(workspaceDir, `${name}.env`), token ? `GITHUB_TOKEN=${token}\n` : "");
        return `
[[teams]]
name = "${name}"
tracker = "linear"
task_query = "q"
repo = "api"
env_file = "${name}.env"
`;
      });
      const path = join(workspaceDir, "workspace.toml");
      writeFileSync(path, `${readFileSync(path, "utf8")}${entries.join("")}`);
    };

    test.each([[[]], [["--team", "web"]]])("needs no sign-in (%j)", async (args: string[]) => {
      withLinearTeams([{ name: "web", token: "ghp_team" }]);
      const relay = mockRelay("supported");

      expect(await connect(relay, args)).toBe(0);
      expect(relay.actions).toEqual([]);
      expect(logs.join("\n")).toContain("using the personal access token in GITHUB_TOKEN");
    });

    test("still signs in when another team on the repository has no token", async () => {
      withLinearTeams([{ name: "web", token: "ghp_team" }, { name: "infra" }]);
      const relay = mockRelay("supported");

      expect(await connect(relay)).toBe(0);
      expect(relay.actions).toContain("github-oauth-start");
    });
  });

  test("--pat skips the sign-in", async () => {
    const relay = mockRelay("supported");

    expect(await connect(relay, ["--pat"])).toBe(0);
    expect(relay.actions).toEqual([]);
    expect(logs.join("\n")).toContain("GitHub sign-in skipped (--pat)");
  });

  test("--pat without GITHUB_TOKEN warns in --json", async () => {
    const relay = mockRelay("supported");

    const { code, doc } = await connectJson(relay, ["--pat"]);

    expect(code).toBe(0);
    expect(relay.actions).toEqual([]);
    expect(doc.result).toBe("connected");
    expect(doc.credential).toBeUndefined();
    expect((doc.warnings as string[])[0]).toContain("GitHub sign-in skipped (--pat)");
  });

  test("--pat and --reauthorize are GitHub-only and exclusive", async () => {
    const relay = mockRelay("supported");
    expect(await connect(relay, ["--pat", "--reauthorize"])).toBe(1);
    expect(logs.join("\n")).toContain("--pat and --reauthorize cannot be combined");
    expect(await runWorkerConnectCommand(["gitlab", "--pat"], { workspaceDir })).toBe(1);
    expect(logs.join("\n")).toContain("--pat is only valid for the GitHub connect target");
  });

  test("a pending App pairing is finished before any sign-in starts", async () => {
    const relay = mockRelay("supported");
    const code = await connect(relay, ["--no-wait"], {
      runConnect: async (_target, deps) => {
        deps.onOutcome?.({
          kind: "pending",
          target: "github",
          pairing: {
            id: "p1",
            repos: ["acme/api"],
            installUrl: "https://github.com/apps/devintern-ai/installations/new",
            expiresAt: Date.now() + 60_000,
          } as never,
        });
        return 0;
      },
    });

    expect(code).toBe(0);
    expect(relay.actions).toEqual([]);
  });
});

describe("worker connect github --no-wait --json", () => {
  test("returns action_required with a github_authorize step, then finishes with --status", async () => {
    const relay = mockRelay("supported");
    const started = await connectJson(relay, ["--no-wait"]);

    expect(started.code).toBe(2);
    expect(started.doc).toMatchObject({
      schema: "devintern.worker-connect",
      target: "github",
      result: "action_required",
      repos: ["acme/api"],
      authorization: { state: "pending", authorizeUrl: AUTHORIZE_URL },
    });
    const [step] = started.doc.nextSteps as Array<{ id: string; command: string; url: string }>;
    expect(step?.id).toBe("github_authorize");
    expect(step?.url).toBe(AUTHORIZE_URL);
    expect(step?.command).toStartWith("devintern worker connect github --status --json");
    expect(stored()).toBeNull();

    relay.poll = "pending";
    const waiting = await connectJson(relay, ["--status"]);
    expect(waiting.code).toBe(0);
    expect(waiting.doc.result).toBe("pending");

    relay.poll = "authorized";
    const finished = await connectJson(relay, ["--status"]);
    expect(finished.code).toBe(0);
    expect(finished.doc).toMatchObject({
      result: "connected",
      credential: { kind: "oauth" },
      login: "octocat",
    });
    expect(stored()?.login).toBe("octocat");
  });

  test("an expired sign-in fails with a code", async () => {
    const relay = mockRelay("supported");
    await connectJson(relay, ["--no-wait"]);
    relay.poll = "expired";

    const result = await connectJson(relay, ["--status"]);
    expect(result.code).toBe(1);
    expect(result.doc).toMatchObject({ result: "failure", code: "authorization_expired" });
  });
});

describe("worker connect github when another worker owns the repository", () => {
  const conflict = {
    kind: "repo",
    key: "acme/api",
    ownerWorkerId: "wrk_first",
    ownerLabel: "build-01:ws-3f9a1c2e",
    lastSeenAt: Date.now(),
  } as const;
  const owned: WorkerConnectCommandDeps["runConnect"] = async (_target, deps) => {
    deps.onOutcome?.(
      failureOutcome("github", new RelayOwnershipConflictError("served elsewhere", [conflict])),
    );
    return 1;
  };

  async function run(
    relay: MockRelay,
    args: string[],
    runConnect: WorkerConnectCommandDeps["runConnect"] = owned,
  ) {
    let stdout = "";
    const code = await connect(relay, [...args, "--json"], {
      runConnect,
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
    });
    const doc = JSON.parse(stdout) as Record<string, unknown>;
    const steps = ((doc.nextSteps ?? []) as Array<{ id: string }>).map((step) => step.id);
    return { code, doc, steps };
  }

  const conflictFields = {
    code: "registration_owned_by_other_worker",
    conflicts: [{ kind: "repo", key: "acme/api", ownerWorkerId: "wrk_first" }],
  };

  test("--no-wait --json returns the sign-in url first, with the conflict", async () => {
    const relay = mockRelay("supported");
    const { code, doc, steps } = await run(relay, ["--no-wait"]);

    expect(code).toBe(2);
    expect(doc).toMatchObject({
      ...conflictFields,
      result: "action_required",
      authorization: { state: "pending", authorizeUrl: AUTHORIZE_URL },
    });
    expect(steps).toEqual(["github_authorize", "takeover"]);
  });

  test("--status keeps the conflict while waiting and after the sign-in finished", async () => {
    const relay = mockRelay("supported");
    await run(relay, ["--no-wait"]);

    relay.poll = "pending";
    const waiting = await run(relay, ["--status"]);
    expect(waiting.code).toBe(0);
    expect(waiting.doc).toMatchObject({ ...conflictFields, result: "pending" });
    expect(waiting.steps).toEqual(["github_authorize", "takeover"]);

    relay.poll = "authorized";
    const finished = await run(relay, ["--status"]);
    expect(finished.code).toBe(0);
    expect(finished.doc).toMatchObject({
      ...conflictFields,
      result: "connected",
      credential: { kind: "oauth" },
      login: "octocat",
    });
    expect((finished.doc.warnings as string[])[0]).toContain("served elsewhere");
    expect(finished.doc.authorization).toBeUndefined();
    expect(finished.steps).toEqual(["takeover"]);
    expect(stored()?.login).toBe("octocat");
  });

  test("a sign-in that expired is a warning next to the conflict", async () => {
    const relay = mockRelay("supported");
    await run(relay, ["--no-wait"]);
    relay.poll = "expired";

    const { code, doc, steps } = await run(relay, ["--status"]);
    expect(code).toBe(1);
    expect(doc).toMatchObject({ ...conflictFields, result: "failure" });
    expect((doc.warnings as string[])[0]).toContain("The GitHub sign-in expired");
    expect(steps).toEqual(["takeover"]);
  });

  test("a later pairing without the conflict drops it from the pending sign-in", async () => {
    const relay = mockRelay("supported");
    await run(relay, ["--no-wait"]);
    process.env.GITHUB_TOKEN = "ghp_explicit";
    await run(relay, [], async (_target, deps) => {
      deps.onOutcome?.({ kind: "connected", target: "github", repos: ["acme/api"] });
      return 0;
    });
    delete process.env.GITHUB_TOKEN;

    relay.poll = "authorized";
    const finished = await run(relay, ["--status"]);
    expect(finished.code).toBe(0);
    expect(finished.doc).toMatchObject({ result: "connected", login: "octocat" });
    expect(finished.doc.code).toBeUndefined();
  });

  test("without --no-wait it waits for the approval and exits 0 once signed in", async () => {
    const relay = mockRelay("supported");
    expect(await connect(relay, [], { runConnect: owned })).toBe(0);
    expect(stored()?.login).toBe("octocat");
  });

  test("a stored sign-in is reported with the conflict and not replaced", async () => {
    const relay = mockRelay("supported");
    expect(await connect(relay)).toBe(0);
    relay.actions.length = 0;

    const { code, doc, steps } = await run(relay, ["--no-wait"]);
    expect(code).toBe(0);
    expect(relay.actions).toEqual([]);
    expect(doc).toMatchObject({
      ...conflictFields,
      result: "connected",
      credential: { kind: "oauth" },
      login: "octocat",
    });
    expect((doc.warnings as string[])[0]).toContain("served elsewhere");
    expect(steps).toEqual(["takeover"]);
  });

  test.each([
    ["an old relay without sign-in", "old"] as const,
    ["a relay whose capabilities cannot be checked", "unknown"] as const,
  ])("--reauthorize keeps the stored sign-in on the conflict with %s", async (_name, mode) => {
    await saveGitHubOAuthCredential(
      {
        version: 1,
        accessToken: "ghu_stored",
        clientId: "Iv1.test",
        login: "octocat",
        userId: 583231,
      },
      { workspaceDir },
    );
    const relay = mockRelay(mode === "old" ? "old" : "supported");
    if (mode === "unknown") relay.capabilityFailures = "always";

    const { code, doc, steps } = await run(relay, ["--reauthorize"]);

    expect(code).toBe(0);
    expect(relay.actions).toEqual([]);
    expect(doc).toMatchObject({
      ...conflictFields,
      result: "connected",
      credential: { kind: "oauth" },
      login: "octocat",
    });
    expect((doc.warnings as string[])[0]).toContain("served elsewhere");
    expect((doc.warnings as string[])[1]).toMatch(
      mode === "old"
        ? /isn't available on this relay yet/
        : /Could not check whether this relay offers GitHub sign-in/,
    );
    expect(steps).toEqual(["takeover"]);
  });

  test("GITHUB_TOKEN is reported with the conflict and no sign-in starts", async () => {
    process.env.GITHUB_TOKEN = "ghp_explicit";
    const relay = mockRelay("supported");

    const { code, doc, steps } = await run(relay, ["--no-wait"]);
    expect(code).toBe(0);
    expect(relay.actions).toEqual([]);
    expect(doc).toMatchObject({
      ...conflictFields,
      result: "connected",
      credential: { kind: "pat" },
    });
    expect((doc.warnings as string[])[0]).toContain("served elsewhere");
    expect(steps).toEqual(["takeover"]);
  });

  test("--pat without GITHUB_TOKEN fails on the conflict", async () => {
    const relay = mockRelay("supported");
    const { code, doc, steps } = await run(relay, ["--pat"]);

    expect(code).toBe(1);
    expect(doc).toMatchObject({ ...conflictFields, result: "failure" });
    expect(doc.credential).toBeUndefined();
    expect(steps).toEqual(["takeover"]);
    expect(await connect(relay, ["--pat"], { runConnect: owned })).toBe(1);
  });

  const useCustomGitHubApp = () => {
    process.env.GITHUB_APP_ID = "12345";
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = "/tmp/devintern-test-app.pem";
  };

  test("--pat with a custom GitHub App fails on the conflict", async () => {
    useCustomGitHubApp();
    const relay = mockRelay("supported");
    const { code, doc, steps } = await run(relay, ["--pat"]);

    expect(code).toBe(1);
    expect(doc).toMatchObject({ ...conflictFields, result: "failure" });
    expect(doc.credential).toBeUndefined();
    expect((doc.warnings as string[])[0]).toContain("skipped (--pat)");
    expect(steps).toEqual(["takeover"]);
    expect(await connect(relay, ["--pat"], { runConnect: owned })).toBe(1);
  });

  test("--pat with a custom GitHub App reports connected with a warning", async () => {
    useCustomGitHubApp();
    const relay = mockRelay("supported");

    const { code, doc } = await connectJson(relay, ["--pat"]);

    expect(code).toBe(0);
    expect(doc.result).toBe("connected");
    expect((doc.warnings as string[])[0]).toContain("GitHub sign-in skipped (--pat)");
  });

  test("a custom GitHub App with no relay sign-in fails on the conflict", async () => {
    useCustomGitHubApp();
    const relay = mockRelay("old");
    const { code, doc, steps } = await run(relay, ["--no-wait"]);

    expect(code).toBe(1);
    expect(relay.actions).toEqual([]);
    expect(doc).toMatchObject({ ...conflictFields, result: "failure" });
    expect((doc.warnings as string[])[0]).toContain("isn't available on this relay yet");
    expect(steps).toEqual(["takeover"]);
    expect(await connect(relay, ["--no-wait"], { runConnect: owned })).toBe(1);
  });

  test("a custom GitHub App with an unknown capability check reports github_oauth_unknown with the conflict", async () => {
    useCustomGitHubApp();
    const relay = mockRelay("supported");
    relay.capabilityFailures = "always";
    const { code, doc, steps } = await run(relay, ["--no-wait"]);

    expect(code).toBe(2);
    expect(relay.actions).toEqual([]);
    expect(doc).toMatchObject({
      ...conflictFields,
      result: "action_required",
      code: "github_oauth_unknown",
    });
    expect(doc.error).toBeUndefined();
    expect((doc.warnings as string[])[0]).toContain(
      "Could not check whether this relay offers GitHub sign-in",
    );
    expect(steps).toEqual(["github_authorize", "takeover"]);
    expect(await connect(relay, ["--no-wait"], { runConnect: owned })).toBe(2);
  });

  test("an unknown capability check without a credential reports github_oauth_unknown with the conflict", async () => {
    const relay = mockRelay("supported");
    relay.capabilityFailures = "always";
    const { code, doc, steps } = await run(relay, ["--no-wait"]);

    expect(code).toBe(2);
    expect(doc).toMatchObject({
      ...conflictFields,
      result: "action_required",
      code: "github_oauth_unknown",
    });
    expect(doc.error).toBeUndefined();
    expect((doc.warnings as string[])[0]).toContain(
      "Could not check whether this relay offers GitHub sign-in",
    );
    expect(steps).toEqual(["github_authorize", "takeover"]);
  });

  test("a relay without sign-in is a warning next to the conflict", async () => {
    const { code, doc } = await run(mockRelay("old"), ["--no-wait"]);
    expect(code).toBe(1);
    expect(doc).toMatchObject({ ...conflictFields, result: "failure" });
    expect((doc.warnings as string[])[0]).toContain("isn't available on this relay yet");
  });

  test("any other pairing failure still stops before the sign-in", async () => {
    const relay = mockRelay("supported");
    const { code, doc } = await run(relay, ["--no-wait"], async (_target, deps) => {
      deps.onOutcome?.({ kind: "failed", target: "github", error: "relay down" });
      return 1;
    });
    expect(code).toBe(1);
    expect(relay.actions).toEqual([]);
    expect(doc).toMatchObject({ result: "failure", error: "relay down" });
    expect(doc.authorization).toBeUndefined();
  });

  test("bare `worker connect --no-wait --json` lists the sign-in first", async () => {
    const relay = mockRelay("supported");
    let stdout = "";
    const code = await runWorkerConnectCommand(["--no-wait", "--json"], {
      workspaceDir,
      relayUrl: RELAY_URL,
      fetchImpl: relay.fetchImpl,
      getAccessToken: async () => "session-token",
      runConnect: owned,
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
    });
    expect(code).toBe(2);
    const doc = JSON.parse(stdout) as { result: string; nextSteps: Array<{ id: string }> };
    expect(doc.result).toBe("action_required");
    expect(doc.nextSteps.map((step) => step.id)).toEqual(["github_authorize", "takeover"]);
  });
});

describe("worker init with Sign in with GitHub", () => {
  let server: ReturnType<typeof Bun.serve>;
  let relay: MockRelay;

  function startServer(mode: RelayMode): void {
    relay = mockRelay(mode);
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = request.method === "POST" ? await request.text() : undefined;
        return relay.fetchImpl(request.url, { body });
      },
    });
    process.env.WORKER_RELAY_URL = `http://127.0.0.1:${server.port}`;
  }

  afterEach(() => {
    server?.stop(true);
  });

  function wizardRun(answers: string[], questions: string[], logged: string[]): PromptRun {
    const prompt = async (question: string) => {
      questions.push(question);
      return answers.shift() ?? "";
    };
    return {
      input: "prompt",
      deps: {
        githubSignIn: {
          openUrl: async () => {},
          sleep: async () => {},
          getAccessToken: async () => "session-token",
        },
        getUser: async () => ({ id: "user-1", email: "dev@example.test" }),
        githubCliToken: () => null,
      },
      cwd: workspaceDir,
      projectRoot: workspaceDir,
      log: (message) => logged.push(message),
      prompt,
      promptSecret: prompt,
      guard: <T>(work: Promise<T>) => work,
      trackerType: "markdown",
      trackerName: "Markdown",
      workspaceDir,
      outcome: emptyOutcome(),
    };
  }

  test("offers the sign-in first and saves no token when it is chosen", async () => {
    startServer("supported");
    const questions: string[] = [];
    const logged: string[] = [];

    expect(await githubTokenStep(wizardRun(["1"], questions, logged))).toBe(true);

    expect(logged.join("\n")).toContain("1. Sign in with GitHub (recommended");
    expect(questions).toEqual(["Enter 1 or 2 [1]: "]);
    expect(stored()?.login).toBe("octocat");
    expect(() => readFileSync(join(workspaceDir, ".env"), "utf8")).toThrow();
  });

  test("choosing the sign-in goes straight to it when already signed in to DevIntern", async () => {
    startServer("supported");
    const questions: string[] = [];
    await githubTokenStep(wizardRun(["1"], questions, []));
    expect(questions).toEqual(["Enter 1 or 2 [1]: "]);
  });

  test("skipping the DevIntern sign-in leaves GitHub for later without asking again", async () => {
    startServer("supported");
    const questions: string[] = [];
    const logged: string[] = [];
    const run = wizardRun([""], questions, logged);
    run.deps.getUser = async () => null;
    let attempts = 0;
    run.deps.signIn = async () => {
      attempts++;
      return null;
    };

    expect(await githubTokenStep(run)).toBe(true);

    expect(questions).toEqual(["Enter 1 or 2 [1]: "]);
    expect(attempts).toBe(1);
    expect(run.signInDeclined).toBe(true);
    expect(logged.join("\n")).toContain("GitHub is not connected yet");
    expect(logged.filter((line) => line.includes("How should DevIntern connect"))).toHaveLength(1);
    expect(relay.actions).toEqual([]);
  });

  test("skipping the sign-in for the GitHub tracker leaves it for later, once", async () => {
    startServer("supported");
    const questions: string[] = [];
    const logged: string[] = [];
    const run = wizardRun([], questions, logged);
    run.trackerType = "github";
    let attempts = 0;
    run.deps.getUser = async () => null;
    run.deps.signIn = async () => {
      attempts++;
      return null;
    };

    expect(await githubTokenStep(run)).toBe(true);
    expect(run.connectTrackerLater).toBe(true);
    expect(logged.join("\n")).toContain("GitHub is not connected yet; connect it after setup.");

    // Left by the tracker step, the token step does not ask a second time.
    expect(await githubTokenStep(run)).toBe(true);
    expect(questions).toEqual(["Enter 1 or 2 [1]: "]);
    expect(attempts).toBe(1);
  });

  test("a sign-in skipped earlier is not started again, and a token can still be chosen", async () => {
    startServer("supported");
    const questions: string[] = [];
    const logged: string[] = [];
    const run = wizardRun([""], questions, logged);
    run.signInSkipped = true;
    run.deps.getUser = async () => null;
    run.deps.signIn = () => Promise.reject(new Error("must not sign in"));

    expect(await githubTokenStep(run)).toBe(true);
    expect(questions).toEqual(["Enter 1 or 2 [1]: "]);
    const output = logged.join("\n");
    expect(output).toContain("1. Connect it after setup (it needs the sign-in you skipped)");
    expect(output).toContain("2. Use a token");
    expect(output).not.toContain("1. Sign in with GitHub");
    expect(run.connectTrackerLater).toBeUndefined();
  });

  describe("a DevIntern sign-in that fails", () => {
    const choices = (logged: string[]) =>
      logged.filter((line) => line.includes("How should DevIntern connect"));

    /** A signed-out wizard whose first `failures` sign-ins throw; later ones succeed. */
    function failingRun(
      answers: string[],
      questions: string[],
      logged: string[],
      failures: number,
    ) {
      const run = wizardRun(answers, questions, logged);
      const user = { id: "user-1", email: "dev@example.test" };
      const signIns = { count: 0 };
      run.deps.getUser = async () => null;
      run.deps.signIn = async () => {
        signIns.count++;
        if (signIns.count <= failures) throw new Error("callback timed out");
        return user;
      };
      return { run, signIns };
    }

    test("asks again, and a retry that succeeds connects GitHub", async () => {
      startServer("supported");
      const questions: string[] = [];
      const logged: string[] = [];
      const { run, signIns } = failingRun(["1", "1"], questions, logged, 1);

      expect(await githubTokenStep(run)).toBe(true);

      expect(signIns.count).toBe(2);
      expect(questions).toEqual(["Enter 1 or 2 [1]: ", "Enter 1 or 2 [1]: "]);
      expect(logged.join("\n")).toContain("Sign-in failed: callback timed out");
      expect(stored()?.login).toBe("octocat");
      expect(run.user?.id).toBe("user-1");
    });

    test("offers the token, and later steps do not ask to sign in again", async () => {
      startServer("supported");
      const questions: string[] = [];
      const logged: string[] = [];
      const { run, signIns } = failingRun(["1", "2", "ghp_pasted"], questions, logged, Infinity);
      run.deps.checkAutomationLicense = async () => "No automation license found.";

      expect(await githubTokenStep(run)).toBe(true);
      expect(readFileSync(join(workspaceDir, ".env"), "utf8")).toContain("ghp_pasted");
      expect(choices(logged)).toHaveLength(2);

      const asked = questions.length;
      expect(await licenseStep(run)).toBe(true);
      expect(await relayStep(run)).toBe(true);
      expect(questions).toHaveLength(asked);
      expect(signIns.count).toBe(1);
    });

    test("stops after three failures", async () => {
      startServer("supported");
      const logged: string[] = [];
      const { run, signIns } = failingRun([], [], logged, Infinity);

      const error = await githubTokenStep(run).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(PromptAttemptsExceededError);
      expect(signIns.count).toBe(3);
      expect(choices(logged)).toHaveLength(3);
    });

    test("a skip after a failure still leaves GitHub for later", async () => {
      startServer("supported");
      const logged: string[] = [];
      const { run, signIns } = failingRun([], [], logged, 1);
      const signIn = run.deps.signIn!;
      run.deps.signIn = async (...args) => {
        await signIn(...args);
        throw new LoginSkippedError();
      };

      expect(await githubTokenStep(run)).toBe(true);

      expect(signIns.count).toBe(2);
      expect(choices(logged)).toHaveLength(2);
      expect(logged.join("\n")).toContain("connect it later to open pull requests");
    });

    test("Ctrl+C during the sign-in stops setup", async () => {
      startServer("supported");
      const questions: string[] = [];
      const run = wizardRun(["1"], questions, []);
      run.deps.getUser = async () => null;
      run.deps.signIn = () => Promise.reject(promptInterruptedError());

      const error = await githubTokenStep(run).catch((caught: unknown) => caught);

      expect(isPromptAbort(error)).toBe(true);
      expect(questions).toHaveLength(1);
    });
  });

  test("choosing a token asks for one as before", async () => {
    startServer("supported");
    const questions: string[] = [];

    await githubTokenStep(wizardRun(["2", "ghp_pasted"], questions, []));

    expect(questions.length).toBeGreaterThan(1);
    expect(readFileSync(join(workspaceDir, ".env"), "utf8")).toContain("ghp_pasted");
    expect(relay.actions).toEqual([]);
  });

  const revoke = () =>
    saveGitHubOAuthCredential(
      { version: 1, accessToken: "ghu_old", clientId: "Iv1.test", needsReauth: true },
      { workspaceDir },
    );

  test("a revoked sign-in is offered again instead of being reused", async () => {
    startServer("supported");
    await revoke();
    const questions: string[] = [];
    const logged: string[] = [];

    expect(await githubTokenStep(wizardRun(["1"], questions, logged))).toBe(true);

    expect(logged.join("\n")).toContain("saved GitHub sign-in expired or was revoked");
    expect(logged.join("\n")).not.toContain("Using the saved GitHub sign-in");
    expect(questions).toEqual(["Enter 1 or 2 [1]: "]);
    expect(stored()?.accessToken).toBe("ghu_test");
    expect(stored()?.needsReauth).toBeUndefined();
  });

  test("a revoked sign-in never falls back to the GitHub CLI token", async () => {
    startServer("supported");
    await revoke();
    const run = wizardRun(["2", "ghp_pasted"], [], []);
    let ghReads = 0;
    run.deps.githubCliToken = () => {
      ghReads++;
      return null;
    };

    await githubTokenStep(run);

    expect(ghReads).toBe(0);
    expect(readFileSync(join(workspaceDir, ".env"), "utf8")).toContain("ghp_pasted");
  });

  describe("going back to the tracker step", () => {
    function githubRun(answers: string[], questions: string[]): PromptRun {
      writeFileSync(join(workspaceDir, ".env"), "TASK_TRACKER=github\nGITHUB_REPO=acme/api\n");
      const run = wizardRun(answers, questions, []);
      run.trackerType = "github";
      run.trackerName = "GitHub Issues";
      run.deps.trackerProbe = async () => {};
      return run;
    }

    test("a stored sign-in asks only for the repository", async () => {
      startServer("supported");
      await saveGitHubOAuthCredential(
        { version: 1, accessToken: "ghu_x", clientId: "Iv1.test", login: "octocat", userId: 1 },
        { workspaceDir },
      );
      const questions: string[] = [];
      let ghReads = 0;
      const run = githubRun(["acme/issues"], questions);
      run.deps.githubCliToken = () => {
        ghReads++;
        return null;
      };
      const before = process.env.GITHUB_REPO;
      try {
        expect(await reconfigureTracker(run)).toBe(true);
      } finally {
        if (before === undefined) delete process.env.GITHUB_REPO;
        else process.env.GITHUB_REPO = before;
      }

      expect(questions).toEqual(["Repository [acme/api]: "]);
      expect(ghReads).toBe(0);
      const env = readFileSync(join(workspaceDir, ".env"), "utf8");
      expect(env).toContain("GITHUB_REPO=acme/issues");
      expect(env).not.toContain("GITHUB_TOKEN");
    });

    test("an available sign-in is offered before any token question", async () => {
      startServer("supported");
      const questions: string[] = [];
      const before = process.env.GITHUB_REPO;
      try {
        expect(await reconfigureTracker(githubRun(["1", ""], questions))).toBe(true);
      } finally {
        if (before === undefined) delete process.env.GITHUB_REPO;
        else process.env.GITHUB_REPO = before;
      }

      expect(questions).toEqual(["Enter 1 or 2 [1]: ", "Repository [acme/api]: "]);
      expect(stored()?.login).toBe("octocat");
      expect(readFileSync(join(workspaceDir, ".env"), "utf8")).not.toContain("GITHUB_TOKEN");
    });
  });

  test("is not offered when the relay has no GitHub sign-in", async () => {
    startServer("old");
    const logged: string[] = [];

    await githubTokenStep(wizardRun([""], [], logged));

    expect(logged.join("\n")).not.toContain("Sign in with GitHub (recommended");
  });
});

describe("worker init --non-interactive with GitHub Issues and no token", () => {
  function init(
    support: "yes" | "no",
    options: {
      origin?: string;
      githubCliToken?: () => { token: string } | null;
      checkRepoAccess?: () => Promise<{ ok: true } | { ok: false; reason: string }>;
      /** Pass `--create-label`, with the real label operations. */
      createLabel?: boolean;
      /** Whether someone is signed in to DevIntern (default yes). */
      signedIn?: boolean;
    } = {},
  ) {
    const repoDir = join(workspaceDir, "checkout");
    mkdirSync(repoDir, { recursive: true });
    const origin = options.origin ?? "git@github.com:acme/api.git";
    execSync(`git init -q -b main && git remote add origin ${origin}`, { cwd: repoDir });
    const home = join(workspaceDir, "init-workspace");
    process.env.DEVINTERN_WORKSPACE_DIR = home;
    const ok = (id: string) => ({ id, label: id, status: "ok" as const });
    return runNonInteractiveWorkerInit(
      {
        tracker: "github",
        taskQuery: "is:open label:devintern",
        repoFromCwd: true,
        yes: true,
        json: true,
        createLabel: options.createLabel,
      } as Parameters<typeof runNonInteractiveWorkerInit>[0],
      {
        cwd: repoDir,
        processEnv: {},
        githubCliToken: (options.githubCliToken ?? (() => null)) as () => null,
        signedIn: async () => options.signedIn ?? true,
        githubOAuthSupport: async () => support,
        probe: async () => {},
        devinternLabelOps: options.createLabel ? defaultDevinternLabelOps : () => undefined,
        doctor: {
          githubOAuthSupport: async () => support,
          dryRunQuery: async () => 0,
          checkRepoAccess: options.checkRepoAccess ?? (async () => ({ ok: true })),
          checkEntitlement: async () => ({ valid: true, source: "entitlement", message: "" }),
          checkHarness: async () => ok("harness"),
          checkSandbox: async () => ok("sandbox"),
          checkGitIdentity: async () => ok("git-identity"),
          isPortInUse: async () => false,
          workerStatus: () => ({ status: "stopped" }),
        },
      },
    );
  }

  test("--create-label creates the label with a stored sign-in", async () => {
    await saveGitHubOAuthCredential(
      {
        version: 1,
        clientId: "Iv1.test",
        accessToken: "ghu_stored",
        refreshToken: "ghr_stored",
        expiresAt: Date.now() + 8 * 3600_000,
        login: "octocat",
        userId: 583231,
      },
      { workspaceDir: join(workspaceDir, "init-workspace") },
    );
    const posts: (string | null)[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request =
        input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      if (!request.url.startsWith("https://api.github.com/repos/acme/api/labels")) {
        return originalFetch(input, init);
      }
      if (request.method !== "POST") return Response.json({}, { status: 404 });
      posts.push(request.headers.get("authorization"));
      return Response.json({ name: "devintern" }, { status: 201 });
    }) as typeof fetch;
    try {
      const report = await init("yes", { createLabel: true });
      expect(report.labelCreated).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("ghu_stored");
  });

  test("returns the authorize step instead of failing", async () => {
    const report = await init("yes");

    expect(report.code).toBeUndefined();
    expect(report.result).toBe("action_required");
    expect(initExitCode(report.result)).toBe(2);
    expect(report.nextSteps.map((step) => step.id)).toContain("github_authorize");
  });

  test("offers the sign-in before a signed-in GitHub CLI and saves no gh token", async () => {
    const report = await init("yes", { githubCliToken: () => ({ token: "gho_fake" }) });

    expect(report.result).toBe("action_required");
    expect(report.tokenSource).toBeUndefined();
    expect(report.nextSteps.map((step) => step.id)).toContain("github_authorize");
    const envPath = join(workspaceDir, "init-workspace", ".env");
    expect(existsSync(envPath) ? readFileSync(envPath, "utf8") : "").not.toContain("gho_fake");
  });

  test("saves no GitHub CLI token when nobody is signed in to DevIntern yet", async () => {
    const report = await init("yes", {
      signedIn: false,
      githubCliToken: () => ({ token: "gho_fake" }),
    });

    expect(report.result).toBe("action_required");
    expect(report.tokenSource).toBeUndefined();
    const ids = report.nextSteps.map((step) => step.id);
    expect(ids.indexOf("sign-in")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("sign-in")).toBeLessThan(ids.indexOf("github_authorize"));
  });

  test("uses the GitHub CLI token when the relay has no sign-in", async () => {
    const report = await init("no", { githubCliToken: () => ({ token: "gho_fake" }) });

    expect(report.tokenSource).toBe("gh");
  });

  test("a private HTTPS repository waits for the sign-in instead of failing", async () => {
    const report = await init("yes", {
      origin: "https://github.com/acme/api.git",
      checkRepoAccess: async () => ({
        ok: false,
        reason:
          "git ls-remote exited 128: fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      }),
    });

    expect(report.code).toBeUndefined();
    expect(report.result).toBe("action_required");
    expect(initExitCode(report.result)).toBe(2);
    expect(report.persisted).toBe(true);
    expect(existsSync(join(workspaceDir, "init-workspace", "workspace.toml"))).toBe(true);
    expect(report.checks.find((check) => check.name === "repo")?.status).toBe("warn");
    expect(report.nextSteps.map((step) => step.id)).toContain("github_authorize");
    expect(report.nextSteps.map((step) => step.id)).not.toContain("fix-repo-access");
  });

  test("a repository failure that is not about credentials still fails", async () => {
    const report = await init("yes", {
      origin: "https://github.com/acme/api.git",
      checkRepoAccess: async () => ({ ok: false, reason: "git ls-remote timed out after 10s" }),
    });

    expect(report.result).toBe("failure");
    expect(report.code).toBe("repo_access_denied");
  });

  test("still requires GITHUB_TOKEN when the relay has no sign-in", async () => {
    const report = await init("no");

    expect(report.code).toBe("missing_input");
    expect(report.missing).toContain("GITHUB_TOKEN");
  });
});

describe("worker init --non-interactive with a non-GitHub tracker and --create-pr", () => {
  const trackers = {
    github: () => ({ taskQuery: "is:open label:devintern", env: {} }),
    linear: () => ({ taskQuery: "label:devintern", env: { LINEAR_API_KEY: "lin_fake" } }),
    markdown: () => ({ taskQuery: "status=todo", env: { MARKDOWN_TASKS_DIR: workspaceDir } }),
    jira: () => ({
      taskQuery: "labels = devintern",
      env: {
        JIRA_BASE_URL: "https://acme.atlassian.net",
        JIRA_EMAIL: "dev@example.test",
        JIRA_API_TOKEN: "jira_fake",
      },
    }),
  };

  function init(
    tracker: keyof typeof trackers,
    options: {
      origin?: string;
      githubCliToken?: () => { token: string } | null;
      probe?: (trackerId: string) => Promise<void>;
      checkRepoAccess?: () => Promise<{ ok: true } | { ok: false; reason: string }>;
      relay?: "yes" | "no" | "unknown";
      noRelay?: boolean;
      signedIn?: boolean;
      /** Extra process environment, such as an explicit token. */
      env?: Record<string, string>;
      /** Pass `--sign-in github`; the entitlement then asks for the sign-in unless a LICENSE_KEY is set. */
      signIn?: boolean;
      /** The entitlement needs the DevIntern sign-in (no license, nobody signed in). */
      entitlementNeedsSignIn?: boolean;
      /** Called whenever `--sign-in` starts a pending sign-in. */
      onStartSignIn?: () => void;
      /** Save a paired relay state for the init workspace. */
      paired?: boolean;
      /** Makes the tracker query check fail, so the run restores what it wrote. */
      queryError?: string;
    } = {},
  ) {
    // Fresh machine: no relay pairing yet.
    rmSync(join(workspaceDir, "state"), { recursive: true, force: true });
    const repoDir = join(workspaceDir, "checkout");
    mkdirSync(repoDir, { recursive: true });
    const origin = options.origin ?? "git@github.com:acme/api.git";
    execSync(`git init -q -b main && git remote add origin ${origin}`, { cwd: repoDir });
    process.env.DEVINTERN_WORKSPACE_DIR = home();
    if (options.paired) {
      saveRelayState(
        {
          relayUrl: "https://relay.test",
          customerId: "customer-1",
          connectedAt: new Date().toISOString(),
          registrations: [],
          relayToken: "drt_test",
        },
        home(),
      );
    }
    const ok = (id: string) => ({ id, label: id, status: "ok" as const });
    const { taskQuery, env } = trackers[tracker]();
    return runNonInteractiveWorkerInit(
      {
        tracker,
        taskQuery,
        repoFromCwd: true,
        yes: true,
        json: true,
        noRelay: options.noRelay,
        ...(options.signIn ? { signIn: { method: "github" } } : {}),
      } as Parameters<typeof runNonInteractiveWorkerInit>[0],
      {
        cwd: repoDir,
        processEnv: { ...env, ...options.env },
        startSignIn: async () => {
          options.onStartSignIn?.();
          return {
            method: "github",
            redirectTo: "https://login.test/callback",
            url: "https://login.test/approve",
            confirmationCode: "ABCD",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            reused: false,
          };
        },
        githubCliToken: (options.githubCliToken ?? (() => null)) as () => null,
        signedIn: async () => options.signedIn ?? true,
        githubOAuthSupport: async () => options.relay ?? "yes",
        probe: options.probe ?? (async () => {}),
        devinternLabelOps: () => undefined,
        doctor: {
          githubOAuthSupport: async () => options.relay ?? "yes",
          dryRunQuery: async () => {
            if (options.queryError) throw new Error(options.queryError);
            return 1;
          },
          probeCredentials: async () => {},
          checkRepoAccess: options.checkRepoAccess ?? (async () => ({ ok: true })),
          checkEntitlement: async () =>
            options.entitlementNeedsSignIn || (options.signIn && !options.env?.LICENSE_KEY)
              ? {
                  valid: false,
                  source: "none",
                  message: "not signed in",
                  signInRequired: true,
                }
              : { valid: true, source: "entitlement", message: "" },
          checkHarness: async () => ok("harness"),
          checkSandbox: async () => ok("sandbox"),
          checkGitIdentity: async () => ok("git-identity"),
          isPortInUse: async () => false,
          workerStatus: () => ({ status: "stopped" }),
        },
      },
    );
  }
  const home = () => join(workspaceDir, "init-workspace");
  const savedEnv = () => {
    const path = join(home(), ".env");
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };

  for (const tracker of ["markdown", "jira"] as const) {
    const gh = () => ({ token: "gho_fake" });

    test(`${tracker}: sign-in available returns github_authorize and saves no gh token`, async () => {
      const report = await init(tracker, { githubCliToken: gh });

      expect(report.result).toBe("action_required");
      expect(initExitCode(report.result)).toBe(2);
      expect(report.persisted).toBe(true);
      expect(report.tokenSource).toBeUndefined();
      expect(savedEnv()).not.toContain("gho_fake");
      expect(report.nextSteps.map((step) => step.id)).toContain("github_authorize");
    });

    test(`${tracker}: sign-in available returns github_authorize even without --create-pr`, async () => {
      mkdirSync(home(), { recursive: true });
      writeFileSync(
        join(home(), "workspace.toml"),
        `[defaults]\ntracker = "${tracker}"\nworker_task_args = "--skip-clarity-check"\n`,
      );

      const report = await init(tracker, { githubCliToken: gh });

      expect(report.result).toBe("action_required");
      expect(savedEnv()).not.toContain("gho_fake");
      expect(report.nextSteps.map((step) => step.id)).toContain("github_authorize");
    });

    test(`${tracker}: a worker that opens no pull requests needs no GitHub credential`, async () => {
      mkdirSync(home(), { recursive: true });
      writeFileSync(
        join(home(), "workspace.toml"),
        `[defaults]\ntracker = "${tracker}"\nworker_task_args = "--skip-clarity-check"\n`,
      );

      const report = await init(tracker);

      expect(report.result).toBe("success");
      expect(report.nextSteps.map((step) => step.id)).not.toContain("github_authorize");
    });

    test(`${tracker}: paired workspace upgrades its GitHub warning to one authorize action`, async () => {
      mkdirSync(home(), { recursive: true });
      writeFileSync(
        join(home(), "workspace.toml"),
        `[defaults]\ntracker = "${tracker}"\nworker_task_args = "--skip-clarity-check"\n`,
      );

      const report = await init(tracker, { paired: true, githubCliToken: gh });

      expect(report.result).toBe("action_required");
      expect(report.nextSteps.map((step) => step.id)).toContain("github_authorize");
      const rows = report.checks.filter((check) => check.name === "github-credential");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("action");
      const text = renderNonInteractiveReport(report).join("\n");
      expect(text).toContain("connect GitHub");
      expect(text).toContain("devintern worker connect github");
      expect(text).not.toContain("sign in to begin your 14-day free Worker Pilot");
    });

    for (const [why, options] of [
      ["the relay has no GitHub sign-in", { relay: "no" }],
      ["the relay cannot be reached", { relay: "unknown" }],
      ["--no-relay", { noRelay: true }],
    ] as const) {
      test(`${tracker}: sign-in unavailable (${why}) saves the gh token`, async () => {
        const report = await init(tracker, { ...options, githubCliToken: gh });

        expect(report.tokenSource).toBe("gh");
        expect(savedEnv()).toContain("gho_fake");
        expect(report.nextSteps.map((step) => step.id)).not.toContain("github_authorize");
      });
    }

    test(`${tracker}: no sign-in and no gh token is not success with --create-pr`, async () => {
      const report = await init(tracker, { relay: "no" });

      expect(report.result).toBe("action_required");
      expect(initExitCode(report.result)).toBe(2);
      expect(report.persisted).toBe(true);
      expect(report.nextSteps.map((step) => step.id)).toContain("fix-credentials");
    });

    test(`${tracker}: no sign-in and no gh token is not success with an open_pr automation`, async () => {
      mkdirSync(home(), { recursive: true });
      writeFileSync(
        join(home(), "workspace.toml"),
        `[defaults]\ntracker = "${tracker}"\nworker_task_args = "--skip-clarity-check"\n\n` +
          `[[automations]]\nid = "nightly"\nenabled = true\ninterval = "1h"\nprompt = "tidy"\nopen_pr = true\n`,
      );

      const report = await init(tracker, { relay: "no" });

      expect(report.result).toBe("action_required");
      expect(report.nextSteps.map((step) => step.id)).toContain("fix-credentials");
    });

    test(`${tracker}: no credential returns the authorize step, not success`, async () => {
      const report = await init(tracker);

      expect(readFileSync(join(home(), "workspace.toml"), "utf8")).toContain(
        'worker_task_args = "--create-pr"',
      );
      expect(report.code).toBeUndefined();
      expect(report.result).toBe("action_required");
      expect(initExitCode(report.result)).toBe(2);
      expect(report.nextSteps.map((step) => step.id)).toContain("github_authorize");
    });

    test(`${tracker}: a private HTTPS remote keeps the workspace the authorize step needs`, async () => {
      const report = await init(tracker, {
        origin: "https://github.com/acme/api.git",
        checkRepoAccess: async () => ({
          ok: false,
          reason:
            "git ls-remote exited 128: fatal: could not read Username for 'https://github.com': terminal prompts disabled",
        }),
      });

      expect(report.code).toBeUndefined();
      expect(report.result).toBe("action_required");
      expect(report.persisted).toBe(true);
      expect(existsSync(join(home(), "workspace.toml"))).toBe(true);
      expect(report.checks.find((check) => check.name === "repo")?.status).toBe("warn");
      expect(report.nextSteps.map((step) => step.id)).toContain("github_authorize");
    });
  }

  test("a run that is restored does not point github_authorize at the removed workspace", async () => {
    const report = await init("jira", { queryError: "JQL is invalid" });

    expect(report.result).toBe("failure");
    expect(report.persisted).toBe(false);
    expect(report.nextSteps.map((step) => step.id)).not.toContain("github_authorize");
  });

  for (const tracker of ["github", "linear"] as const) {
    const gh = () => ({ token: "gho_fake" });
    const ids = (report: Awaited<ReturnType<typeof init>>) =>
      report.nextSteps.map((step) => step.id);

    test(`${tracker}: not signed in yet, a gh token is not saved and sign-in leads to github_authorize`, async () => {
      const report = await init(tracker, {
        signedIn: false,
        entitlementNeedsSignIn: true,
        githubCliToken: gh,
      });

      expect(report.result).toBe("action_required");
      expect(initExitCode(report.result)).toBe(2);
      expect(report.tokenSource).toBeUndefined();
      expect(savedEnv()).not.toContain("GITHUB_TOKEN=");
      expect(ids(report).slice(0, 2)).toEqual(["sign-in", "github_authorize"]);
      const warning = report.warnings.find((line) => line.includes("did not save it"));
      expect(warning).toContain("GitHub CLI (`gh`) token");
      expect(warning).toContain("GITHUB_TOKEN");
      expect(warning).toContain("--no-relay");
      expect(JSON.stringify(report)).not.toContain("gho_fake");
    });

    test(`${tracker}: --sign-in completes the sign-in before github_authorize and saves no gh token`, async () => {
      const report = await init(tracker, { signedIn: false, signIn: true, githubCliToken: gh });

      expect(report.result).toBe("action_required");
      expect(report.tokenSource).toBeUndefined();
      expect(savedEnv()).not.toContain("GITHUB_TOKEN=");
      expect(ids(report).slice(0, 2)).toEqual(["complete-sign-in", "github_authorize"]);
      expect(ids(report)).not.toContain("sign-in");
    });

    test(`${tracker}: a LICENSE_KEY with no session still gets sign-in before github_authorize`, async () => {
      const report = await init(tracker, {
        signedIn: false,
        env: { LICENSE_KEY: "CODE-TEST" },
        githubCliToken: gh,
      });

      expect(report.result).toBe("action_required");
      expect(report.tokenSource).toBeUndefined();
      expect(ids(report).slice(0, 2)).toEqual(["sign-in", "github_authorize"]);
      expect(ids(report)).not.toContain("connect");
      expect(report.nextSteps[0]?.message).toStartWith("Sign in to DevIntern first");
      const text = renderNonInteractiveReport(report).join("\n");
      expect(text).toContain("Left for you: sign in, then connect GitHub");
      expect(text).toContain("Sign in to DevIntern first");
      expect(text).not.toContain("Sign in to begin your");
    });

    test(`${tracker}: a LICENSE_KEY with --sign-in starts the sign-in before github_authorize`, async () => {
      let started = 0;
      const report = await init(tracker, {
        signedIn: false,
        signIn: true,
        env: { LICENSE_KEY: "CODE-TEST" },
        githubCliToken: gh,
        onStartSignIn: () => {
          started += 1;
        },
      });

      expect(started).toBe(1);
      expect(report.result).toBe("action_required");
      expect(report.tokenSource).toBeUndefined();
      expect(savedEnv()).not.toContain("GITHUB_TOKEN=");
      expect(report.signIn?.confirmationCode).toBe("ABCD");
      expect(ids(report).slice(0, 2)).toEqual(["complete-sign-in", "github_authorize"]);
      expect(ids(report)).not.toContain("sign-in");
    });

    test(`${tracker}: a signed-in LICENSE_KEY with --sign-in starts no sign-in before github_authorize`, async () => {
      let started = 0;
      const report = await init(tracker, {
        signedIn: true,
        signIn: true,
        env: { LICENSE_KEY: "CODE-TEST" },
        githubCliToken: gh,
        onStartSignIn: () => {
          started += 1;
        },
      });

      expect(started).toBe(0);
      expect(report.signIn).toBeUndefined();
      expect(ids(report)).toContain("github_authorize");
      expect(ids(report)).not.toContain("complete-sign-in");
      expect(ids(report)).not.toContain("sign-in");
    });

    test(`${tracker}: an explicit GITHUB_TOKEN wins over the sign-in`, async () => {
      const report = await init(tracker, {
        signedIn: false,
        env: { GITHUB_TOKEN: "ghp_explicit" },
        githubCliToken: gh,
      });

      expect(report.tokenSource).toBe("env");
      expect(savedEnv()).toContain("ghp_explicit");
      expect(ids(report)).not.toContain("github_authorize");
    });

    test(`${tracker}: a re-run keeps the token the workspace already saved`, async () => {
      mkdirSync(home(), { recursive: true });
      writeFileSync(join(home(), ".env"), "GITHUB_TOKEN=ghp_saved\n", { mode: 0o600 });

      const report = await init(tracker, { signedIn: false, githubCliToken: gh });

      expect(report.tokenSource).toBe("env-file");
      expect(savedEnv()).toContain("GITHUB_TOKEN=ghp_saved");
      expect(ids(report)).not.toContain("github_authorize");
    });

    for (const [why, options] of [
      ["the relay has no GitHub sign-in", { relay: "no" }],
      ["the relay cannot be reached", { relay: "unknown" }],
      ["--no-relay", { noRelay: true }],
    ] as const) {
      test(`${tracker}: ${why}, the gh token is used`, async () => {
        const report = await init(tracker, { ...options, signedIn: false, githubCliToken: gh });

        expect(report.tokenSource).toBe("gh");
        expect(savedEnv()).toContain("gho_fake");
      });
    }
  }

  test("a GitHub CLI token GitHub rejects is not saved", async () => {
    const report = await init("markdown", {
      relay: "no",
      githubCliToken: () => ({ token: "gho_fake" }),
      probe: async (trackerId) => {
        if (trackerId === "github") throw new Error("GitHub API error (401): Bad credentials");
      },
    });

    expect(savedEnv()).not.toContain("gho_fake");
    expect(report.result).not.toBe("success");
    expect(report.nextSteps.map((step) => step.id)).toContain("fix-credentials");
  });
});

describe("worker doctor GitHub credential", () => {
  const checks = (support: "yes" | "no" = "yes", processEnv: Record<string, string> = {}) =>
    githubCredentialChecks(loadWorkspaceConfig(join(workspaceDir, "workspace.toml")), {
      workspaceDir,
      processEnv,
      offline: false,
      githubOAuthSupport: async () => support,
    });

  test("reports a personal access token as pat", async () => {
    expect(await checks("yes", { GITHUB_TOKEN: "ghp_x" })).toEqual([
      {
        id: "github-credential",
        label: "GitHub credential",
        status: "ok",
        detail: "pat (GITHUB_TOKEN)",
      },
    ]);
  });

  test("reports a sign-in as oauth with its login", async () => {
    await saveGitHubOAuthCredential(
      { version: 1, accessToken: "ghu_x", clientId: "Iv1.test", login: "octocat", userId: 1 },
      { workspaceDir },
    );

    expect(await checks()).toEqual([
      {
        id: "github-credential",
        label: "GitHub credential",
        status: "ok",
        detail: "oauth, login octocat",
      },
    ]);
  });

  test("a revoked sign-in fails with needsReauth and the fix command", async () => {
    await saveGitHubOAuthCredential(
      {
        version: 1,
        accessToken: "ghu_x",
        clientId: "Iv1.test",
        login: "octocat",
        userId: 1,
        needsReauth: true,
      },
      { workspaceDir },
    );

    const [check] = await checks();
    expect(check?.status).toBe("fail");
    expect(check?.detail).toBe("oauth, login octocat, needsReauth");
    expect(check?.hint).toContain("devintern worker connect github");
    expect(check?.nextStep?.id).toBe("github_authorize");
  });

  test("nothing configured warns with the sign-in only when sign-in is available", async () => {
    const [check, ...rest] = await checks("yes");
    expect(rest).toEqual([]);
    expect(check?.status).toBe("warn");
    expect(check?.nextStep?.id).toBe("github_authorize");
    expect(await checks("no")).toEqual([]);
  });

  test("a polling-only workspace gets no row", async () => {
    rmSync(join(workspaceDir, "state"), { recursive: true, force: true });
    expect(await checks("yes")).toEqual([]);
  });

  test("an automation that opens pull requests makes the sign-in a required step", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `${readFileSync(join(workspaceDir, "workspace.toml"), "utf8")}
[[automations]]
id = "deps"
enabled = true
repo = "api"
interval = "24h"
prompt = "Update dependencies"
open_pr = true
`,
    );
    expect((await checks("yes")).map((check) => check.status)).toEqual(["action"]);
  });

  describe("readiness of a tokenless worker with a non-GitHub tracker", () => {
    const doctor = (
      remote: string,
      overrides: WorkerDoctorDeps = {},
      toml: { defaults?: string; repo?: string; extra?: string } = {},
    ) => {
      writeFileSync(
        join(workspaceDir, "workspace.toml"),
        `[defaults]
tracker = "markdown"
task_query = "status=todo"
${toml.defaults ?? ""}

[[repos]]
name = "api"
remote = "${remote}"
${toml.repo ?? ""}
${toml.extra ?? ""}
`,
      );
      writeFileSync(join(workspaceDir, ".env"), `MARKDOWN_TASKS_DIR=${workspaceDir}\n`, {
        mode: 0o600,
      });
      return collectWorkerDoctorChecks(
        { workspacePath: join(workspaceDir, "workspace.toml") },
        {
          processEnv: {},
          dryRunQuery: async () => 1,
          checkRepoAccess: async () => ({ ok: true }),
          checkEntitlement: async () => ({ valid: true, source: "license-key", message: "ok" }),
          checkHarness: async () => ({ id: "harness", label: "Agent harness", status: "ok" }),
          checkSandbox: async () => ({ id: "sandbox", label: "Agent sandbox", status: "ok" }),
          checkGitIdentity: async () => ({
            id: "git-identity",
            label: "Git identity",
            status: "ok",
          }),
          isPortInUse: async () => false,
          workerStatus: () => ({ status: "stopped" }),
          fetchRelayStatus: async () => {
            throw new Error("relay status is not under test");
          },
          githubOAuthSupport: async () => "yes",
          ...overrides,
        },
      );
    };
    const blockers = (rows: Awaited<ReturnType<typeof doctor>>) =>
      rows.filter((row) => row.status === "action" || row.status === "fail");

    test("doctor asks for a GitHub credential against a relay that supports sign-in", async () => {
      const rows = await doctor("git@github.com:acme/api.git");
      expect(blockers(rows).map((row) => row.id)).toEqual(["repo"]);
      const repo = rows.find((row) => row.id === "repo");
      expect(repo?.status).toBe("action");
      expect(repo?.detail).toContain("branches push, pull requests cannot be opened");
      expect(repo?.nextStep?.id).toBe("github_authorize");
      expect(rows.find((row) => row.id === "github-credential")?.status).toBe("warn");
    });

    test("service install waits for the GitHub credential", async () => {
      const home = join(workspaceDir, "home");
      mkdirSync(home);
      const report = await runServiceAction(
        { action: "install", json: true, force: false, waitMs: 1_000, lines: 100 },
        {
          workspaceDir,
          service: {
            platform: "linux",
            homedir: home,
            username: "tester",
            run: async (command) => ({
              status: 0,
              stdout: command === "loginctl" ? "yes\n" : "",
              stderr: "",
            }),
          },
          collectReadiness: () => doctor("git@github.com:acme/api.git"),
          execPath: "/usr/local/bin/devintern",
          runtimePath: "/usr/local/bin/bun",
          environmentPath: "/usr/bin",
          waitForStart: async () => ({ state: "running", pid: process.pid }),
        },
      );
      expect(report.result).toBe("action_required");
      expect(report.error).toContain("worker would not start");
      expect(report.nextSteps.map((step) => step.id)).toContain("github_authorize");
    });

    const ssh = "git@github.com:acme/api.git";
    const automation = (openPr: boolean) => `
[[automations]]
id = "deps"
enabled = true
repo = "api"
interval = "24h"
prompt = "Update dependencies"
open_pr = ${openPr}
`;
    const unpair = () => rmSync(join(workspaceDir, "state"), { recursive: true, force: true });
    const credentialRow = (rows: Awaited<ReturnType<typeof doctor>>) =>
      rows.find((row) => row.id === "github-credential");

    for (const paired of [true, false]) {
      const label = paired ? "paired" : "polling only";

      test(`${label}: --create-pr in worker_task_args requires the sign-in`, async () => {
        if (!paired) unpair();
        const rows = await doctor(ssh, {}, { defaults: 'worker_task_args = "--create-pr"' });
        expect(credentialRow(rows)?.status).toBe("action");
        expect(credentialRow(rows)?.nextStep?.id).toBe("github_authorize");
      });

      test(`${label}: an automation with open_pr requires the sign-in`, async () => {
        if (!paired) unpair();
        const rows = await doctor(
          ssh,
          {},
          { defaults: 'worker_task_args = "--auto-commit"', extra: automation(true) },
        );
        expect(credentialRow(rows)?.status).toBe("action");
        expect(rows.find((row) => row.id === "repo")?.status).toBe("action");
      });

      test(`${label}: no --create-pr and no open_pr stays ready`, async () => {
        if (!paired) unpair();
        const rows = await doctor(
          ssh,
          {},
          { defaults: 'worker_task_args = "--auto-commit"', extra: automation(false) },
        );
        expect(blockers(rows)).toEqual([]);
      });
    }

    test("polling only with the implicit task args still needs a GitHub PR credential", async () => {
      unpair();
      const rows = await doctor(ssh);
      expect(blockers(rows).map((row) => row.id)).toEqual(["repo"]);
      expect(credentialRow(rows)).toBeUndefined();
    });

    test("--create-pr=false does not require the sign-in", async () => {
      unpair();
      const rows = await doctor(ssh, {}, { defaults: 'worker_task_args = "--create-pr=false"' });
      expect(blockers(rows)).toEqual([]);
    });

    test("--create-pr does not count for a manual_only repository", async () => {
      unpair();
      const rows = await doctor(
        ssh,
        {},
        { defaults: 'worker_task_args = "--create-pr"', repo: "manual_only = true" },
      );
      expect(credentialRow(rows)?.status).not.toBe("action");
    });

    test("--create-pr with a GITHUB_TOKEN is ready", async () => {
      unpair();
      const rows = await doctor(
        ssh,
        { processEnv: { GITHUB_TOKEN: "ghp_x" } },
        { defaults: 'worker_task_args = "--create-pr"' },
      );
      expect(credentialRow(rows)).toMatchObject({ status: "ok", detail: "pat (GITHUB_TOKEN)" });
    });

    describe("with the token only in a non-GitHub team's env_file", () => {
      const createPr = { defaults: 'worker_task_args = "--create-pr"' };
      const team = (name: string, routing: string, token?: string) => {
        writeFileSync(
          join(workspaceDir, `${name}.env`),
          `LINEAR_API_KEY=lin_x\n${token ? `GITHUB_TOKEN=${token}\n` : ""}`,
          { mode: 0o600 },
        );
        return `
[[teams]]
name = "${name}"
tracker = "linear"
task_query = "q"
env_file = "${name}.env"
${routing}
`;
      };
      const fixed = 'repo = "api"';

      const repoRow = (rows: Awaited<ReturnType<typeof doctor>>) =>
        rows.find((row) => row.id === "repo");

      test("a fixed team's token satisfies --create-pr", async () => {
        const rows = await doctor(ssh, {}, { ...createPr, extra: team("web", fixed, "ghp_team") });
        expect(credentialRow(rows)).toMatchObject({ status: "ok", detail: "pat (GITHUB_TOKEN)" });
        expect(repoRow(rows)?.status).toBe("ok");
      });

      test("a routing team's token satisfies --create-pr", async () => {
        const rows = await doctor(ssh, {}, { ...createPr, extra: team("web", "", "ghp_team") });
        expect(credentialRow(rows)).toMatchObject({ status: "ok", detail: "pat (GITHUB_TOKEN)" });
        expect(repoRow(rows)?.status).toBe("ok");
      });

      test("a fixed team's token also covers an automation with open_pr", async () => {
        const extra = team("web", fixed, "ghp_team") + automation(true);
        const rows = await doctor(ssh, {}, { extra });
        expect(credentialRow(rows)).toMatchObject({ status: "ok", detail: "pat (GITHUB_TOKEN)" });
        expect(repoRow(rows)?.status).toBe("ok");
      });

      test("a team-scoped GitHub sign-in satisfies repository access", async () => {
        await saveGitHubOAuthCredential(
          {
            version: 1,
            accessToken: "ghu_team",
            clientId: "Iv1.test",
            login: "octocat",
            userId: 1,
          },
          { workspaceDir, team: "web" },
        );
        const rows = await doctor(ssh, {}, { ...createPr, extra: team("web", fixed) });
        expect(repoRow(rows)?.status).toBe("ok");
      });

      test("another team on the repository without a token still requires the sign-in", async () => {
        const extra = team("web", fixed, "ghp_team") + team("infra", fixed);
        const rows = await doctor(ssh, {}, { ...createPr, extra });
        expect(rows.filter((row) => row.id === "github-credential").map((r) => r.status)).toEqual([
          "ok",
          "action",
        ]);
      });
    });

    test("--create-pr against a relay without sign-in gets no sign-in step", async () => {
      unpair();
      const rows = await doctor(
        ssh,
        { githubOAuthSupport: async () => "no" },
        { defaults: 'worker_task_args = "--create-pr"' },
      );
      expect(credentialRow(rows)).toBeUndefined();
    });

    test("an automations-only workspace stays ready", async () => {
      unpair();
      const rows = await doctor(
        ssh,
        {},
        { extra: `${automation(false)}\n[workspace]\nmode = "automations_only"` },
      );
      expect(blockers(rows)).toEqual([]);
    });

    test("a remote refused as Repository not found waits for sign-in and questions the URL", async () => {
      const rows = await doctor("https://github.com/acme/typo.git", {
        checkRepoAccess: async () => ({
          ok: false,
          reason:
            "git ls-remote exited 128: remote: Repository not found. fatal: repository 'https://github.com/acme/typo.git/' not found",
        }),
      });
      const repo = rows.find((row) => row.id === "repo");
      expect(repo?.status).toBe("warn");
      expect(repo?.hint).toContain("check that the remote URL is right");
      expect(rows.find((row) => row.id === "github-credential")?.status).toBe("action");
    });
  });
});

describe("init label and sample issue with a stored GitHub sign-in", () => {
  const originalFetch = globalThis.fetch;
  let requests: { url: string; method: string; authorization: string | null }[];

  beforeEach(async () => {
    await saveGitHubOAuthCredential(
      {
        version: 1,
        clientId: "Iv1.test",
        accessToken: "ghu_stored",
        refreshToken: "ghr_stored",
        expiresAt: Date.now() + 8 * 3600_000,
        login: "octocat",
        userId: 583231,
      },
      { workspaceDir },
    );
    // Only the option / workspace the caller passes may locate the sign-in.
    delete process.env.DEVINTERN_WORKSPACE_DIR;
    requests = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request =
        input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      requests.push({
        url: request.url,
        method: request.method,
        authorization: request.headers.get("authorization"),
      });
      return Response.json({ number: 7, html_url: "https://github.com/acme/api/issues/7" });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const env = () => ({ GITHUB_REPO: "acme/api", DEVINTERN_WORKSPACE_DIR: workspaceDir });

  test("label lookup and creation use the stored token", async () => {
    const ops = defaultDevinternLabelOps("github", env());
    expect(ops).toBeDefined();
    await ops!.exists();
    await ops!.create();
    expect(requests.map((r) => r.method)).toEqual(["GET", "POST"]);
    for (const request of requests) expect(request.authorization).toContain("ghu_stored");
  });

  test("the sample issue is created with the stored token", async () => {
    const ops = defaultSampleTicketOps("github", env());
    expect(ops).toBeDefined();
    const task = await ops!.create({ labels: ["devintern"], fields: {}, unmatched: [] });
    expect(task.key).toBe("7");
    expect(requests[0]?.authorization).toContain("ghu_stored");
  });

  test("the first-task offer resolves the sign-in from its workspace", async () => {
    let location: string | undefined;
    await offerFirstTask({
      trackerType: "github",
      trackerName: "GitHub Issues",
      workspaceDir,
      log: () => {},
      prompt: async () => "n",
      env: { GITHUB_REPO: "acme/api" },
      deps: {
        sampleTicketOps: (tracker, opsEnv) => {
          const ops = defaultSampleTicketOps(tracker, opsEnv);
          location = ops?.location;
          return ops;
        },
      },
    });
    expect(location).toBe("acme/api");
  });
});

describe("GitHub Issues with no GitHub-hosted repository", () => {
  const remote = "git@bitbucket.org:acme/api.git";

  beforeEach(() => {
    rmSync(join(workspaceDir, "state"), { recursive: true, force: true });
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[defaults]
tracker = "github"
task_query = "is:open label:devintern"

[[repos]]
name = "api"
remote = "${remote}"
`,
    );
    writeFileSync(join(workspaceDir, ".env"), "TASK_TRACKER=github\nGITHUB_REPO=acme/issues\n", {
      mode: 0o600,
    });
  });

  afterEach(() => {
    // `connect` layers the workspace `.env` into the process environment.
    delete process.env.TASK_TRACKER;
    delete process.env.GITHUB_REPO;
  });

  /** The relay, plus the token mint an unpaired workspace needs first. */
  function unpairedRelay(mode: RelayMode): MockRelay {
    const relay = mockRelay(mode);
    const oauth = relay.fetchImpl;
    relay.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (body.action === "issue-token") {
        return Response.json({ relayToken: "drt_minted", customerId: "customer-1" });
      }
      return oauth(input, init);
    }) as typeof fetch;
    return relay;
  }

  const noPairing: Partial<WorkerConnectCommandDeps> = {
    runConnect: async () => {
      throw new Error("there is nothing to pair");
    },
  };

  async function json(
    relay: MockRelay,
    args: string[],
    extra: Partial<WorkerConnectCommandDeps> = {},
  ) {
    let stdout = "";
    const code = await connect(relay, [...args, "--json"], {
      ...noPairing,
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: () => {},
      ...extra,
    });
    return { code, doc: JSON.parse(stdout) as Record<string, unknown> };
  }

  test("connect github goes straight to the sign-in", async () => {
    const relay = unpairedRelay("supported");

    expect(await connect(relay, [], noPairing)).toBe(0);
    expect(stored()?.login).toBe("octocat");
    expect(logs.join("\n")).not.toContain("No GitHub repositories found");
  });

  test("--no-wait --json starts the sign-in and --status --json finishes it", async () => {
    const relay = unpairedRelay("supported");
    const started = await json(relay, ["--no-wait"]);
    expect(started.code).toBe(2);
    expect(started.doc).toMatchObject({
      target: "github",
      result: "action_required",
      authorization: { state: "pending", authorizeUrl: AUTHORIZE_URL },
    });
    expect((started.doc.nextSteps as Array<{ id: string }>)[0]?.id).toBe("github_authorize");

    relay.poll = "pending";
    expect((await json(relay, ["--status"])).doc.result).toBe("pending");

    relay.poll = "authorized";
    const finished = await json(relay, ["--status"]);
    expect(finished.code).toBe(0);
    expect(finished.doc).toMatchObject({
      result: "connected",
      credential: { kind: "oauth" },
      login: "octocat",
    });
  });

  test("--status with nothing recorded starts the sign-in", async () => {
    const relay = unpairedRelay("supported");

    expect((await json(relay, ["--status"])).code).toBe(2);
    expect(relay.actions).toEqual(["github-oauth-start"]);
  });

  test("a GitHub Issues team signs in with --team", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[[teams]]
name = "platform"
tracker = "github"
task_query = "is:open"
repo = "api"

[[repos]]
name = "api"
remote = "${remote}"
`,
    );
    const relay = unpairedRelay("supported");

    expect(await connect(relay, ["--team", "platform"], noPairing)).toBe(0);
    expect(loadGitHubOAuthCredential({ workspaceDir, team: "platform" })?.login).toBe("octocat");
  });

  test("an old relay fails with the reason, because nothing was connected", async () => {
    const { code, doc } = await json(unpairedRelay("old"), ["--no-wait"]);

    expect(code).toBe(1);
    expect(doc).toMatchObject({ result: "failure", code: "github_oauth_unavailable" });
    expect(doc.error).toContain("set GITHUB_TOKEN");
  });

  test("an explicit GITHUB_TOKEN is reported without asking the relay", async () => {
    process.env.GITHUB_TOKEN = "ghp_explicit";
    const relay = unpairedRelay("supported");

    const { code, doc } = await json(relay, ["--no-wait"]);
    expect(code).toBe(0);
    expect(doc.credential).toEqual({ kind: "pat" });
    expect(relay.actions).toEqual([]);
  });

  test("without a DevIntern sign-in --json returns the sign-in step", async () => {
    const { code, doc } = await json(unpairedRelay("supported"), ["--no-wait"], {
      getAccessToken: async () => {
        throw new Error("Not authenticated. Run `devintern worker login`.");
      },
    });

    expect(code).toBe(2);
    expect(doc).toMatchObject({ result: "action_required", code: "not_signed_in" });
    expect((doc.nextSteps as Array<{ id: string }>)[0]?.id).toBe("sign-in");
  });

  test("another tracker with no GitHub repository still has nothing to connect", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[defaults]
tracker = "linear"
task_query = "label:devintern"

[[repos]]
name = "api"
remote = "${remote}"
`,
    );
    const relay = unpairedRelay("supported");

    expect(await connect(relay, [], { runConnect: undefined })).toBe(1);
    expect(logs.join("\n")).toContain("No GitHub repositories found");
    expect(relay.actions).toEqual([]);
  });

  test("doctor reports the sign-in and its login", async () => {
    expect(await connect(unpairedRelay("supported"), [], noPairing)).toBe(0);

    const rows = await githubCredentialChecks(
      loadWorkspaceConfig(join(workspaceDir, "workspace.toml")),
      { workspaceDir, processEnv: {}, offline: false, githubOAuthSupport: async () => "yes" },
    );
    expect(rows).toEqual([
      {
        id: "github-credential",
        label: "GitHub credential",
        status: "ok",
        detail: "oauth, login octocat",
      },
    ]);
  });

  test("the github_authorize command doctor prints can be run", async () => {
    const rows = await collectWorkerDoctorChecks(
      { workspacePath: join(workspaceDir, "workspace.toml") },
      {
        processEnv: {},
        dryRunQuery: async () => 1,
        checkRepoAccess: async () => ({ ok: true }),
        checkEntitlement: async () => ({ valid: true, source: "license-key", message: "ok" }),
        checkHarness: async () => ({ id: "harness", label: "Agent harness", status: "ok" }),
        checkSandbox: async () => ({ id: "sandbox", label: "Agent sandbox", status: "ok" }),
        checkGitIdentity: async () => ({ id: "git-identity", label: "Git identity", status: "ok" }),
        isPortInUse: async () => false,
        workerStatus: () => ({ status: "stopped" }),
        githubOAuthSupport: async () => "yes",
      },
    );
    const row = rows.find((candidate) => candidate.nextStep?.id === "github_authorize");
    expect(row?.status).toBe("action");

    const command = row!.nextStep!.command!;
    expect(command).toStartWith("devintern worker connect github --no-wait --json");
    expect((await json(unpairedRelay("supported"), ["--no-wait"])).code).toBe(2);
  });

  test("the github_authorize step of worker init --non-interactive can be run", async () => {
    const repoDir = join(workspaceDir, "checkout");
    mkdirSync(repoDir);
    execSync(`git init -q -b main && git remote add origin ${remote}`, { cwd: repoDir });
    const home = join(workspaceDir, "init-workspace");
    process.env.DEVINTERN_WORKSPACE_DIR = home;
    const ok = (id: string) => ({ id, label: id, status: "ok" as const });
    const report = await runNonInteractiveWorkerInit(
      {
        tracker: "github",
        taskQuery: "is:open label:devintern",
        repoFromCwd: true,
        yes: true,
        json: true,
      } as Parameters<typeof runNonInteractiveWorkerInit>[0],
      {
        cwd: repoDir,
        processEnv: { GITHUB_REPO: "acme/issues" },
        githubCliToken: () => null,
        githubOAuthSupport: async () => "yes",
        probe: async () => {},
        devinternLabelOps: () => undefined,
        doctor: {
          githubOAuthSupport: async () => "yes",
          dryRunQuery: async () => 0,
          checkRepoAccess: async () => ({ ok: true }),
          checkEntitlement: async () => ({ valid: true, source: "entitlement", message: "" }),
          checkHarness: async () => ok("harness"),
          checkSandbox: async () => ok("sandbox"),
          checkGitIdentity: async () => ok("git-identity"),
          isPortInUse: async () => false,
          workerStatus: () => ({ status: "stopped" }),
        },
      },
    );

    expect(report.code).toBeUndefined();
    expect(report.result).toBe("action_required");
    expect(report.nextSteps.map((step) => step.id)).toContain("github_authorize");

    const { code, doc } = await json(unpairedRelay("supported"), ["--no-wait"], {
      workspaceDir: home,
    });
    expect(code).toBe(2);
    expect(doc).toMatchObject({ result: "action_required" });
    expect((doc.nextSteps as Array<{ id: string }>)[0]?.id).toBe("github_authorize");
  });
});

describe("[defaults] GitHub Issues with a token only in [repos.env]", () => {
  beforeEach(() => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[defaults]
tracker = "github"
task_query = "is:open label:devintern"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"
  [repos.env]
  GITHUB_TOKEN = "ghp_repo"
`,
    );
    writeFileSync(join(workspaceDir, ".env"), "TASK_TRACKER=github\nGITHUB_REPO=acme/api\n", {
      mode: 0o600,
    });
  });

  afterEach(() => {
    // `connect` layers the workspace `.env` into the process environment.
    delete process.env.TASK_TRACKER;
    delete process.env.GITHUB_REPO;
  });

  test("connect github --no-wait starts the sign-in the poller needs", async () => {
    const relay = mockRelay("supported");
    const { code, doc } = await connectJson(relay, ["--no-wait"]);

    expect(relay.actions).toEqual(["github-oauth-start"]);
    expect(code).toBe(2);
    expect(doc).toMatchObject({
      result: "action_required",
      authorization: { state: "pending", authorizeUrl: AUTHORIZE_URL },
    });
  });

  test("a token in the workspace .env needs no sign-in", async () => {
    writeFileSync(
      join(workspaceDir, ".env"),
      "TASK_TRACKER=github\nGITHUB_REPO=acme/api\nGITHUB_TOKEN=ghp_workspace\n",
      { mode: 0o600 },
    );
    const relay = mockRelay("supported");
    const { code, doc } = await connectJson(relay, ["--no-wait"]);

    expect(code).toBe(0);
    expect(doc.credential).toEqual({ kind: "pat" });
    expect(relay.actions).toEqual([]);
  });

  test("doctor reports the poller's sign-in next to the repository token", async () => {
    await saveGitHubOAuthCredential(
      { version: 1, accessToken: "ghu_x", clientId: "Iv1.test", login: "octocat", userId: 1 },
      { workspaceDir },
    );

    const rows = await githubCredentialChecks(
      loadWorkspaceConfig(join(workspaceDir, "workspace.toml")),
      { workspaceDir, processEnv: {}, offline: false, githubOAuthSupport: async () => "yes" },
    );
    expect(rows.map((row) => row.detail)).toEqual(["pat (GITHUB_TOKEN)", "oauth, login octocat"]);
  });
});
