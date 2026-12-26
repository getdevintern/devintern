import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { generateKeyPairSync } from "crypto";
import { tmpdir } from "os";
import { join } from "path";

import { readAdvisor, storeEvaluation } from "../src/lib/advisor/evaluate";
import { lookupHostActivity } from "../src/lib/advisor/host-lookup";
import { refreshHostActivity } from "../src/lib/advisor/host-refresh";
import { startAdvisor } from "../src/lib/advisor/scheduler";
import { packRepositories, setOpportunityStatus } from "../src/lib/advisor/opportunities";
import { runWorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import { AdvisorFixture, DAY, HOUR, NOW } from "./advisor-fixture";
import {
  COMMENT_TEXT,
  githubComment,
  githubPull,
  githubRepository,
  githubRun,
  gitlabComment,
  gitlabMergeRequest,
  gitlabPipeline,
  gitlabProject,
  times,
} from "./advisor-host-responses";

const RED = "pack:ci-red-fixer:web";
const FLAKY = "pack:flaky-test-finder:web";
const LESSONS = "pack:review-lessons:web";

/** Path below the repository → response; the first match answers. Anything else is a 404. */
type Routes = [RegExp, unknown][];

let bin: string;
let fixture: AdvisorFixture;
let routes: Routes;
let requests: string[];
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

const repoToml = (name: string, remote: string, env: string) =>
  `[[repos]]\nname = "${name}"\nremote = "${remote}"\n[repos.env]\nPATH = ${JSON.stringify(bin)}\n${env}\n`;
const github = (name = "web", env = 'GITHUB_TOKEN = "token"') =>
  repoToml(name, `https://github.com/acme/${name}.git`, env);
const gitlab = () =>
  repoToml(
    "web",
    "https://gitlab.com/acme/web.git",
    'GITLAB_CODE_HOST_TOKEN = "token"\nDEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true"',
  );
const useRepos = (...repos: string[]) => {
  fixture?.dispose();
  fixture = new AdvisorFixture(['[defaults]\ntracker = "markdown"\n', ...repos].join("\n"));
};
const putCli = (name: string, exitCode: number) => {
  writeFileSync(join(bin, name), `#!/bin/sh\nexit ${exitCode}\n`);
  chmodSync(join(bin, name), 0o755);
};

const answer = (url: string): Response => {
  const body = routes.find(([pattern]) => pattern.test(url))?.[1];
  if (body instanceof Response) return body.clone() as Response;
  if (body === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
  return Response.json(body);
};

const savedEnv = { ...process.env };
beforeEach(() => {
  setSystemTime(new Date(NOW));
  for (const key of ["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_APP_ID", "GITLAB_TOKEN"]) {
    delete process.env[key];
  }
  process.env.DEVINTERN_FETCH_MAX_RETRIES = "0";
  bin = mkdtempSync(join(tmpdir(), "advisor-bin-"));
  useRepos(github());
  routes = [];
  requests = [];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string) => {
    requests.push(String(input));
    return answer(String(input));
  }) as unknown as typeof fetch);
});
afterEach(() => {
  setSystemTime();
  fetchSpy.mockRestore();
  process.env = { ...savedEnv };
  fixture.dispose();
  rmSync(bin, { recursive: true, force: true });
});

const refresh = (now = NOW, signal = new AbortController().signal) =>
  refreshHostActivity({ ...fixture.target, now }, signal);
const read = (now = NOW, all = false) =>
  readAdvisor({ ...fixture.target, now }, { all }).opportunities ?? [];
const keys = (now?: number) => read(now).map(({ key }) => key);
/** One worker pass, a day after the last one. */
const pass = async (day: number) => {
  await refresh(NOW + day * DAY);
  storeEvaluation({ ...fixture.target, now: NOW + day * DAY });
};

const redRoutes = (failed: number): Routes => [
  [/\/acme\/web$/, githubRepository],
  [
    /runs\?branch=main&event=push&status=completed/,
    {
      workflow_runs: [
        ...times(failed, (i) => githubRun(i, i === 0 ? "timed_out" : "failure")),
        // Another workflow of a commit that already failed, and runs that say nothing.
        githubRun(0, "failure"),
        githubRun(0, "success"),
        githubRun(90, "cancelled"),
        githubRun(91, null),
        ...times(5, (i) => githubRun(10 + i, "success")),
      ],
    },
  ],
];

const flakyRoutes = (failedFirst: number, cancelledFirst = 0): Routes => [
  [
    /runs\?status=success/,
    {
      workflow_runs: [
        ...times(failedFirst + cancelledFirst, (i) => githubRun(i, "success", 2 + (i % 2))),
        ...times(8, (i) => githubRun(50 + i, "success")),
      ],
    },
  ],
  ...times(failedFirst + cancelledFirst, (i): Routes[number] => [
    new RegExp(`/runs/${51_866_000_000 + i}/attempts/1$`),
    githubRun(i, i < failedFirst ? "failure" : "cancelled"),
  ]),
];

const lessonRoutes = (comments: number): Routes => [
  [
    /\/pulls\?state=closed/,
    [githubPull(1, 2), githubPull(2, 27), githubPull(3, null), githubPull(4, 29)],
  ],
  [
    /\/pulls\/comments\?/,
    [
      ...times(comments, (i) => githubComment(1 + (i % 2))),
      ...times(9, () => githubComment(1, "coderabbitai[bot]")),
      githubComment(1, "reviewer", "Fixed.\n<!-- devintern:reply -->"),
      githubComment(3),
      githubComment(4),
      { ...githubComment(1), user: undefined, pull_request_url: undefined },
    ],
  ],
];

describe("GitHub", () => {
  test("ci-red-fixer needs three failed commits, not three failed runs", async () => {
    routes = redRoutes(2);
    await refresh();
    expect(keys()).toEqual([]);
    routes = redRoutes(3);
    await refresh(NOW + DAY);
    expect(read(NOW + DAY)).toMatchObject([
      {
        key: RED,
        status: "open",
        detail:
          "web has CI failures on 3 of the 8 most recent commits tested on its default branch.",
        action: { kind: "add_pack", packId: "ci-red-fixer" },
      },
    ]);
  });

  test("flaky-test-finder needs three runs whose first attempt failed", async () => {
    routes = flakyRoutes(2, 2);
    await refresh();
    expect(keys()).toEqual([]);
    routes = flakyRoutes(3, 1);
    await refresh(NOW + DAY);
    expect(read(NOW + DAY)).toMatchObject([
      {
        key: FLAKY,
        detail:
          "web has at least 3 CI runs from the last 14 days that failed and then passed when re-run on the same commit.",
      },
    ]);
  });

  test("more re-runs than are checked, without enough failures among those, tell nothing", async () => {
    routes = flakyRoutes(2, 6);
    const { activity } = await lookupHostActivity("https://github.com/acme/web", {
      GITHUB_TOKEN: "token",
    });
    expect(activity.passedOnRerun).toBeNull();
    expect(requests.filter((url) => url.includes("/attempts/"))).toHaveLength(5);
  });

  test("review-lessons counts people's comments on recently merged pull requests", async () => {
    routes = lessonRoutes(19);
    await refresh();
    expect(keys()).toEqual([]);
    routes = lessonRoutes(20);
    await refresh(NOW + DAY);
    expect(read(NOW + DAY)).toMatchObject([
      {
        key: LESSONS,
        detail:
          "web has at least 20 review comments from people on 2 pull requests merged in the last 28 days.",
      },
    ]);
    const stored = JSON.stringify(fixture.db.query("SELECT * FROM advisor_host_activity").all());
    expect(stored).not.toContain(COMMENT_TEXT);
    expect(stored).not.toContain("reviewer");
  });

  test("comments on one pull request only are not enough", async () => {
    routes = [
      [/\/pulls\?/, [githubPull(1, 2), githubPull(2, 2)]],
      [/\/pulls\/comments\?/, times(40, () => githubComment(1))],
    ];
    await refresh();
    expect(keys()).toEqual([]);
  });

  test("reads at most three pages, and gives up rather than guess", async () => {
    routes = [
      [/\/pulls\?/, [githubPull(1, 2), githubPull(2, 2)]],
      [/\/pulls\/comments\?/, times(100, () => githubComment(1, "coderabbitai[bot]"))],
    ];
    const { activity } = await lookupHostActivity("https://github.com/acme/web", {
      GITHUB_TOKEN: "token",
    });
    expect(activity.reviews).toBeNull();
    expect(requests.filter((url) => url.includes("/pulls/comments"))).toHaveLength(3);
  });
});

describe("GitLab", () => {
  beforeEach(() => useRepos(gitlab()));

  test("ci-red-fixer needs three failed pipelines; re-runs are never known", async () => {
    const pipelines = (failed: number): Routes => [
      [/\/projects\/acme%2Fweb$/, gitlabProject],
      [
        /\/pipelines\?ref=main&source=push/,
        [
          ...times(failed, (i) => gitlabPipeline(i, "failed")),
          gitlabPipeline(80, "canceled"),
          ...times(4, (i) => gitlabPipeline(10 + i, "success")),
        ],
      ],
    ];
    routes = pipelines(2);
    await refresh();
    expect(keys()).toEqual([]);
    routes = pipelines(3);
    await refresh(NOW + DAY);
    expect(read(NOW + DAY)).toMatchObject([
      { key: RED, requires: ["glab signed in on the worker host"] },
    ]);
    const [row] = fixture.db.query("SELECT activity FROM advisor_host_activity").all() as {
      activity: string;
    }[];
    expect(JSON.parse(row?.activity ?? "")).toMatchObject({ passedOnRerun: null });
  });

  test("review-lessons leaves out bots, general comments and unmerged requests", async () => {
    const reviews = (comments: number): Routes => [
      [/\/merge_requests\?state=merged/, [gitlabMergeRequest(1, 2), gitlabMergeRequest(2, 5)]],
      [
        /\/events\?action=commented/,
        [
          ...times(comments, (i) => gitlabComment(1 + (i % 2))),
          ...times(5, () => gitlabComment(1, { id: 8, username: "project_1_bot_ab12" })),
          ...times(5, () => gitlabComment(1, { id: 9, username: "GitLabDuo" })),
          ...times(5, () => gitlabComment(1, undefined, null)),
          gitlabComment(3),
        ],
      ],
      [/\/users\/7$/, { id: 7, username: "reviewer", bot: false }],
      [/\/users\/9$/, { id: 9, username: "GitLabDuo", bot: true }],
    ];
    routes = reviews(19);
    await refresh();
    expect(keys()).toEqual([]);
    expect(requests.filter((url) => url.includes("/users/"))).toHaveLength(2);
    routes = reviews(20);
    await refresh(NOW + DAY);
    expect(keys(NOW + DAY)).toEqual([LESSONS]);
  });
});

describe("unknown", () => {
  const failures: [string, () => void][] = [
    ["a failing host", () => (routes = [[/./, Response.json({ message: "x" }, { status: 502 })]])],
    ["a refused token", () => (routes = [[/./, Response.json({ message: "x" }, { status: 401 })]])],
    ["an unexpected body", () => (routes = [[/./, "<html>"]])],
    ["no network", () => fetchSpy.mockRejectedValue(new Error("fetch failed"))],
  ];
  test.each(failures)("%s keeps an open opportunity and makes no new one", async (_name, fail) => {
    routes = redRoutes(3);
    await pass(0);
    fail();
    // The last numbers count for 3 days; after that nothing can be told.
    await pass(1);
    await pass(4);
    expect(read(NOW + 4 * DAY, true)).toMatchObject([
      { key: RED, status: "open", firstSeenAt: NOW, lastSeenAt: NOW + DAY },
    ]);
    // Dismissing and reopening it works as well.
    const target = { ...fixture.target, now: NOW + 4 * DAY };
    expect(setOpportunityStatus(target, RED, { status: "dismissed" })).toMatchObject({ ok: true });
    expect(setOpportunityStatus(target, RED, { status: "open" })).toMatchObject({
      opportunity: { status: "open" },
    });
    // Numbers that say no resolve it.
    routes = redRoutes(0);
    fetchSpy.mockImplementation((async (input: string) =>
      answer(String(input))) as unknown as typeof fetch);
    await pass(5);
    expect(read(NOW + 5 * DAY, true)).toMatchObject([{ key: RED, status: "resolved" }]);
  });

  test("a pack kept while its host fails still comes before the checks and rules out quiet-repo", async () => {
    useRepos(github(), github("api"));
    routes = redRoutes(3);
    for (let day = -14; day < -4; day++) await pass(day);
    fixture.runs(5, { repo: "api", ago: DAY });
    routes = [[/./, Response.json({ message: "x" }, { status: 502 })]];
    // Until the last numbers are too old to count.
    for (let day = -4; day <= 0; day++) await pass(day);
    const checkout = join(fixture.workspaceDir, "worktrees", "web", "base");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "package.json"), '{"dependencies": {"@sentry/node": "9"}}');
    expect(keys()).toEqual([RED, "sentry-unmonitored:web"]);
    // Without the pack the repository counts as quiet.
    setOpportunityStatus(fixture.target, RED, { status: "dismissed" });
    expect(keys()).toEqual(["sentry-unmonitored:web", "quiet-repo:web"]);
  });

  test("without credentials or on an unsupported host nothing is asked", async () => {
    useRepos(github("web", ""), repoToml("b", "https://bitbucket.org/acme/b.git", ""));
    await refresh();
    expect(requests).toEqual([]);
    expect(keys()).toEqual([]);
  });

  test("numbers of a worker that stopped days ago no longer count", async () => {
    routes = redRoutes(3);
    await refresh();
    expect(keys(NOW + 2 * DAY)).toEqual([RED]);
    expect(keys(NOW + 4 * DAY)).toEqual([]);
  });

  test("a failed lookup does not make numbers younger, stored with or without their own time", async () => {
    for (const update of ["", "SET activity = json_remove(activity, '$.readAt')"]) {
      useRepos(github());
      routes = redRoutes(3);
      await refresh();
      if (update) fixture.db.run(`UPDATE advisor_host_activity ${update}`);
      routes = [[/./, Response.json({ message: "x" }, { status: 502 })]];
      await refresh(NOW + 2 * DAY);
      expect(keys(NOW + 3 * DAY)).toEqual([RED]);
      expect(keys(NOW + 3 * DAY + 1)).toEqual([]);
    }
  });

  test("a signed-in CLI stays known while the next lookup runs", async () => {
    putCli("gh", 0);
    routes = redRoutes(3);
    await refresh();
    const asked = Promise.withResolvers<void>();
    fetchSpy.mockImplementation((() => {
      asked.resolve();
      return new Promise(() => {});
    }) as unknown as typeof fetch);
    const stop = new AbortController();
    const running = refresh(NOW + DAY, stop.signal);
    await asked.promise;
    expect(read(NOW + DAY)).toMatchObject([{ key: RED }]);
    expect(read(NOW + DAY)[0]?.requires).toBeUndefined();
    stop.abort();
    await running;
    expect(read(NOW + DAY)[0]?.requires).toBeUndefined();
  });

  test("one unreadable signal does not cost the others", async () => {
    routes = lessonRoutes(20);
    await refresh();
    expect(keys()).toEqual([LESSONS]);
  });
});

describe("the worker's pass", () => {
  test("asks once a day per repository, and again for a changed remote", async () => {
    routes = redRoutes(3);
    expect(await refresh()).toBe(true);
    const first = requests.length;
    expect(first).toBeLessThanOrEqual(5);
    expect(await refresh(NOW + 23 * HOUR)).toBe(false);
    expect(requests).toHaveLength(first);
    writeFileSync(
      join(fixture.workspaceDir, "workspace.toml"),
      `[defaults]\ntracker = "markdown"\n${github().replace("acme/web", "acme/other")}`,
    );
    expect(keys()).toEqual([]);
    expect(await refresh(NOW + 23 * HOUR)).toBe(true);
    expect(requests.at(-1)).toContain("/repos/acme/other/");
  });

  test("manual_only repositories are not looked up", async () => {
    useRepos(github().replace("[repos.env]", "manual_only = true\n[repos.env]"));
    await refresh();
    expect(requests).toEqual([]);
  });

  test("a rate limit ends the requests to that host, and the others come first next time", async () => {
    useRepos(github("web"), github("api"));
    const limited = { message: "API rate limit exceeded for user ID 1." };
    routes = [[/./, Response.json(limited, { status: 403 })]];
    await refresh();
    expect(requests).toEqual(["https://api.github.com/repos/acme/web"]);
    requests = [];
    routes = [];
    await refresh(NOW + DAY);
    expect(requests[0]).toBe("https://api.github.com/repos/acme/api");
  });

  const appKey = () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    return Buffer.from(pem).toString("base64");
  };
  const gitlabPair = () => [gitlab(), gitlab().replaceAll("web", "api")];
  const hosts: [string, () => string[], string][] = [
    ["GitHub", () => [github("web"), github("api")], "/repos/acme/web"],
    [
      "a GitHub App",
      () => {
        const env = `GITHUB_APP_ID = "1"\nGITHUB_APP_PRIVATE_KEY_BASE64 = "${appKey()}"`;
        return [github("web", env), github("api", env)];
      },
      "/repos/acme/web/installation",
    ],
    ["GitLab", gitlabPair, "/projects/acme%2Fweb"],
  ];
  test.each(hosts)("a 429 of %s is not waited out", async (_name, repos, path) => {
    // As in production; a repeat would sleep for the Retry-After time.
    delete process.env.DEVINTERN_FETCH_MAX_RETRIES;
    useRepos(...repos());
    const headers = { "Retry-After": "60" };
    routes = [[/./, Response.json({ message: "slow down" }, { status: 429, headers })]];
    await refresh();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEndWith(path);
  });

  test("a lookup ends at its time limit", async () => {
    fetchSpy.mockImplementation((() => new Promise(() => {})) as unknown as typeof fetch);
    const env = { GITHUB_TOKEN: "token" };
    const result = await lookupHostActivity("https://github.com/acme/web", env, { timeoutMs: 20 });
    expect(result).toEqual({
      activity: { ci: null, passedOnRerun: null, reviews: null, cliReady: false },
      rateLimited: false,
    });
  });

  test("the code host is asked even when the findings cannot be stored", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    fixture.db.run("CREATE TABLE advisor_findings (unexpected TEXT)");
    routes = redRoutes(3);
    const stop = startAdvisor({ ...fixture.target, startupDelayMs: 1 });
    const stored = () => {
      const known = "SELECT 1 FROM sqlite_master WHERE name = 'advisor_opportunities'";
      if (!fixture.db.query(known).get()) return [];
      return fixture.db.query("SELECT key, status FROM advisor_opportunities").all();
    };
    try {
      for (let i = 0; i < 500 && stored().length === 0; i++) await Bun.sleep(5);
      expect(warn.mock.calls.flat().join()).toContain("evaluation failed");
      expect(stored()).toEqual([{ key: RED, status: "open" }]);
    } finally {
      stop();
      warn.mockRestore();
    }
  });

  test("findings are stored before a slow host answers, and stopping writes nothing more", async () => {
    setSystemTime();
    let release = (_response: Response) => {};
    fetchSpy.mockImplementation(((_url: string, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      requests.push("asked");
      return new Promise<Response>((resolve) => (release = resolve));
    }) as unknown as typeof fetch);
    mkdirSync(join(fixture.workspaceDir, "worktrees", "web", "base"), { recursive: true });
    writeFileSync(join(fixture.workspaceDir, "worktrees", "web", "base", "bun.lock"), "x\n");
    const { now: _now, ...target } = fixture.target;
    const stop = startAdvisor({ ...target, startupDelayMs: 1, intervalMs: 1 });
    try {
      const deadline = Date.now() + 5_000;
      while (requests.length === 0 && Date.now() < deadline) await Bun.sleep(2);
      const status = "SELECT status FROM advisor_opportunities";
      expect(fixture.db.query(status).all()).toEqual([{ status: "open" }]);
      expect(stop()).toBeUndefined();
      release(Response.json(githubRepository));
      await Bun.sleep(20);
      expect(requests).toEqual(["asked"]);
      const activity = "SELECT activity FROM advisor_host_activity";
      expect(fixture.db.query(activity).all()).toEqual([{ activity: null }]);
    } finally {
      stop();
    }
  });
});

test.each([
  ["signed in", 0, undefined],
  ["signed out", 1, ["gh signed in on the worker host"]],
  ["missing", null, ["gh signed in on the worker host"]],
])("requires with gh %s", async (_name, exitCode, requires) => {
  if (exitCode !== null) putCli("gh", exitCode);
  routes = redRoutes(3);
  await refresh();
  expect(read()[0]?.key).toBe(RED);
  expect(read()[0]?.requires).toEqual(requires);
  // The dashboard's add dialog names the same requirement as the opportunity.
  expect(packRepositories(fixture.target)?.[0]?.requires).toEqual(requires);
});

describe("requires on self-managed GitLab", () => {
  const settings = [
    "GITLAB_CODE_HOST_URL=https://git.example.com",
    "GITLAB_CODE_HOST_ALIASES=ssh.example.com",
    "GITLAB_CODE_HOST_TOKEN=token",
    "DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST=true",
  ].join("\n");
  const web = (remote: string, option = "") =>
    repoToml("web", remote, "").replace("[repos.env]", `${option}\n[repos.env]`);
  const https = "https://git.example.com/acme/web.git";
  const places: [string, string, () => string][] = [
    ["the workspace .env", ".env", () => web(https)],
    [
      "the workspace .env, with an SSH alias",
      ".env",
      () => web("git@ssh.example.com:acme/web.git"),
    ],
    ["the repository's env_file", "web.env", () => web(https, 'env_file = "web.env"')],
    [
      "the env_file of its team",
      "team.env",
      () =>
        `${web(https)}\n[[teams]]\nname = "core"\ntracker = "linear"\ntask_query = "x"\nrepo = "web"\nenv_file = "team.env"\n`,
    ],
  ];
  test.each(places)("set up in %s", async (_name, file, toml) => {
    useRepos(toml());
    writeFileSync(join(fixture.workspaceDir, file), `${settings}\n`);
    routes = [
      [/\/projects\/acme%2Fweb$/, gitlabProject],
      [/\/pipelines\?/, times(3, (i) => gitlabPipeline(i, "failed"))],
    ];
    await refresh();
    expect(requests[0]).toStartWith("https://git.example.com/api/v4/");
    expect(read()).toMatchObject([{ key: RED, requires: ["glab signed in on the worker host"] }]);
    putCli("glab", 0);
    await refresh(NOW + DAY);
    expect(read(NOW + DAY)[0]?.key).toBe(RED);
    expect(read(NOW + DAY)[0]?.requires).toBeUndefined();
  });
});

test("worker advise reads the stored numbers and makes no request", async () => {
  routes = redRoutes(3);
  await refresh();
  requests = [];
  let stdout = "";
  const io = { stdout: (text: string) => (stdout += text), stderr: () => {} };
  expect(runWorkerReadCommand("advise", ["--workspace", fixture.workspaceDir], io)).toBe(0);
  expect(stdout).toContain("💡 Get web's default branch green again when CI fails");
  expect(stdout).toContain("Add:  devintern automations add ci-red-fixer --repo web");
  expect(requests).toEqual([]);
});
