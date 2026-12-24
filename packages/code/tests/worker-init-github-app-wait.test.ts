import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { waitForGitHubAppInstall } from "../src/lib/init/worker-init-github-app-wait";
import { pairGitHubRepos } from "../src/lib/init/worker-init-github-pairing";
import type { GitHubAppWaitDeps } from "../src/lib/init/worker-init-github-app-wait";
import {
  loadPendingGitHubPairing,
  savePendingGitHubPairing,
} from "../src/lib/relay/github-pairing";
import type { PendingGitHubPairing } from "../src/lib/relay/github-pairing";
import { saveRelayState } from "../src/lib/relay/state";
import type { RelayConnectState } from "../src/lib/relay/state";

const RELAY_URL = "https://relay.test";

describe("waitForGitHubAppInstall", () => {
  let workspaceDir: string;
  let lines: string[];

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "devintern-app-wait-"));
    lines = [];
  });

  afterEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  const pairing: PendingGitHubPairing = {
    id: "pair-1",
    installUrl: "https://github.com/apps/devintern-ai/installations/new?state=pair-1",
    pairingStatusUrl: `${RELAY_URL}/v1/github/pairings/pair-1`,
    expiresAt: Date.now() + 10 * 60_000,
    repos: ["acme/app"],
    relayUrl: RELAY_URL,
  };

  function stateWith(repos: string[]): RelayConnectState {
    return {
      relayUrl: RELAY_URL,
      customerId: "cust-1",
      connectedAt: new Date().toISOString(),
      registrations: [],
      githubRepositories: repos.map((repo, index) => ({
        repo,
        installationId: 1,
        repositoryId: index + 1,
      })),
    };
  }

  function run(overrides: GitHubAppWaitDeps = {}, pending = pairing) {
    return waitForGitHubAppInstall(
      {
        pairing: pending,
        getAccessToken: async () => "supa-access",
        workspaceDir,
        log: (line) => lines.push(line),
      },
      {
        openUrl: async () => {},
        watchSkip: () => ({ skipped: new Promise(() => {}), stop: () => {} }),
        sleep: async () => {},
        poll: async () => ({ kind: "pending" }),
        ...overrides,
      },
    );
  }

  test("a complete pairing that granted the repository is installed", async () => {
    savePendingGitHubPairing(pairing, workspaceDir);
    const result = await run({
      poll: async () => ({ kind: "complete", state: stateWith(["acme/app"]) }),
    });
    expect(result).toBe("installed");
    expect(lines).toContain("✅ DevIntern GitHub App installed and verified.");
    expect(loadPendingGitHubPairing(workspaceDir)).toBeNull();
  });

  test("a complete pairing that granted other repositories is partial, not installed", async () => {
    savePendingGitHubPairing(pairing, workspaceDir);
    const missing: string[][] = [];
    const result = await run({
      poll: async () => ({ kind: "complete", state: stateWith(["acme/other"]) }),
      onMissingRepositories: (repos) => missing.push(repos),
    });
    expect(result).toBe("partial");
    expect(missing).toEqual([["acme/app"]]);
    expect(lines.join("\n")).toContain("The App installation did not grant: acme/app");
    expect(lines.join("\n")).not.toContain("installed and verified");
    // The pairing is spent, exactly as `connect github --status` treats a complete one.
    expect(loadPendingGitHubPairing(workspaceDir)).toBeNull();
  });

  test("a refused private pairing does not stop the next repository", async () => {
    const paired: string[] = [];
    const left: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json(
        { error: "held", code: "public_repos_only" },
        { status: 403 },
      )) as unknown as typeof fetch);

    const results = await pairGitHubRepos(["acme/closed", "acme/open"], {
      workspaceDir,
      getAccessToken: async () => "supa-access",
      log: (line) => lines.push(line),
      runConnect: async (_target, deps) => {
        paired.push(deps.repo!);
        if (deps.repo === "acme/closed") {
          const pending = { ...pairing, repos: [deps.repo] };
          savePendingGitHubPairing(pending, workspaceDir);
          deps.onOutcome?.({ kind: "pending", target: "github", pairing: pending });
        } else {
          saveRelayState({ ...stateWith([deps.repo!]), relayToken: "drt_x" }, workspaceDir);
        }
        return 0;
      },
      hooks: {
        onGitHubPairing: (pending) =>
          waitForGitHubAppInstall(
            {
              pairing: pending,
              getAccessToken: async () => "supa-access",
              workspaceDir,
              log: (line) => lines.push(line),
            },
            {
              openUrl: async () => {},
              watchSkip: () => ({ skipped: new Promise(() => {}), stop: () => {} }),
              onPrivateRepositories: (repos) => left.push(...repos),
            },
          ),
      },
    });

    fetchSpy.mockRestore();

    expect(paired).toEqual(["acme/closed", "acme/open"]);
    expect(results).toEqual([true]);
    expect(left).toEqual(["acme/closed"]);
    expect(loadPendingGitHubPairing(workspaceDir)).toBeNull();
    expect(lines.join("\n")).not.toContain("Not pairing");
  });

  test.each([
    { repos: ["acme/open", "acme/closed"] as string[], expected: "installed" },
    { repos: ["acme/closed"] as string[], expected: "private_only" },
  ])("a private repository left out is not missing: $repos", async ({ repos, expected }) => {
    const missing: string[][] = [];
    const left: string[][] = [];
    // The default lookup: the relay says which unreturned repositories are private.
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json({
        customerId: "cust-1",
        licenseSource: "public-repos",
        registrations: [],
        repositories: [],
        unverified: [{ repo: "acme/closed", reason: "private_repository" }],
      })) as unknown as typeof fetch);
    const result = await run(
      {
        poll: async () => ({
          kind: "complete",
          state: stateWith(repos.filter((repo) => repo !== "acme/closed")),
        }),
        onMissingRepositories: (names) => missing.push(names),
        onPrivateRepositories: (names) => left.push(names),
      },
      { ...pairing, repos },
    );

    fetchSpy.mockRestore();

    expect(result).toBe(expected as typeof result);
    expect(missing).toEqual([]);
    expect(left).toEqual([["acme/closed"]]);
    expect(lines.join("\n")).toContain('"acme/closed" needs a Solo or Team license');
    expect(lines.join("\n")).not.toContain("did not grant");
  });
});
