import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { RepositoryVisibility } from "../src/lib/code-host/shared";
import { runWorkerConnectCommand } from "../src/lib/init/worker-connect";
import { planCoverageChecks, withoutUncoveredRepos } from "../src/lib/observability/plan-coverage";
import type { RepoCoverageProbes } from "../src/lib/observability/plan-coverage";
import type { ReadinessCheck } from "../src/lib/observability/readiness";
import { resultFor, toReportCheck } from "../src/lib/observability/readiness-json";
import { createRelayAutoVerifier } from "../src/lib/relay/auto-verify";
import {
  reportGitHubConnection,
  reportPrivateOnlyConnect,
} from "../src/lib/relay/github-connection";
import type { ConnectOutcome } from "../src/lib/relay/connect-worker";
import {
  describeGitHubPairingFailure,
  loadPendingGitHubPairing,
  pollGitHubPairing,
  savePendingGitHubPairing,
  startGitHubRepoPairing,
} from "../src/lib/relay/github-pairing";
import { relayResponseError, RelayDeniedError, saveRelayState } from "../src/lib/relay/state";
import type { RelayConnectState } from "../src/lib/relay/state";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";

const RELAY_URL = "http://relay.test";

const WORKSPACE = parseWorkspaceConfig(
  `[workspace]

[defaults]
tracker = "jira"

[[repos]]
name = "open"
remote = "https://github.com/acme/open.git"

[[repos]]
name = "closed"
remote = "https://github.com/acme/closed.git"

[[repos]]
name = "intern"
remote = "https://gitlab.com/acme/intern.git"

[[repos]]
name = "lab"
remote = "https://gitlab.com/acme/lab.git"
`,
  "/nonexistent/workspace.toml",
);

let dir: string;
let logs: string[] = [];
let spies: Array<{ mockRestore: () => void }> = [];
let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  // `worker connect` loads the workspace `.env` into `process.env`.
  savedEnv = { ...process.env };
  dir = mkdtempSync(join(tmpdir(), "public-repos-surfaces-"));
  logs = [];
  spies = (["log", "warn", "error"] as const).map((method) =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    }),
  );
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
  process.env = { ...savedEnv };
});

const ENTITLEMENT: ReadinessCheck = {
  id: "entitlement",
  label: "Automation entitlement",
  status: "ok",
};

const FREE = { valid: true, source: "entitlement", message: "", scope: "public-repos" as const };

function probes(visibility: Record<string, RepositoryVisibility | undefined>): RepoCoverageProbes {
  return {
    visibility: async (_config, repo) => visibility[repo.name],
    isInternal: async (_config, repo) => repo.name === "intern",
  };
}

function coverageFor(visibility: Record<string, RepositoryVisibility | undefined>) {
  return planCoverageChecks(ENTITLEMENT, FREE, {
    config: WORKSPACE,
    workspaceDir: "/nonexistent",
    timeoutMs: 1000,
    probes: probes(visibility),
  });
}

describe("plan coverage", () => {
  test("lists why each repository is covered or not, and stays ready with one covered", async () => {
    const rows = await coverageFor({ open: "public", intern: "private", lab: "public" });
    const report = rows.map(toReportCheck);

    expect(report[0]!.message).toContain("Free for public repositories");
    expect(report.slice(1).map((row) => row.coverage)).toEqual([
      { repo: "open", covered: true, reason: "public" },
      { repo: "closed", covered: false, reason: "visibility_unknown" },
      { repo: "intern", covered: false, reason: "internal" },
      { repo: "lab", covered: true, reason: "public", relay: "polling_only" },
    ]);
    expect(report[4]!.message).toContain("polling is used");
    expect(resultFor(report)).toBe("success");
    expect(withoutUncoveredRepos(WORKSPACE, rows)!.repos.map((repo) => repo.name)).toEqual([
      "open",
    ]);
  });

  test("fails when no repository is covered", async () => {
    const rows = await coverageFor({ open: "private" });

    expect(rows[0]).toMatchObject({ id: "entitlement", status: "fail" });
    expect(resultFor(rows.map(toReportCheck))).toBe("failure");
  });

  test("adds nothing for a paid license", async () => {
    const rows = await planCoverageChecks(
      ENTITLEMENT,
      { ...FREE, scope: "all" },
      { config: WORKSPACE, workspaceDir: "/nonexistent", timeoutMs: 1000 },
    );

    expect(rows).toEqual([ENTITLEMENT]);
  });
});

const denied = (code?: string) =>
  Response.json({ error: "relay prose", ...(code ? { code } : {}) }, { status: 403 });

describe("relay denials", () => {
  test("names each repository for public_repos_only and keeps prose otherwise", async () => {
    const limited = await relayResponseError(denied("public_repos_only"), ["acme/closed"]);
    expect(limited).toBeInstanceOf(RelayDeniedError);
    expect(limited.message).toContain('"acme/closed" needs a Solo or Team license');

    const unentitled = await relayResponseError(denied("automation_required"));
    expect(unentitled).toMatchObject({ code: "automation_required", message: "relay prose" });

    // An older relay sends no code.
    const older = await relayResponseError(denied());
    expect(older).not.toBeInstanceOf(RelayDeniedError);
    expect(older.message).toBe("relay prose");
  });

  test("a pairing check reports the per-repo message, not a rejected session", async () => {
    const poll = await pollGitHubPairing({
      pairing: {
        id: "p",
        installUrl: "https://github.com/apps/x",
        pairingStatusUrl: `${RELAY_URL}/v1/pairing/p`,
        expiresAt: Date.now() + 60_000,
        repos: ["acme/closed"],
        relayUrl: RELAY_URL,
      },
      accessToken: "token",
      workingDir: dir,
      relayUrl: RELAY_URL,
      fetchImpl: (async () => denied("public_repos_only")) as unknown as typeof fetch,
    });

    expect(poll).toMatchObject({ kind: "failure", code: "public_repos_only" });
    expect(describeGitHubPairingFailure(poll as never)).toContain("Solo or Team");
  });
});

/** A relay that serves `acme/open` and leaves `acme/closed` out as private. */
function mixedRelay(requests: string[]): typeof fetch {
  return (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { action: string; repos: string[] };
    requests.push(body.action);
    return Response.json({
      customerId: "cus",
      licenseSource: "public-repos",
      registrations: [],
      repositories: body.repos.includes("acme/open")
        ? [{ repo: "acme/open", installationId: 1, repositoryId: 2 }]
        : [],
      unverified: body.repos.includes("acme/closed")
        ? [{ repo: "acme/closed", reason: "private_repository" }]
        : [],
    });
  }) as typeof fetch;
}

const STATE: RelayConnectState = {
  relayUrl: RELAY_URL,
  customerId: "cus",
  connectedAt: new Date().toISOString(),
  registrations: [],
  relayToken: "drt_x",
};

describe("mixed batches", () => {
  test("a private repository is not sent to the browser pairing", async () => {
    saveRelayState(STATE, dir);
    const requests: string[] = [];

    const start = await startGitHubRepoPairing({
      repos: ["acme/open", "acme/closed"],
      accessToken: "token",
      workingDir: dir,
      relayUrl: RELAY_URL,
      fetchImpl: mixedRelay(requests),
    });

    expect(start.kind).toBe("verified");
    expect(requests).toEqual(["verify-github-repos"]);
  });

  test("reports only the accepted repositories as connected", async () => {
    const outcomes: ConnectOutcome[] = [];
    const state: RelayConnectState = {
      ...STATE,
      githubRepositories: [{ repo: "acme/open", installationId: 1, repositoryId: 2 }],
    };
    saveRelayState(state, dir);

    const code = await reportGitHubConnection(
      ["acme/open", "acme/closed"],
      state,
      { accessToken: "token", workingDir: dir, relayUrl: RELAY_URL, fetchImpl: mixedRelay([]) },
      { onOutcome: (outcome) => outcomes.push(outcome) },
    );

    expect(code).toBe(0);
    expect(outcomes).toEqual([
      { kind: "connected", target: "github", repos: ["acme/open"], relayUrl: RELAY_URL },
    ]);
    expect(logs.join("\n")).toContain('"acme/closed" needs a Solo or Team license');
  });
});

describe("only private repositories left to verify", () => {
  const onlyPrivate = (async () => denied("public_repos_only")) as unknown as typeof fetch;
  const connected: RelayConnectState = {
    ...STATE,
    githubRepositories: [{ repo: "acme/open", installationId: 1, repositoryId: 2 }],
  };

  test("a connect re-run succeeds and marks the repository as left out", () => {
    saveRelayState(connected, dir);
    const onLeftOut = mock(() => {});

    const code = reportPrivateOnlyConnect(new RelayDeniedError("held", "public_repos_only"), dir, {
      onLeftOut,
    });

    expect(code).toBe(0);
    expect(onLeftOut).toHaveBeenCalledTimes(1);
  });

  test("a mixed-workspace re-run does not claim every repository is verified", async () => {
    saveRelayState(connected, dir);
    writeFileSync(
      join(dir, "workspace.toml"),
      `[defaults]
tracker = "jira"

[[repos]]
name = "open"
remote = "https://github.com/acme/open.git"

[[repos]]
name = "closed"
remote = "https://github.com/acme/closed.git"
`,
    );

    writeFileSync(join(dir, ".env"), "GITHUB_TOKEN=ghp_test\n");
    // The relay refuses the private-only verify; it has no worker routing.
    const relay = (async (_input: unknown, init?: RequestInit) =>
      String(init?.body).includes("verify-github-repos")
        ? denied("public_repos_only")
        : new Response("", { status: 404 })) as unknown as typeof fetch;

    const code = await runWorkerConnectCommand(["github"], {
      workspaceDir: dir,
      relayUrl: RELAY_URL,
      getAccessToken: async () => "token",
      fetchImpl: relay,
    });

    expect(code).toBe(0);
    expect(logs.join("\n")).toContain('"acme/closed" needs a Solo or Team license');
    expect(logs.join("\n")).not.toContain("All workspace GitHub repositories are verified");
  });

  test.each([
    ["private owner first", ["priv/closed", "pub/open"]],
    ["public owner first", ["pub/open", "priv/closed"]],
    ["only private owners", ["priv/closed", "other/closed"]],
  ])("connect across owners does not depend on their order: %s", async (_name, repos) => {
    saveRelayState(STATE, dir);
    writeFileSync(
      join(dir, "workspace.toml"),
      `[defaults]\ntracker = "jira"\n` +
        repos
          .map(
            (repo, index) =>
              `\n[[repos]]\nname = "r${index}"\nremote = "https://github.com/${repo}.git"\n`,
          )
          .join(""),
    );
    writeFileSync(join(dir, ".env"), "GITHUB_TOKEN=ghp_test\n");
    // Refuses a private-only verify and accepts `pub/open`.
    const relay = (async (_input: unknown, init?: RequestInit) => {
      const body = String(init?.body);
      if (!body.includes("verify-github-repos")) return new Response("", { status: 404 });
      if (!body.includes("pub/open")) return denied("public_repos_only");
      return Response.json({
        customerId: "cus",
        licenseSource: "public-repos",
        registrations: [],
        repositories: [{ repo: "pub/open", installationId: 1, repositoryId: 2 }],
        unverified: [],
      });
    }) as unknown as typeof fetch;

    const code = await runWorkerConnectCommand(["github"], {
      workspaceDir: dir,
      relayUrl: RELAY_URL,
      getAccessToken: async () => "token",
      fetchImpl: relay,
    });

    const anyPublic = repos.includes("pub/open");
    expect(code).toBe(anyPublic ? 0 : 1);
    expect(logs.join("\n")).toContain('"priv/closed" needs a Solo or Team license');
    expect(logs.join("\n")).not.toContain("pairing(s) failed");
    expect(logs.join("\n").includes("❌")).toBe(!anyPublic);
  });

  test.each([
    // The pairing completes, then verify refuses the private repository.
    ["completed pairing, public repository connected", "complete", true, 0],
    ["refused pairing, public repository connected", "refused", true, 0],
    ["refused pairing, nothing connected", "refused", false, 1],
  ])("connect github --status: %s", async (_name, pairingState, anyPublic, expected) => {
    saveRelayState(anyPublic ? connected : STATE, dir);
    savePendingGitHubPairing(
      {
        id: "p",
        installUrl: "https://github.com/apps/x",
        pairingStatusUrl: `${RELAY_URL}/v1/pairing/p`,
        expiresAt: Date.now() + 60_000,
        repos: ["acme/closed"],
        relayUrl: RELAY_URL,
      },
      dir,
    );
    writeFileSync(
      join(dir, "workspace.toml"),
      `[defaults]\ntracker = "jira"\n\n[[repos]]\nname = "closed"\nremote = "https://github.com/acme/closed.git"\n`,
    );
    writeFileSync(join(dir, ".env"), "GITHUB_TOKEN=ghp_test\n");
    const relay = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes("/v1/pairing/p")) {
        return pairingState === "refused"
          ? denied("public_repos_only")
          : Response.json({
              status: "complete",
              customerId: "cus",
              licenseSource: "public-repos",
              registrations: [],
              repositories: [],
            });
      }
      return String(init?.body).includes("verify-github-repos")
        ? denied("public_repos_only")
        : new Response("", { status: 404 });
    }) as unknown as typeof fetch;

    const code = await runWorkerConnectCommand(["github", "--status"], {
      workspaceDir: dir,
      relayUrl: RELAY_URL,
      getAccessToken: async () => "token",
      fetchImpl: relay,
    });

    expect(logs.join("\n")).toContain('"acme/closed" needs a Solo or Team license');
    expect(code).toBe(expected);
    expect(logs.join("\n").includes("❌")).toBe(!anyPublic);
    expect(loadPendingGitHubPairing(dir)).toBeNull();
  });

  test.each([
    ["every project refused", ["acme/intern", "acme/lab"], "polling_only"],
    ["one project connected", ["acme/intern"], "connected"],
  ])("connect gitlab --json: %s", async (_name, refused, result) => {
    writeFileSync(
      join(dir, "workspace.toml"),
      `[defaults]\ntracker = "jira"\n` +
        ["intern", "lab"]
          .map(
            (name) =>
              `\n[[repos]]\nname = "${name}"\nremote = "https://gitlab.com/acme/${name}.git"\n`,
          )
          .join(""),
    );
    writeFileSync(join(dir, ".env"), "GITLAB_WEBHOOK_ADMIN_TOKEN=admin\n");
    const stdout: string[] = [];
    const write = spyOn(process.stdout, "write").mockImplementation(
      (chunk: unknown, done?: unknown) => {
        stdout.push(String(chunk));
        // `writeStdout` stays pending until this callback fires.
        if (typeof done === "function") done();
        return true;
      },
    );
    spies.push(write);

    const code = await runWorkerConnectCommand(["gitlab", "--json"], {
      workspaceDir: dir,
      relayUrl: RELAY_URL,
      getAccessToken: async () => "token",
      // Stands in for the hook install: a refused project reports itself left out.
      runConnect: async (_target, deps) => {
        if (refused.includes(deps.gitlabProject!.projectPath)) deps.onLeftOut?.();
        return 0;
      },
    });

    write.mockRestore();
    const document = JSON.parse([...stdout, ...logs].find((line) => line.startsWith("{"))!);
    expect(code).toBe(0);
    expect(document).toMatchObject({ target: "gitlab", result });
    expect(document.warnings[0]).toContain(refused.join(", "));
  });

  test("auto-verify logs the hold once, not as a failure", async () => {
    saveRelayState(connected, dir);
    const lines: string[] = [];
    const warnings: string[] = [];
    const verify = createRelayAutoVerifier({
      config: WORKSPACE,
      workspaceDir: dir,
      relayUrl: RELAY_URL,
      relayToken: "drt_x",
      fetchImpl: onlyPrivate,
      log: (line) => lines.push(line),
      warn: (line) => warnings.push(line),
    });

    await verify();
    await verify();

    expect(warnings).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"acme/closed" needs a Solo or Team license');
  });
});
