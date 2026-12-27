/**
 * The `feature:` opportunities: every threshold at and just below it, what
 * keeps auto-merge from being suggested, and the change each one makes.
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";

import { startDashboardServer } from "../src/dashboard-server";
import { setAdvisorStatus } from "../src/lib/advisor/change-status";
import { applyFeatureChange, featureChange } from "../src/lib/advisor/config-change";
import { readAdvisor, storeEvaluation } from "../src/lib/advisor/evaluate";
import { initHostSchema, writeHostActivity } from "../src/lib/advisor/host-store";
import type { CommitFacts, PullFacts } from "../src/lib/code-host/pull-facts";
import { ProposalStore } from "../src/lib/state/proposals";
import { WorkerState } from "../src/lib/state/worker-state";
import { runWorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import { AdvisorFixture, DAY, HOUR, NOW } from "./advisor-fixture";

const AUTO_MERGE = "feature:auto-merge";
const CI_REPAIR = "feature:ci-repair";
const PR_LIMIT = "feature:pr-limit:web";
const MINUTE = 60_000;

const remoteOf = (repo: string) => `https://github.com/acme/${repo}.git`;
const repoToml = (name: string, keys = "", remote = remoteOf(name)) =>
  `[[repos]]\nname = "${name}"\nremote = "${remote}"\n${keys}[repos.env]\nGITHUB_TOKEN = "token"\n`;
const toml = (workspace = "", repos = [repoToml("web")]) =>
  ['[defaults]\ntracker = "markdown"\n', `[workspace]\n${workspace}`, ...repos].join("\n");

let fixture: AdvisorFixture;
const useWorkspace = (text: string) => {
  fixture?.dispose();
  fixture = new AdvisorFixture(text);
  new WorkerState(fixture.dbPath).close();
  initHostSchema(fixture.db);
};
const configPath = () => join(fixture.workspaceDir, "workspace.toml");
const configure = (text: string) => writeFileSync(configPath(), text);

beforeEach(() => {
  setSystemTime(new Date(NOW));
  useWorkspace(toml());
});
afterEach(() => {
  setSystemTime();
  fixture.dispose();
});

const read = (all = false, now = NOW) =>
  readAdvisor({ ...fixture.target, now }, { all }).opportunities ?? [];
const keys = (now = NOW) => read(false, now).map(({ key }) => key);
const found = (key: string, all = false) => read(all).find((item) => item.key === key);

interface SeedPull extends Partial<PullFacts> {
  repo?: string;
  /** Leave out the run that opened it. */
  noRun?: boolean;
}

/** Register a pull request with the 60 second run that opened it, and return its facts. */
function pull(number: number, { repo = "web", noRun, ...facts }: SeedPull = {}): PullFacts {
  const mergedAt = facts.mergedAt === undefined ? NOW - 5 * DAY : facts.mergedAt;
  const start = (facts.readyAt ?? (mergedAt ?? NOW - 5 * DAY) - 2 * DAY) - MINUTE;
  const slug = `acme/${repo}`;
  const url = `https://github.com/${slug}/pull/${number}`;
  fixture.insert("agent_prs", {
    provider: "github",
    instance_url: "https://github.com",
    project_path: slug,
    change_number: number,
    web_url: url,
    repo: slug,
    pr_number: number,
    state: mergedAt === null ? "open" : "closed",
    close_reason: mergedAt === null ? null : "merged",
    host_merged_at: mergedAt,
    created_at: start + MINUTE,
    updated_at: mergedAt ?? start + MINUTE,
  });
  if (!noRun) {
    fixture.insert("runs", {
      origin: "task",
      status: "succeeded",
      started_at: start,
      finished_at: start + MINUTE,
      repo: slug,
      pr_number: number,
      pr_url: url,
    });
  }
  return {
    number,
    readyAt: start + MINUTE,
    mergedAt,
    mergedByPerson: true,
    changesRequested: false,
    rewritten: false,
    hasChecks: true,
    reverted: false,
    docsOrTestsOnly: false,
    commits: [commit(start + 30_000)],
    ...facts,
  };
}

const commit = (at: number, facts: Partial<CommitFacts> = {}): CommitFacts => ({
  authoredAt: at,
  committedAt: at,
  byUser: true,
  likeFirst: true,
  isMerge: false,
  ci: "passed",
  ...facts,
});

function lookedUp(pulls: PullFacts[], { repo = "web", complete = true, at = NOW } = {}): void {
  writeHostActivity(fixture.db, { name: repo, remote: remoteOf(repo) }, at, {
    ci: null,
    passedOnRerun: null,
    reviews: null,
    cliReady: true,
    pullRequests: { pulls, complete },
  });
}

const many = (count: number, seed: (index: number) => SeedPull = () => ({}), from = 1) =>
  Array.from({ length: count }, (_, index) => pull(from + index, seed(index)));

describe("feature:auto-merge", () => {
  test("names the evidence, every repository, the effect and exactly three settings", () => {
    useWorkspace(toml("", [repoToml("web"), repoToml("api")]));
    lookedUp(many(15, (i) => ({ docsOrTestsOnly: i < 4 })));
    lookedUp(
      many(16, (i) => ({ repo: "api", changesRequested: i === 0 })),
      { repo: "api" },
    );
    const opportunity = found(AUTO_MERGE);
    expect(opportunity).toMatchObject({
      status: "open",
      action: {
        kind: "config_change",
        section: "[workspace]",
        lines: [
          "auto_merge = true",
          'auto_merge_policy = "strict"',
          "auto_merge_require_checks = true",
        ],
        repos: ["web", "api"],
      },
      docsPath: "/docs/code/pr-follow-up#auto-merging-safe-prs",
    });
    for (const text of [
      "web: people merged 15 of DevIntern's pull requests, 15 of them without",
      "api: people merged 16 of DevIntern's pull requests, 15 of them without",
      "after a median wait of 2 days",
      "None was reverted.",
      "4 of the 31 changed only docs or tests and waited 2 days (median).",
      "uses tokens",
    ]) {
      expect(opportunity?.detail).toContain(text);
    }
    expect(readAdvisor(fixture.target).findings).toEqual([]);
  });

  test("needs 15 pull requests merged by people within 30 days", () => {
    const pulls = many(15);
    lookedUp(pulls.slice(1));
    expect(keys()).toEqual([]);
    lookedUp(pulls);
    expect(keys()).toEqual([AUTO_MERGE]);
    for (const other of [
      { mergedByPerson: false },
      { mergedAt: null },
      { mergedAt: NOW - 30 * DAY - 1 },
    ]) {
      lookedUp([{ ...pulls[0]!, ...other }, ...pulls.slice(1)]);
      expect(keys()).toEqual([]);
    }
    lookedUp([{ ...pulls[0]!, mergedAt: NOW - 30 * DAY }, ...pulls.slice(1)]);
    expect(keys()).toEqual([AUTO_MERGE]);
  });

  test("a merge by the worker's own auto-merge is not one by a person", () => {
    lookedUp(many(15));
    fixture.run({ origin: "auto_merge", repo: "acme/web", pr_number: 1 });
    expect(keys()).toEqual([]);
  });

  test("needs 90% without requested changes or commits by a person", () => {
    const pulls = many(20);
    const touch = (count: number, change: (own: PullFacts) => Partial<PullFacts>) =>
      lookedUp(pulls.map((own, i) => (i < count ? { ...own, ...change(own) } : own)));
    const later = (own: PullFacts, facts: Partial<CommitFacts> = {}) => ({
      commits: [...(own.commits ?? []), commit(own.readyAt + HOUR, facts)],
    });
    const ways: ((own: PullFacts) => Partial<PullFacts>)[] = [
      () => ({ changesRequested: true }),
      // The worker often commits as the very person who reviews: the time tells.
      (own) => later(own),
      (own) => ({
        commits: [...(own.commits ?? []), commit(own.readyAt - 1000, { likeFirst: false })],
      }),
      // What cannot be told does not count as untouched.
      () => ({ rewritten: true }),
      () => ({ commits: null }),
      () => ({ commits: [] }),
    ];
    for (const way of ways) {
      touch(2, way);
      expect(keys()).toEqual([AUTO_MERGE]);
      touch(3, way);
      expect(keys()).toEqual([]);
    }
  });

  test("a commit made in a later run of the worker is the worker's", () => {
    const pulls = many(15).map((own) => ({
      ...own,
      commits: [...(own.commits ?? []), commit(own.readyAt + HOUR)],
    }));
    lookedUp(pulls);
    expect(keys()).toEqual([]);
    for (const own of pulls) {
      fixture.insert("runs", {
        origin: "pr_mention",
        status: "succeeded",
        started_at: own.readyAt + HOUR - MINUTE,
        finished_at: own.readyAt + HOUR + MINUTE,
        repo: "acme/web",
        pr_number: own.number,
      });
    }
    expect(keys()).toEqual([AUTO_MERGE]);
  });

  test("without the runs that made the commits, nobody can tell whose they are", () => {
    lookedUp(many(15, () => ({ noRun: true })));
    expect(keys()).toEqual([]);
  });

  test("needs a median wait of a day from ready to merged", () => {
    const waiting = (wait: number) =>
      many(15, (i) => ({ mergedAt: NOW - DAY, readyAt: NOW - DAY - (i < 8 ? wait : 9 * DAY) }));
    lookedUp(waiting(DAY - 1));
    // Eight of fifteen decide the median.
    expect(keys()).toEqual([]);
    useWorkspace(toml());
    lookedUp(waiting(DAY));
    expect(found(AUTO_MERGE)?.detail).toContain("median wait of 1 day.");
  });

  test("absent with one reverted pull request, or when a revert cannot be ruled out", () => {
    const pulls = many(30);
    for (const reverted of [true, null]) {
      lookedUp([{ ...pulls[0]!, reverted }, ...pulls.slice(1)]);
      expect(keys()).toEqual([]);
    }
  });

  test("absent when CI reported no check on a pull request", () => {
    const pulls = many(30);
    lookedUp([{ ...pulls[0]!, hasChecks: false }, ...pulls.slice(1)]);
    expect(keys()).toEqual([]);
  });

  test("absent with a second repository without CI, or without pull requests", () => {
    useWorkspace(toml("", [repoToml("web"), repoToml("api")]));
    lookedUp(many(15));
    expect(keys()).toEqual([]);
    lookedUp([], { repo: "api" });
    expect(keys()).toEqual([]);
    const api = many(15, () => ({ repo: "api" }));
    lookedUp(
      api.map((own) => ({ ...own, hasChecks: false })),
      { repo: "api" },
    );
    expect(keys()).toEqual([]);
    lookedUp(api, { repo: "api" });
    expect(keys()).toEqual([AUTO_MERGE]);
  });

  test("absent when a repository on another code host is affected", () => {
    const gitlab = repoToml("api", "", "https://gitlab.com/acme/api.git");
    lookedUp(many(15));
    configure(toml("", [repoToml("web"), gitlab]));
    expect(keys()).toEqual([]);
    // The worker does not touch a manual_only repository.
    configure(toml("", [repoToml("web"), gitlab.replace("[repos.env]", "manual_only = true\n$&")]));
    expect(keys()).toEqual([AUTO_MERGE]);
  });

  test("absent with missing, partial or old data", () => {
    expect(keys()).toEqual([]);
    const pulls = many(15);
    lookedUp(pulls, { complete: false });
    expect(keys()).toEqual([]);
    lookedUp(pulls, { at: NOW - 3 * DAY - 1 });
    expect(keys()).toEqual([]);
    writeHostActivity(fixture.db, { name: "web", remote: remoteOf("web") }, NOW, {
      ci: null,
      passedOnRerun: null,
      reviews: null,
      cliReady: true,
    });
    expect(keys()).toEqual([]);
  });

  test("leaves the docs sentence out when the changed files of one are unknown", () => {
    lookedUp(many(15, (i) => ({ docsOrTestsOnly: i === 0 ? null : true })));
    expect(found(AUTO_MERGE)?.detail).not.toContain("docs or tests and");
  });

  test.each([
    ["auto-merge is on", "auto_merge = true\n", ""],
    ["and with a looser policy", 'auto_merge = true\nauto_merge_policy = "relaxed"\n', ""],
    ["a looser policy", 'auto_merge_policy = "standard"\n', ""],
    ["checks not required", "auto_merge_require_checks = false\n", ""],
    ["safe paths", 'auto_merge_safe_paths = ["docs/**"]\n', ""],
    ["no agent review", "auto_merge_review = false\n", ""],
    ["a repository's looser policy", "", 'auto_merge_policy = "relaxed"\n'],
    ["a repository not requiring checks", "", "auto_merge_require_checks = false\n"],
    ["a repository's safe paths", "", 'auto_merge_safe_paths = ["docs/**"]\n'],
    ["teammates' pull requests", "", "auto_merge_team_prs = true\n"],
    ["automations only", 'mode = "automations_only"\n', ""],
  ])("absent: %s", (_name, workspace, repo) => {
    lookedUp(many(15));
    configure(
      toml(workspace, [
        repoToml("web", repo).replace("[repos.env]", '[repos.env]\nAGENT_SANDBOX = "native"'),
      ]),
    );
    expect(read(true)).toEqual([]);
  });

  test("keys that are as strict or stricter do not matter", () => {
    lookedUp(many(15));
    configure(
      toml(
        'auto_merge = false\nauto_merge_policy = "strict"\nauto_merge_deny_paths = ["src/**"]\nauto_merge_review_paths = ["docs/**"]\n',
        [repoToml("web", "auto_merge_require_checks = true\n")],
      ),
    );
    expect(keys()).toEqual([AUTO_MERGE]);
  });
});

describe("feature:ci-repair", () => {
  /** Failed in its run, then passed with a commit an hour later. */
  const repaired = (number: number, facts: Partial<CommitFacts> = {}, seed: SeedPull = {}) => {
    const own = pull(number, seed);
    const first = own.commits![0]!;
    return {
      ...own,
      commits: [{ ...first, ci: "failed" as const }, commit(own.readyAt + HOUR, facts)],
    };
  };

  test("needs 5 pull requests that failed and passed after a person's commit", () => {
    useWorkspace(toml("", [repoToml("web"), repoToml("api")]));
    lookedUp([1, 2, 3, 4].map((n) => repaired(n)));
    expect(keys()).toEqual([]);
    lookedUp([repaired(9, {}, { repo: "api", mergedAt: null })], { repo: "api" });
    const opportunity = found(CI_REPAIR);
    expect(opportunity).toMatchObject({
      action: {
        section: "[workspace]",
        lines: ["ci_failure_fix = true"],
        repos: ["web", "api"],
      },
    });
    expect(opportunity?.detail).toContain("5 of DevIntern's pull requests failed CI");
    expect(opportunity?.detail).toContain("(web: 4, api: 1)");
    expect(opportunity?.detail).toContain("Each repair uses tokens and may push commits.");
    configure(toml("ci_failure_fix = true\n", [repoToml("web"), repoToml("api")]));
    expect(keys()).toEqual([]);
  });

  test.each<[string, (own: PullFacts) => PullFacts]>([
    ["a bot's commit", (own) => withLast(own, { byUser: false })],
    ["a merge of the base branch", (own) => withLast(own, { isMerge: true })],
    ["still failing", (own) => withLast(own, { ci: "failed" })],
    ["no result yet", (own) => withLast(own, { ci: null })],
    ["a rewritten branch", (own) => ({ ...own, rewritten: true })],
    ["too many commits", (own) => ({ ...own, commits: null })],
    [
      "the worker repaired it, and a person committed later",
      (own) => ({
        ...own,
        commits: [
          own.commits![0]!,
          commit(own.commits![0]!.committedAt + 1000),
          commit(own.readyAt + HOUR),
        ],
      }),
    ],
    [
      "failed before the window",
      (own) => ({
        ...own,
        commits: [
          { ...own.commits![0]!, committedAt: NOW - 30 * DAY - 1 },
          ...own.commits!.slice(1),
        ],
      }),
    ],
  ])("does not count: %s", (_name, change) => {
    const pulls = [1, 2, 3, 4, 5].map((n) => repaired(n));
    lookedUp(pulls);
    expect(keys()).toEqual([CI_REPAIR]);
    lookedUp([change(pulls[0]!), ...pulls.slice(1)]);
    expect(keys()).toEqual([]);
  });
  const withLast = (own: PullFacts, facts: Partial<CommitFacts>): PullFacts => ({
    ...own,
    commits: [own.commits![0]!, { ...own.commits![1]!, ...facts }],
  });

  test("a commit during a run, or without a record of the runs, is not a person's", () => {
    const pulls = [1, 2, 3, 4].map((n) => repaired(n));
    lookedUp([...pulls, repaired(5, {}, { noRun: true })]);
    expect(keys()).toEqual([]);
    const fifth = repaired(6);
    lookedUp([...pulls, fifth]);
    expect(keys()).toEqual([CI_REPAIR]);
    // One that never finished may have gone on until now.
    fixture.insert("runs", {
      origin: "pr_mention",
      status: "in_progress",
      started_at: fifth.readyAt + MINUTE,
      repo: "acme/web",
      pr_number: 6,
    });
    expect(keys()).toEqual([]);
  });
});

describe("feature:pr-limit", () => {
  const open = (count: number, from = 1) =>
    many(count, () => ({ mergedAt: null, readyAt: NOW - 3 * DAY }), from);

  test("needs 10 open pull requests", () => {
    open(9);
    expect(keys()).toEqual([]);
    open(1, 50);
    expect(found(PR_LIMIT)).toMatchObject({
      repo: "web",
      detail:
        "web has 10 open pull requests from DevIntern. In the last 30 days 10 were opened and 0 merged or closed. " +
        "With a limit of 10, new work there pauses while 10 or more are open, so it would pause now until reviews catch up.",
      action: { section: '[[repos]] "web"', lines: ["max_open_prs = 10"], repos: ["web"] },
    });
  });

  test("needs more opened than merged or closed in 30 days", () => {
    // Opened before the window: ten still open, some closed within it.
    many(9, () => ({ mergedAt: null, readyAt: NOW - 40 * DAY }));
    open(1, 20);
    expect(keys()).toEqual([PR_LIMIT]);
    many(1, () => ({ mergedAt: NOW - DAY, readyAt: NOW - 40 * DAY }), 30);
    expect(keys()).toEqual([]);
    open(1, 40);
    expect(keys()).toEqual([PR_LIMIT]);
  });

  test("needs at least 10% more opened than merged or closed", () => {
    many(100, () => ({ mergedAt: NOW - DAY, readyAt: NOW - 40 * DAY }));
    open(109, 200);
    expect(keys()).toEqual([]);
    open(1, 400);
    expect(keys()).toEqual([PR_LIMIT]);
  });

  test("absent while any limit is set, 0 included, or one could not be enforced", () => {
    open(12);
    for (const limit of ["max_open_prs = 20\n", "max_open_prs = 0\n"]) {
      configure(toml("", [repoToml("web", limit)]));
      expect(keys()).toEqual([]);
      configure(toml().replace("[defaults]\n", `[defaults]\n${limit}`));
      expect(keys()).toEqual([]);
    }
    configure(toml("", [repoToml("web").replace(/GITHUB_TOKEN.*\n/, "")]));
    const saved = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    expect(keys()).toEqual([]);
    if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
  });
});

test("worker advise prints the lines to add and applies nothing", async () => {
  lookedUp(many(15));
  const before = readFileSync(configPath(), "utf8");
  let stdout = "";
  const code = await runWorkerReadCommand("advise", ["--workspace", fixture.workspaceDir], {
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  });
  expect(code).toBe(0);
  expect(stdout).toContain(
    "   Affects: web\n   Set in workspace.toml, under [workspace]:\n     auto_merge = true\n" +
      '     auto_merge_policy = "strict"\n     auto_merge_require_checks = true\n',
  );
  expect(readFileSync(configPath(), "utf8")).toBe(before);
});

test("the daily pass changes nothing, even with auto_apply", () => {
  configure(`${toml()}\n[assistant]\nauto_apply = true\n`);
  lookedUp(many(15));
  const before = readFileSync(configPath(), "utf8");
  storeEvaluation({ ...fixture.target, now: NOW });
  expect(keys()).toEqual([AUTO_MERGE]);
  expect(readFileSync(configPath(), "utf8")).toBe(before);
  const store = new ProposalStore(fixture.dbPath);
  expect(store.list()).toEqual([]);
  store.close();
});

test("a dismissed one stays away", () => {
  lookedUp(many(15));
  setAdvisorStatus(fixture.target, AUTO_MERGE, { status: "dismissed" });
  storeEvaluation({ ...fixture.target, now: NOW + DAY });
  expect(keys()).toEqual([]);
  expect(found(AUTO_MERGE, true)?.status).toBe("dismissed");
});

describe("the change", () => {
  const change = (text: string, key = AUTO_MERGE) => applyFeatureChange(text, featureChange(key)!);

  test("auto-merge can only be these three lines", () => {
    const three = [
      "auto_merge = true",
      'auto_merge_policy = "strict"',
      "auto_merge_require_checks = true",
    ];
    for (const text of [
      toml(),
      '[defaults]\ntracker = "markdown"\n',
      "[workspace]\n# auto_merge = true  # an example\nworktrees_ttl_days = 3 # keep\n\n# About the repo\n[[repos]]\nname = 'a'",
      "[workspace] # mine\r\nauto_merge = false # off\r\n",
    ]) {
      const after = change(text)!;
      const lines = (from: string) => from.split(/\r?\n/).filter((line) => line.trim() !== "");
      const added = lines(after).filter((line) => !lines(text).includes(line));
      expect(added.map((line) => line.replace(/\s+# off$/, ""))).toEqual(
        text.includes("[workspace]") ? three : ["[workspace]", ...three],
      );
      const removed = lines(text).filter((line) => !lines(after).includes(line));
      expect(removed).toEqual(text.includes("false") ? ["auto_merge = false # off"] : []);
    }
    expect(featureChange(AUTO_MERGE)?.settings.map(([key, value]) => `${key} = ${value}`)).toEqual(
      three,
    );
  });

  test("a repository's key goes into its own entry", () => {
    const text =
      '[[repos]]\nname = "api"\n[repos.env]\nA = "1"\n\n[[repos]]\nremote = "x" # here\nname = "web"\n\n# next\n[repos.env]\nB = "2"\n';
    expect(change(text, PR_LIMIT)).toBe(
      text.replace('name = "web"\n', 'name = "web"\nmax_open_prs = 10\n'),
    );
    expect(change(text, "feature:pr-limit:gone")).toBeNull();
  });

  test("refuses a notation it cannot edit instead of guessing", () => {
    expect(change("workspace = { worktrees_ttl_days = 3 }\n")).toBeNull();
    expect(change('[defaults]\ntask_query = """\n[workspace]\n"""\n[workspace]\n')).toBeNull();
    expect(featureChange("pack:docs-drift:web")).toBeNull();
    expect(featureChange("feature:other")).toBeNull();
  });
});

describe("enabling over HTTP", () => {
  let server: ReturnType<typeof startDashboardServer>;
  beforeEach(() => {
    server = startDashboardServer({
      port: 0,
      dbPath: fixture.dbPath,
      queueDbPath: fixture.dbPath,
      workspaceDir: fixture.workspaceDir,
      tailscaleAutodetect: false,
    });
  });
  afterEach(() => server.stop(true));

  const path = (key: string, action: string) =>
    `http://127.0.0.1:${server.port}/api/advisor/opportunities/${encodeURIComponent(key)}/${action}`;
  type Body = { error?: string; diff: string; baseHash: string; repos: string[] };
  const preview = async (key = AUTO_MERGE) => {
    const response = await fetch(path(key, "change"));
    return { status: response.status, body: (await response.json()) as Body };
  };
  const enable = async (body: unknown, key = AUTO_MERGE) => {
    const response = await fetch(path(key, "enable"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: `http://127.0.0.1:${server.port}`,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  };

  test("shows the diff, writes exactly that, records who did it, and resolves", async () => {
    lookedUp(many(15));
    configure(toml("# Mine\nworktrees_ttl_days = 3 # keep\nauto_merge = false\n\n# Repos\n"));
    const before = readFileSync(configPath(), "utf8");
    const { status, body } = await preview();
    expect(status).toBe(200);
    expect(body.repos).toEqual(["web"]);
    const changed = body.diff.split("\n").filter((line) => /^[+-](?![+-])/.test(line));
    expect(changed).toEqual([
      "-auto_merge = false",
      "+auto_merge = true",
      '+auto_merge_policy = "strict"',
      "+auto_merge_require_checks = true",
    ]);
    expect(await enable({ baseHash: body.baseHash })).toMatchObject({
      status: 200,
      body: { key: AUTO_MERGE, reload: "no_worker" },
    });
    expect(readFileSync(configPath(), "utf8")).toBe(
      before.replace(
        "auto_merge = false\n",
        'auto_merge = true\nauto_merge_policy = "strict"\nauto_merge_require_checks = true\n',
      ),
    );
    expect(found(AUTO_MERGE, true)?.status).toBe("resolved");
    const store = new ProposalStore(fixture.dbPath);
    expect(store.list()).toMatchObject([
      { kind: "workspace_config", status: "applied", actor: "dashboard:local" },
    ]);
    store.close();
    expect((await enable({ baseHash: body.baseHash })).status).toBe(409);
  });

  test("evaluates the conditions again and refuses anything but the hash", async () => {
    const pulls = many(15);
    lookedUp(pulls);
    const { baseHash } = (await preview()).body;
    const before = readFileSync(configPath(), "utf8");
    for (const body of [
      {},
      { baseHash, toml: "x" },
      { baseHash, lines: ["auto_merge_policy = 'relaxed'"] },
      { baseHash: "x" },
    ]) {
      expect((await enable(body)).status).toBe(400);
    }
    expect((await enable({ baseHash }, "pack:docs-drift:web")).status).toBe(404);
    expect((await enable({ baseHash }, CI_REPAIR)).status).toBe(409);
    lookedUp([{ ...pulls[0]!, reverted: true }, ...pulls.slice(1)]);
    expect((await enable({ baseHash })).status).toBe(409);
    expect((await preview()).status).toBe(409);
    lookedUp(pulls);
    configure(`${before}# edited meanwhile\n`);
    expect(await enable({ baseHash })).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("workspace.toml changed since") },
    });
    expect(readFileSync(configPath(), "utf8")).toBe(`${before}# edited meanwhile\n`);
    const store = new ProposalStore(fixture.dbPath);
    expect(store.list()).toEqual([]);
    store.close();
  });
});
