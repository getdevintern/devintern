import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { LicenseCheckResult } from "@devintern/license-check";
import { requireEligibleCheckout } from "../src/lib/cli/public-checkout";
import type { RepositoryVisibility } from "../src/lib/code-host/shared";
import {
  applyLicenseScopeEnv,
  LICENSE_SCOPE_ENV,
  resetLicenseScopeForTests,
  resolvePrAttribution,
  setLicenseScope,
} from "../src/lib/config/license-scope";
import {
  gateSupervisor,
  RepoAccess,
  RepoHeldError,
  setRepoAccess,
} from "../src/lib/worker/repo-access";
import { createTaskSupervisor } from "../src/lib/worker/supervisor";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { createFleetTaskExecutor } from "../src/lib/workspace/fleet-executor";
import { buildAutoMergeWatcher } from "../src/lib/workspace/fleet-auto-merge-watcher";
import { isSlugHeld, skipHeldRelayEvents } from "../src/lib/workspace/held-repos";
import { lookupWorkspaceRepoVisibility } from "../src/lib/workspace/repo-access-setup";

const originalFetch = globalThis.fetch;
const savedAttribution = process.env.PR_ATTRIBUTION;
const savedToken = process.env.GITHUB_TOKEN;

let logs: string[] = [];
let spies: Array<{ mockRestore: () => void }> = [];

beforeEach(() => {
  resetLicenseScopeForTests();
  logs = [];
  spies = (["log", "warn"] as const).map((method) =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    }),
  );
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  setRepoAccess(null);
  resetLicenseScopeForTests();
  globalThis.fetch = originalFetch;
  if (savedAttribution === undefined) delete process.env.PR_ATTRIBUTION;
  else process.env.PR_ATTRIBUTION = savedAttribution;
  if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = savedToken;
});

/** A gate over a public `open` and a private `closed` repository, with a test clock. */
function gate() {
  const visibility: Record<string, RepositoryVisibility | undefined> = {
    open: "public",
    closed: "private",
    unknown: undefined,
  };
  const clock = { now: 0 };
  const states: Array<[string, boolean]> = [];
  const access = new RepoAccess({
    repos: () => [...Object.keys(visibility), "broken"],
    lookup: async (repo) => {
      if (repo === "broken") throw new Error("lookup failed");
      return visibility[repo];
    },
    onState: (repo, state) => states.push([repo, state.held]),
    now: () => clock.now,
    ttlMs: 1000,
  });
  return { access, visibility, clock, states };
}

describe("license scope", () => {
  test("forces the PR footer on the free tier and says so once", () => {
    process.env.PR_ATTRIBUTION = "0";
    setLicenseScope("all");
    expect(resolvePrAttribution()).toBe(false);

    setLicenseScope("public-repos");
    expect(resolvePrAttribution()).toBe(true);
    expect(resolvePrAttribution()).toBe(true);
    expect(logs.filter((line) => line.includes("is ignored"))).toHaveLength(1);
  });

  test("hands the verified scope to subprocess envs", () => {
    const env: Record<string, string | undefined> = {};
    setLicenseScope("public-repos");
    applyLicenseScopeEnv(env);
    expect(env[LICENSE_SCOPE_ENV]).toBe("public-repos");

    setLicenseScope("all");
    applyLicenseScopeEnv(env);
    expect(env[LICENSE_SCOPE_ENV]).toBeUndefined();
  });
});

describe("RepoAccess", () => {
  beforeEach(() => setLicenseScope("public-repos"));

  test("runs only repositories confirmed public and reports each held one once", async () => {
    const { access, states } = gate();

    await access.refresh();
    await access.refresh();

    expect(await access.allows("open")).toBe(true);
    for (const repo of ["closed", "unknown", "broken"]) {
      expect(await access.allows(repo)).toBe(false);
    }
    expect(await access.allows(undefined)).toBe(false);
    const heldLines = logs.filter((line) => line.includes('Holding "closed"'));
    expect(heldLines).toHaveLength(1);
    expect(heldLines[0]).toContain("Solo or Team");
    expect(heldLines[0]).toContain("https://devintern.com/pricing");
    expect(states).toContainEqual(["closed", true]);
    expect(states).toContainEqual(["open", false]);
  });

  test("notices a repository turning private once the cached answer expires", async () => {
    const { access, visibility, clock } = gate();
    expect(await access.allows("open")).toBe(true);

    visibility.open = "private";
    expect(await access.allows("open")).toBe(true);
    clock.now = 1000;

    expect(access.isHeld("open")).toBe(false);
    expect(await access.allows("open")).toBe(false);
    expect(access.isHeld("open")).toBe(true);
  });

  test("a refresh looks up again before the cached answer expires", async () => {
    const { access, visibility } = gate();
    await access.refresh();

    visibility.closed = "public";
    await access.refresh();

    expect(access.isHeld("closed")).toBe(false);
  });

  test("names held work without a repository and reports it once", () => {
    const { access } = gate();

    expect(access.isHeld(undefined, "estimation backlog")).toBe(true);
    expect(access.isHeld(undefined, "estimation backlog")).toBe(true);
    expect(logs.filter((line) => line.includes("estimation backlog"))).toHaveLength(1);
  });

  test("holds a repository for pollers until it has been looked up", async () => {
    const { access } = gate();

    expect(access.isHeld("open")).toBe(true);
    await access.allows("open");
    expect(access.isHeld("open")).toBe(false);
  });

  test("holds nothing under a paid license", async () => {
    const { access } = gate();
    setLicenseScope("all");

    expect(await access.allows("closed")).toBe(true);
    expect(access.isHeld(undefined)).toBe(false);
  });

  test("the supervisor gate does not start a job of a held repository", async () => {
    setRepoAccess(gate().access);
    const supervisor = gateSupervisor(
      createTaskSupervisor({ maxConcurrency: 1, maxConcurrencyPerRepo: 1 }),
    );
    const ran: string[] = [];
    const schedule = (repo: string) =>
      supervisor.schedule({
        id: repo,
        source: "test",
        repo,
        kind: "review",
        checkoutClass: "pr_worktree",
        run: async () => {
          ran.push(repo);
        },
      });

    await schedule("open");
    await expect(schedule("closed")).rejects.toBeInstanceOf(RepoHeldError);
    expect(ran).toEqual(["open"]);
  });
});

const WORKSPACE = parseWorkspaceConfig(`
[defaults]
tracker = "markdown"

[[repos]]
name = "open"
remote = "git@github.com:acme/open.git"

[[repos]]
name = "closed"
remote = "git@github.com:acme/closed.git"
`);

describe("held repositories in the worker", () => {
  beforeEach(async () => {
    setLicenseScope("public-repos");
    const access = new RepoAccess({
      repos: () => ["open", "closed"],
      lookup: async (repo) => (repo === "open" ? "public" : "private"),
    });
    await access.refresh();
    setRepoAccess(access);
  });

  test("a task routed to a held repository waits without running", async () => {
    const deferred: Array<[string, string | undefined]> = [];
    let ran = false;
    const execute = createFleetTaskExecutor(
      {
        config: WORKSPACE,
        workspaceDir: "/nonexistent",
        skips: { record: () => {}, clear: () => {} } as never,
        repoManager: {} as never,
        runTask: async () => {
          ran = true;
          return true;
        },
      },
      { repo: "closed", onDeferred: (reason, repo) => deferred.push([reason, repo]) },
    );

    expect(await execute("T-1", { key: "T-1", components: [], labels: [] })).toBe("deferred");
    expect(deferred).toEqual([["repo_held", "closed"]]);
    expect(ran).toBe(false);
  });

  test("team PRs of a held repository are never listed", async () => {
    const listed: string[] = [];
    globalThis.fetch = (async (input) => {
      listed.push(String(input));
      return Response.json([]);
    }) as typeof fetch;
    const config = structuredClone(WORKSPACE);
    for (const repo of config.repos) repo.autoMergeTeamPrs = true;
    config.workspace.autoMerge.enabled = true;
    const watcher = await buildAutoMergeWatcher({
      config,
      workspaceDir: "/nonexistent",
      workerState: { listOpenAgentPrs: () => [] } as never,
      queue: {} as never,
      gh: (slug) =>
        ({
          conditionalGet: async () => {
            listed.push(slug);
            return { data: [], notModified: false };
          },
        }) as never,
      mergePr: async () => ({ outcome: "skipped", message: "", reviewed: false }),
      runStore: {} as never,
      harness: () => "claude",
      intervalSeconds: 3600,
      verbose: false,
    });

    await watcher.tick();

    expect(listed).toEqual(["acme/open"]);
  });

  test("a slug no workspace repo matches is left to the PR handlers", () => {
    expect(isSlugHeld(WORKSPACE, "acme/removed")).toBe(false);
    expect(isSlugHeld(WORKSPACE, "acme/closed")).toBe(true);
  });

  test("relayed PR events of a held repository are skipped", async () => {
    const addressed: string[] = [];
    const handlers = skipHeldRelayEvents(WORKSPACE, {
      addressPr: async (repo: string) => {
        addressed.push(repo);
        return true;
      },
    } as never);

    expect(await handlers.addressPr("acme/closed", 1)).toBe("skipped" as never);
    await handlers.addressPr("acme/open", 2);
    expect(addressed).toEqual(["acme/open"]);
  });
});

describe("workspace visibility lookup", () => {
  const repo = WORKSPACE.repos[0]!;

  test("reads GitHub with the configured token and fails closed", async () => {
    process.env.GITHUB_TOKEN = "test-token";
    let response = () => Response.json({ private: false });
    const urls: string[] = [];
    globalThis.fetch = (async (input) => {
      urls.push(String(input));
      return response();
    }) as typeof fetch;
    const lookup = () => lookupWorkspaceRepoVisibility(WORKSPACE, repo, "/nonexistent");

    expect(await lookup()).toBe("public");
    expect(urls[0]).toEndWith("/repos/acme/open");
    response = () => Response.json({ private: true });
    expect(await lookup()).toBe("private");
    response = () => new Response("", { status: 404 });
    expect(await lookup()).toBeUndefined();
  });

  test("a repository without a remote is unknown", async () => {
    const local = { ...repo, remote: "" };

    expect(await lookupWorkspaceRepoVisibility(WORKSPACE, local, "/nonexistent")).toBeUndefined();
  });
});

describe("requireEligibleCheckout", () => {
  const result = (scope: "all" | "public-repos"): LicenseCheckResult => ({
    valid: true,
    source: "entitlement",
    scope,
    message: "ok",
  });

  test("accepts the public-repos scope only on a public checkout", async () => {
    const open = result("public-repos");
    await requireEligibleCheckout(open, async () => "public");
    expect(open.valid).toBe(true);

    for (const visibility of ["private", undefined] as const) {
      const denied = result("public-repos");
      await requireEligibleCheckout(denied, async () => visibility);
      expect(denied.valid).toBe(false);
      expect(denied.message).toContain("needs a Solo or Team license");
    }
  });

  test("does not look up visibility under a paid license", async () => {
    const paid = result("all");
    await requireEligibleCheckout(paid, async () => {
      throw new Error("not expected");
    });
    expect(paid.valid).toBe(true);
  });
});
