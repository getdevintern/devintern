/** What the daily lookup reads about DevIntern's own pull requests on GitHub, and how reverts are found. */

import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";

import { MAX_LOOKED_UP_PULLS } from "../src/lib/advisor/agent-pulls";
import { readAdvisor, storeEvaluation } from "../src/lib/advisor/evaluate";
import { refreshHostActivity } from "../src/lib/advisor/host-refresh";
import { openOpportunity } from "../src/lib/advisor/opportunities";
import { readGitHubPullFacts } from "../src/lib/code-host/github/pull-facts";
import { findReverted, isDocsOrTestPath } from "../src/lib/code-host/pull-facts";
import type { BranchCommit } from "../src/lib/code-host/pull-facts";
import { WorkerState } from "../src/lib/state/worker-state";
import { AdvisorFixture, DAY, NOW } from "./advisor-fixture";

const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();
const sha = (n: number) => n.toString(16).padStart(40, "b");

const commitNode = (n: number, changes: Record<string, unknown> = {}) => ({
  commit: {
    oid: sha(n),
    messageHeadline: `feat: change ${n}`,
    authoredDate: iso(4),
    committedDate: iso(4),
    parents: { totalCount: 1 },
    author: { email: "dev@example.com", user: { login: "dev" } },
    committer: { email: "dev@example.com" },
    statusCheckRollup: { state: "SUCCESS" },
    ...changes,
  },
});

const pullNode = (number: number, changes: Record<string, unknown> = {}) => ({
  number,
  title: `Change ${number}`,
  createdAt: iso(5),
  mergedAt: iso(2),
  baseRefName: "main",
  mergedBy: { __typename: "User", login: "dev" },
  mergeCommit: { oid: sha(1000 + number) },
  requested: { totalCount: 0 },
  dismissed: { filteredCount: 0, nodes: [] },
  ready: { nodes: [] },
  forced: { filteredCount: 0 },
  files: { totalCount: 1, nodes: [{ path: "docs/a.md", changeType: "MODIFIED" }] },
  commits: { totalCount: 1, nodes: [commitNode(number)] },
  head: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: 2 } } } }] },
  ...changes,
});

/**
 * Answer the counts of `timelineItems` as GitHub does: `totalCount` counts every event of the pull
 * request, whatever `itemTypes` asks for, and only `filteredCount` counts those.
 */
function withTimelineCounts(query: string, node: ReturnType<typeof pullNode>) {
  const answer = (alias: "dismissed" | "forced") => {
    const { filteredCount } = node[alias];
    const filtered = new RegExp(
      `${alias}: timelineItems\\([^)]*\\) {\\s*totalCount: filteredCount\\b`,
    );
    return { ...node[alias], totalCount: filtered.test(query) ? filteredCount : filteredCount + 8 };
  };
  return { ...node, dismissed: answer("dismissed"), forced: answer("forced") };
}

type HistoryNode = {
  oid: string;
  message: string;
  associatedPullRequests: { nodes: { number: number }[] };
};
const history = (nodes: HistoryNode[], hasNextPage = false) => ({
  repository: {
    defaultBranchRef: {
      name: "main",
      target: { history: { pageInfo: { hasNextPage, endCursor: "next" }, nodes } },
    },
  },
});

let pulls: Map<number, ReturnType<typeof pullNode> | null>;
let branch: unknown;
let queries: string[];
let failure: Response | undefined;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

beforeEach(() => {
  setSystemTime(new Date(NOW));
  pulls = new Map();
  branch = history([]);
  queries = [];
  failure = undefined;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: string,
    init?: RequestInit,
  ) => {
    if (String(url) !== "https://api.github.com/graphql") {
      return Response.json({ message: "Not Found" }, { status: 404 });
    }
    const { query } = JSON.parse(String(init?.body)) as { query: string };
    queries.push(query);
    if (failure) return failure.clone() as Response;
    if (query.includes("defaultBranchRef")) return Response.json({ data: branch });
    const asked = [...query.matchAll(/(p\d+): pullRequest\(number: (\d+)\)/g)];
    const repository = Object.fromEntries(
      asked.map(([, alias, number]) => {
        const node = pulls.get(Number(number));
        return [alias, node ? withTimelineCounts(query, node) : null];
      }),
    );
    return Response.json({ data: { repository } });
  }) as unknown as typeof fetch);
});
afterEach(() => {
  setSystemTime();
  fetchSpy.mockRestore();
});

const facts = (...nodes: ReturnType<typeof pullNode>[]) => {
  for (const node of nodes) pulls.set(node.number, node);
  return readGitHubPullFacts(
    { getToken: async () => "token" },
    "acme/web",
    nodes.map((node) => node.number),
    new AbortController().signal,
  );
};

describe("reading from GitHub", () => {
  test("a pull request a person merged unchanged", async () => {
    expect(await facts(pullNode(1))).toEqual([
      {
        number: 1,
        readyAt: NOW - 5 * DAY,
        mergedAt: NOW - 2 * DAY,
        mergedByPerson: true,
        changesRequested: false,
        rewritten: false,
        hasChecks: true,
        reverted: false,
        docsOrTestsOnly: true,
        commits: [
          {
            authoredAt: NOW - 4 * DAY,
            committedAt: NOW - 4 * DAY,
            byUser: true,
            likeFirst: true,
            isMerge: false,
            ci: "passed",
          },
        ],
      },
    ]);
  });

  test("other timeline events are neither a force push nor requested changes", async () => {
    const [pull] = await facts(pullNode(1));
    expect(queries[0]).toContain("forced: timelineItems");
    expect(pull).toMatchObject({ rewritten: false, changesRequested: false });
  });

  test.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["marked ready", { ready: { nodes: [{ createdAt: iso(3) }] } }, { readyAt: NOW - 3 * DAY }],
    ["merged by a bot", { mergedBy: { __typename: "Bot", login: "x" } }, { mergedByPerson: false }],
    ["merged by nobody known", { mergedBy: null }, { mergedByPerson: false }],
    ["changes requested", { requested: { totalCount: 1 } }, { changesRequested: true }],
    [
      "changes requested and dismissed",
      { dismissed: { filteredCount: 1, nodes: [{ previousReviewState: "CHANGES_REQUESTED" }] } },
      { changesRequested: true },
    ],
    [
      "an approval dismissed",
      { dismissed: { filteredCount: 1, nodes: [{ previousReviewState: "APPROVED" }] } },
      { changesRequested: false },
    ],
    ["force-pushed", { forced: { filteredCount: 1 } }, { rewritten: true }],
    [
      "no checks",
      { head: { nodes: [{ commit: { statusCheckRollup: null } }] } },
      { hasChecks: false },
    ],
    [
      "more files than were read",
      { files: { totalCount: 101, nodes: [{ path: "docs/a.md", changeType: "ADDED" }] } },
      { docsOrTestsOnly: null },
    ],
    [
      "a renamed file",
      { files: { totalCount: 1, nodes: [{ path: "docs/a.md", changeType: "RENAMED" }] } },
      { docsOrTestsOnly: false },
    ],
    [
      "too many commits",
      { commits: { totalCount: 51, nodes: [commitNode(1)] } },
      { commits: null },
    ],
    ["merged into another branch", { baseRefName: "next" }, { reverted: null }],
    ["still open", { mergedAt: null, mergedBy: null }, { mergedAt: null, reverted: false }],
  ])("%s", async (_name, changes, expected) => {
    expect((await facts(pullNode(1, changes)))[0]).toMatchObject(expected);
  });

  test("whose the commits are", async () => {
    const other = { email: "other@example.com", user: null };
    const [pull] = await facts(
      pullNode(1, {
        commits: {
          totalCount: 4,
          nodes: [
            commitNode(1, { statusCheckRollup: { state: "FAILURE" } }),
            commitNode(2, { author: other, statusCheckRollup: { state: "PENDING" } }),
            commitNode(3, { author: { email: "b", user: { login: "renovate[bot]" } } }),
            commitNode(4, { parents: { totalCount: 2 }, statusCheckRollup: null }),
          ],
        },
      }),
    );
    expect(
      pull?.commits?.map(({ byUser, likeFirst, isMerge, ci }) => [byUser, likeFirst, isMerge, ci]),
    ).toEqual([
      [true, true, false, "failed"],
      [false, false, false, null],
      [false, false, false, "passed"],
      [true, true, true, null],
    ]);
  });

  test("a revert on the default branch, and too much history to tell", async () => {
    branch = history([
      {
        oid: sha(5000),
        message: 'Revert "Change 1"\n\nReverts acme/web#1',
        associatedPullRequests: { nodes: [{ number: 9 }] },
      },
    ]);
    const reverted = async () =>
      (await facts(pullNode(1), pullNode(2))).map((pull) => pull.reverted);
    expect(await reverted()).toEqual([true, false]);
    branch = history([], true);
    queries = [];
    expect(await reverted()).toEqual([null, null]);
    expect(queries).toHaveLength(6);
  });

  test("a refused or missing part fails the whole lookup", async () => {
    pulls.set(1, null);
    const read = () => facts(pullNode(2)).then(() => "read");
    failure = Response.json({ data: { repository: {} }, errors: [{ type: "FORBIDDEN" }] });
    await expect(read()).rejects.toThrow("refused part");
    failure = Response.json({ errors: [{ type: "RATE_LIMITED" }] });
    await expect(read()).rejects.toThrow("429");
    failure = new Response("", { status: 502 });
    await expect(read()).rejects.toThrow("502");
    failure = undefined;
    const { head: _head, ...withoutHead } = pullNode(3);
    await expect(facts(withoutHead as ReturnType<typeof pullNode>)).rejects.toThrow();
  });
});

describe("the daily pass", () => {
  let fixture: AdvisorFixture;
  beforeEach(() => {
    fixture = new AdvisorFixture(
      '[defaults]\ntracker = "markdown"\n[[repos]]\nname = "web"\nremote = "https://github.com/acme/web.git"\n[repos.env]\nGITHUB_TOKEN = "token"\nPATH = "/nonexistent"\n',
    );
    new WorkerState(fixture.dbPath).close();
  });
  afterEach(() => fixture.dispose());

  const register = (number: number, state = "open", updated = NOW) =>
    fixture.insert("agent_prs", {
      provider: "github",
      instance_url: "https://github.com",
      project_path: "acme/web",
      change_number: number,
      web_url: `https://github.com/acme/web/pull/${number}`,
      repo: "acme/web",
      pr_number: number,
      state,
      created_at: NOW - 60 * DAY,
      updated_at: updated,
    });
  const stored = async () => {
    await refreshHostActivity({ ...fixture.target, now: NOW }, new AbortController().signal);
    const row = fixture.db.query("SELECT activity FROM advisor_host_activity").get() as {
      activity: string;
    };
    return JSON.parse(row.activity) as {
      pullRequests?: { pulls: { number: number }[]; complete: boolean };
    };
  };

  test("asks only about DevIntern's open and recent pull requests, and stores no names", async () => {
    for (const number of [1, 2, 3]) pulls.set(number, pullNode(number));
    register(1);
    register(2, "closed", NOW - 30 * DAY);
    register(3, "closed", NOW - 31 * DAY);
    const activity = await stored();
    expect(activity.pullRequests?.complete).toBe(true);
    expect(activity.pullRequests?.pulls.map(({ number }) => number).sort()).toEqual([1, 2]);
    expect(JSON.stringify(activity)).not.toMatch(/dev@example|docs\/a|Change|"dev"/);
  });

  test("with more than are looked up, says they are not all", async () => {
    for (let number = 1; number <= MAX_LOOKED_UP_PULLS + 1; number++) {
      pulls.set(number, pullNode(number));
      register(number);
    }
    const { pullRequests } = await stored();
    expect(pullRequests?.pulls).toHaveLength(MAX_LOOKED_UP_PULLS);
    expect(pullRequests?.complete).toBe(false);
  });

  test("a refused first lookup stores nothing about them", async () => {
    register(1);
    failure = new Response("", { status: 403 });
    expect((await stored()).pullRequests).toBeUndefined();
  });

  describe("after a good lookup", () => {
    const AUTO_MERGE = "feature:auto-merge";
    const CI_REPAIR = "feature:ci-repair";
    const at = (day: number) => ({ ...fixture.target, now: NOW + day * DAY });
    const refresh = (day: number, signal = new AbortController().signal) =>
      refreshHostActivity(at(day), signal);
    const statuses = (day: number) =>
      Object.fromEntries(
        (readAdvisor(at(day), { all: true }).opportunities ?? []).map(({ key, status }) => [
          key,
          status,
        ]),
      );
    const OPEN = { [AUTO_MERGE]: "open", [CI_REPAIR]: "open" } as const;
    const RESOLVED = { [AUTO_MERGE]: "resolved", [CI_REPAIR]: "resolved" } as const;
    const fail = () => (failure = new Response("", { status: 502 }));

    /** 60 pull requests people merged; in 5 a person's commit got CI to pass. */
    beforeEach(async () => {
      for (let number = 1; number <= 60; number++) {
        const repaired = [
          commitNode(number, { statusCheckRollup: { state: "FAILURE" } }),
          commitNode(number + 500, { authoredDate: iso(3), committedDate: iso(3) }),
        ];
        const commits = number <= 5 ? repaired : [commitNode(number)];
        pulls.set(
          number,
          pullNode(number, {
            createdAt: iso(4),
            commits: { totalCount: commits.length, nodes: commits },
          }),
        );
        register(number, "closed");
        fixture.insert("runs", {
          origin: "task",
          status: "succeeded",
          started_at: NOW - 4 * DAY - 60_000,
          finished_at: NOW - 4 * DAY + 60_000,
          repo: "acme/web",
          pr_number: number,
          pr_url: `https://github.com/acme/web/pull/${number}`,
        });
      }
      await refresh(0);
      storeEvaluation(at(0));
      expect(statuses(0)).toEqual(OPEN);
    });

    test("failed ones keep the worker features until the history is 3 days old", async () => {
      fail();
      for (const day of [1, 2, 3]) {
        queries = [];
        await refresh(day);
        expect(queries.length).toBeGreaterThan(0);
        storeEvaluation(at(day));
        expect(statuses(day)).toEqual(OPEN);
        expect(openOpportunity(at(day), AUTO_MERGE)?.status).toBe("open");
      }
      // The failed lookups did not make the history any younger.
      expect(statuses(3 + 1 / DAY)).toEqual(RESOLVED);
      await refresh(4);
      expect(statuses(4)).toEqual(RESOLVED);
      failure = undefined;
      await refresh(5);
      expect(statuses(5)).toEqual(OPEN);
    });

    test("the worker features stay while the next one runs, and when it is aborted", async () => {
      const asked = Promise.withResolvers<void>();
      fetchSpy.mockImplementation((() => {
        asked.resolve();
        return new Promise(() => {});
      }) as unknown as typeof fetch);
      const stop = new AbortController();
      const running = refresh(1, stop.signal);
      await asked.promise;
      expect(statuses(1)).toEqual(OPEN);
      stop.abort();
      expect(await running).toBe(false);
      expect(statuses(1)).toEqual(OPEN);
      expect(statuses(3)).toEqual(OPEN);
      expect(statuses(3 + 1 / DAY)).toEqual(RESOLVED);
    });

    test("a changed remote loses the history, also when its first lookup fails", async () => {
      const path = join(fixture.workspaceDir, "workspace.toml");
      // The same repository to the checks, so only the stored history can differ.
      writeFileSync(path, readFileSync(path, "utf8").replace("web.git", "web"));
      fail();
      await refresh(0);
      expect(statuses(0)).toEqual(RESOLVED);
    });
  });
});

describe("finding reverts", () => {
  const target = (number: number) => ({
    number,
    title: `Change ${number}`,
    shas: [sha(number)],
    headlines: [`feat: change ${number}`],
  });
  const find = (message: string, extra: BranchCommit[] = []) => {
    const found = findReverted(
      [target(1), target(2)],
      [...extra, { sha: sha(99), message, pull: 50 }],
    );
    return found && [...found];
  };

  test.each<[string, string, number[] | null]>([
    ["git's own message", `Revert "x"\n\nThis reverts commit ${sha(1)}.`, [1]],
    ["GitHub's button", 'Revert "Anything" (#50)\n\nReverts acme/web#2', [2]],
    ["the title only", 'Revert "Change 1 (#1)" (#50)', [1]],
    ["a commit's headline", 'Revert "feat: change 2"', [2]],
    ["a conventional commit", "revert: take back #1", [1]],
    ["another pull request", 'Revert "Old (#7)"\n\nReverts acme/web#7', [7]],
    ["a revert that names nothing", "revert: the login change", null],
    ["the word in a sentence", "docs: how to revert a release", []],
    ["nothing", "feat: more", []],
  ])("%s", (_name, message, expected) => {
    expect(find(message)).toEqual(expected);
  });

  test("a pull request taking back its own commit is not reverted", () => {
    const own = { sha: sha(7), message: "wip", pull: 1 };
    expect(
      findReverted(
        [target(1)],
        [own, { sha: sha(8), message: `Reverts commit ${sha(7)}`, pull: 1 }],
      ),
    ).toEqual(new Set());
  });
});

test("docs and tests by their path", () => {
  for (const path of ["README.md", "docs/x.png", "src/a.test.ts", "tests/x.ts", "pkg/a_test.go"]) {
    expect([path, isDocsOrTestPath(path)]).toEqual([path, true]);
  }
  for (const path of ["src/a.ts", "package.json", "src/testing.ts", "src/latest.ts"]) {
    expect([path, isDocsOrTestPath(path)]).toEqual([path, false]);
  }
});
