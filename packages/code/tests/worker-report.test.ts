/** `devintern worker report`: rows, periods, titles from the code host, and what a client must not see. */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { readChangeTexts } from "../src/lib/code-host/change-texts";
import { buildPrBody } from "../src/lib/code-host/pr-body";
import type { ChangeRequestIdentity } from "../src/lib/code-host/provider";
import { backfillAgentPrCloseReasons } from "../src/lib/review/agent-pr-reconciler";
import { RunStore } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { runWorkerReport } from "../src/lib/worker/report-command";
import { workspaceDbPath } from "../src/lib/workspace/paths";

const GITHUB = { provider: "github", instanceUrl: "https://github.com" } as const;
const SECRET = "Rotate the leaked signing key";
const NOW = "2026-12-20T12:00:00Z";

const TOML = `
[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "git@github.com:Acme/storefront.git"
[repos.env]
GITHUB_TOKEN = "ghp_web"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"
[repos.env]
GITHUB_TOKEN = "ghp_api"
`;

interface HostPull {
  title: string;
  body?: string;
}

interface SeedPr {
  number: number;
  project?: string;
  taskKey?: string;
  ticketUrl?: string;
  opened?: string;
  merged?: string;
  closed?: string;
  /** Closed without a recorded reason. */
  gone?: string;
}

describe("worker report", () => {
  let dir: string;
  let requests: { url: string; auth: string | null }[];
  let respond: (url: string, body: string) => Response | Promise<Response>;
  let fetchSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "worker-report-"));
    mkdirSync(join(dir, "state"));
    writeFileSync(join(dir, "workspace.toml"), TOML);
    new WorkerState(workspaceDbPath(dir)).close();
    setSystemTime(new Date(NOW));
    requests = [];
    respond = () => new Response("unexpected request", { status: 500 });
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      requests.push({ url, auth: headers.get("authorization") ?? headers.get("private-token") });
      return respond(url, String(init?.body ?? ""));
    }) as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    setSystemTime();
    rmSync(dir, { recursive: true, force: true });
  });

  function seed(prs: SeedPr[], host: Partial<ChangeRequestIdentity> = GITHUB): void {
    const state = new WorkerState(workspaceDbPath(dir));
    const db = new Database(workspaceDbPath(dir));
    for (const pr of prs) {
      const projectPath = pr.project ?? "acme/storefront";
      const identity = {
        ...GITHUB,
        ...host,
        projectPath,
        number: pr.number,
        webUrl: `${host.instanceUrl}/${projectPath}/pull/${pr.number}`,
      };
      state.recordAgentChangeRequest(identity, { taskKey: pr.taskKey, ticketUrl: pr.ticketUrl });
      const set = (column: string, time: string) =>
        db.run(`UPDATE agent_prs SET ${column} = ? WHERE web_url = ?`, [
          Date.parse(time),
          identity.webUrl,
        ]);
      if (pr.merged) {
        state.markAgentChangeRequestClosed(identity, "merged", { mergedAt: Date.parse(pr.merged) });
      }
      if (pr.closed) state.markAgentChangeRequestClosed(identity, "closed");
      if (pr.gone) state.markAgentChangeRequestClosed(identity);
      set("created_at", pr.opened ?? "2026-12-01T12:00:00Z");
      const closed = pr.closed ?? pr.gone;
      if (closed) set("updated_at", closed);
    }
    db.close();
    state.close();
  }

  /** Answer GraphQL title queries; a number without an entry comes back as null. */
  function gitHubHas(pulls: Record<number, HostPull>): void {
    respond = (_url, body) => {
      const { query } = JSON.parse(body) as { query: string };
      const numbers = [...query.matchAll(/pullRequest\(number: (\d+)\)/g)].map((m) => Number(m[1]));
      const repository = Object.fromEntries(
        numbers.map((n) => [`p${n}`, pulls[n] ? { body: "", ...pulls[n] } : null]),
      );
      const missing = numbers.some((n) => !pulls[n]);
      return Response.json({
        data: { repository },
        ...(missing ? { errors: [{ type: "NOT_FOUND" }] } : {}),
      });
    };
  }

  async function run(...args: string[]) {
    let stdout = "";
    let stderr = "";
    const code = await runWorkerReport([...args, "--workspace", dir], {
      stdout: (text) => (stdout += text),
      stderr: (text) => (stderr += text),
    });
    return { code, stdout, stderr };
  }

  const december = ["--repo", "web", "--month", "2026-12", "--tz", "Europe/Berlin"];

  test("prints the chosen repository's PRs by section, oldest first, with host titles", async () => {
    seed([
      { number: 9, merged: "2026-12-09T10:00:00Z", taskKey: "WEB-11" },
      {
        number: 4,
        merged: "2026-12-03T10:00:00Z",
        taskKey: "WEB-118",
        ticketUrl: "https://acme.atlassian.net/browse/WEB-118",
      },
      { number: 10, merged: "2026-12-10T10:00:00Z", taskKey: "WEB-118" },
      { number: 5, opened: "2025-12-30T10:00:00Z", taskKey: "local-tidy-up" },
      { number: 6, closed: "2026-12-08T10:00:00Z" },
      { number: 7, closed: "2026-11-08T10:00:00Z" },
      { number: 8, merged: "2026-11-08T10:00:00Z" },
      { number: 4, project: "acme/api", merged: "2026-12-04T10:00:00Z" },
    ]);
    gitHubHas({
      4: {
        title: "[WEB-118] Show the | total\n in `EUR`",
        body: "Task WEB-118: Show the total",
      },
      5: { title: "[local-tidy-up] Tidy up", body: "Task local-tidy-up" },
      6: { title: "Try \u200Bthings" },
      // Names another ticket, not WEB-11.
      9: { title: "Follow-up to WEB-118" },
      10: { title: "[WEB-118] More", body: "" },
    });
    const { code, stdout, stderr } = await run(...december);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toBe(
      `# web: delivered in December 2026

3 pull requests merged, for 1 ticket. 1 is waiting for review. 1 was closed without merging.

## Merged

| Date | Change | Ticket | Pull request |
| --- | --- | --- | --- |
| Dec 3 | Show the \\| total in \\\`EUR\\\` | [WEB-118](https://acme.atlassian.net/browse/WEB-118) | [#4](https://github.com/acme/storefront/pull/4) |
| Dec 9 | Follow-up to WEB-118 |  | [#9](https://github.com/acme/storefront/pull/9) |
| Dec 10 | More | WEB-118 | [#10](https://github.com/acme/storefront/pull/10) |

## Waiting for review

| Opened | Change | Ticket | Pull request |
| --- | --- | --- | --- |
| Dec 30, 2025 | Tidy up |  | [#5](https://github.com/acme/storefront/pull/5) |

## Closed without merging

| Closed | Change | Ticket | Pull request |
| --- | --- | --- | --- |
| Dec 8 | Try things |  | [#6](https://github.com/acme/storefront/pull/6) |

Pull requests opened by DevIntern in Acme/storefront, Dec 1 to Dec 31, 2026 (Europe/Berlin).
`,
    );
    // One batch, with the token of the chosen repository.
    expect(requests).toEqual([{ url: "https://api.github.com/graphql", auth: "Bearer ghp_web" }]);
  });

  test("a month's last evening belongs to different months in different zones", async () => {
    // 23:30 on November 30 in Berlin, already December in Tokyo.
    seed([{ number: 1, merged: "2026-11-30T22:30:00Z" }]);
    const merged = async (month: string, tz: string) => {
      const args = ["--repo", "web", "--month", month, "--tz", tz, "--offline", "--json"];
      return JSON.parse((await run(...args)).stdout).merged.map(
        (row: { date: string }) => row.date,
      );
    };
    expect(await merged("2026-11", "Europe/Berlin")).toEqual(["2026-11-30"]);
    expect(await merged("2026-12", "Europe/Berlin")).toEqual([]);
    expect(await merged("2026-11", "Asia/Tokyo")).toEqual([]);
    expect(await merged("2026-12", "Asia/Tokyo")).toEqual(["2026-12-01"]);
  });

  test("--since and --until are inclusive, and the default is the last 30 days", async () => {
    seed([
      { number: 1, merged: "2026-11-20T12:00:00Z" },
      { number: 2, merged: "2026-11-21T00:00:00Z" },
      { number: 3, merged: "2026-12-15T23:59:59Z" },
      { number: 4 },
    ]);
    const read = async (...args: string[]) =>
      JSON.parse(
        (await run("--repo", "web", "--tz", "UTC", "--offline", "--json", ...args)).stdout,
      );
    const range = await read("--since", "2026-11-20", "--until", "2026-12-15");
    expect(range.merged.map((row: { number: number }) => row.number)).toEqual([1, 2, 3]);
    // Ended: what is open now is left out.
    expect(range).toMatchObject({ waiting: null, counts: { waiting: null } });
    const recent = await read();
    expect(recent.period).toEqual({
      since: "2026-11-21",
      until: "2026-12-20",
      timezone: "UTC",
      ended: false,
    });
    expect(recent.merged.map((row: { number: number }) => row.number)).toEqual([2, 3]);
    expect(recent.waiting).toHaveLength(1);
  });

  test("an empty period is one sentence, and asks the host nothing", async () => {
    const { code, stdout, stderr } = await run(...december);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toBe(
      "DevIntern has no pull requests to report in Acme/storefront, Dec 1 to Dec 31, 2026 (Europe/Berlin).\n",
    );
    expect(requests).toEqual([]);
  });

  describe("missing titles", () => {
    beforeEach(() =>
      seed([
        { number: 1, merged: "2026-12-03T10:00:00Z", taskKey: "WEB-1" },
        { number: 2, merged: "2026-12-04T10:00:00Z", taskKey: "WEB-2" },
      ]),
    );

    test.each<[string, () => Response, string]>([
      ["refused", () => new Response("SECRET-BODY", { status: 401 }), "GitHub answered 401"],
      [
        "rate limited",
        () => Response.json({ data: null, errors: [{ type: "RATE_LIMITED" }] }),
        "rate limit is used up",
      ],
      ["garbled", () => new Response("SECRET-BODY"), "could not be read"],
    ])("a %s lookup still prints the whole report", async (_name, answer, reason) => {
      respond = answer;
      const { code, stdout, stderr } = await run(...december);
      expect(code).toBe(0);
      expect(stdout).toContain("2 pull requests merged.\n");
      expect(stdout).toContain("| Dec 3 | Pull request #1 |  | [#1](");
      expect(stdout).toContain("| Dec 4 | Pull request #2 |  | [#2](");
      expect(stdout + stderr).not.toMatch(/WEB-|SECRET-BODY/);
      expect(stderr).toContain("2 titles are missing: ");
      expect(stderr).toContain(reason);
      expect(stderr.trim().split("\n")).toHaveLength(1);
    });

    test("one unknown PR does not hide the others", async () => {
      gitHubHas({ 2: { title: "[WEB-2] Second" } });
      const { stdout, stderr } = await run(...december);
      expect(stdout).toContain("| Dec 3 | Pull request #1 |  |");
      expect(stdout).toContain("| Dec 4 | Second | WEB-2 |");
      expect(stderr).toContain("1 title is missing: GitHub did not return them");
    });

    test("--offline asks nothing", async () => {
      const { code, stderr } = await run(...december, "--offline");
      expect(code).toBe(0);
      expect(stderr).toContain("2 titles are missing: --offline was given.");
      expect(requests).toEqual([]);
    });
  });

  test("a confidential ticket shows neither its key nor its stored description", async () => {
    const runs = new RunStore(workspaceDbPath(dir));
    const id = runs.createRun({
      origin: "task",
      taskKey: "SEC-7",
      repo: "web",
      prUrl: "https://github.com/acme/storefront/pull/1",
    });
    runs.setRunTicket(id, { description: `# ${SECRET}` });
    runs.finishRun(id, "succeeded");
    runs.close();
    seed([
      {
        number: 1,
        taskKey: "SEC-7",
        ticketUrl: "https://acme.atlassian.net/browse/SEC-7",
        merged: "2026-12-03T10:00:00Z",
      },
    ]);
    gitHubHas({
      1: {
        title: "[SEC-7] Confidential change",
        body: buildPrBody({ taskKey: "SEC-7", taskSummary: SECRET, confidential: true }),
      },
    });
    for (const extra of [[], ["--json"], ["--offline"], ["--offline", "--json"]]) {
      const { code, stdout, stderr } = await run(...december, ...extra);
      expect(code).toBe(0);
      expect(stdout + stderr).not.toMatch(/SEC-7|Rotate|signing/);
      expect(stdout).toContain(
        extra.includes("--offline") ? "acme/storefront/pull/1" : "Confidential change",
      );
    }
  });

  test("closed PRs with an unrecorded outcome are left out and mentioned on stderr", async () => {
    seed([{ number: 1, gone: "2026-12-05T10:00:00Z" }]);
    const { stdout, stderr } = await run(...december);
    expect(stdout).toStartWith("DevIntern has no pull requests to report");
    expect(stderr).toContain("1 closed pull request is left out");
  });

  test("a closed PR keeps the date it was first seen closed, until it is reopened", async () => {
    seed([
      { number: 1, gone: "2026-06-03T10:00:00Z" },
      { number: 2, closed: "2026-06-04T10:00:00Z" },
      { number: 3, closed: "2026-06-05T10:00:00Z" },
      { number: 4, closed: "2026-06-06T10:00:00Z" },
    ]);
    const identity = (number: number) => ({
      ...GITHUB,
      projectPath: "acme/storefront",
      number,
      webUrl: `https://github.com/acme/storefront/pull/${number}`,
    });
    const state = new WorkerState(workspaceDbPath(dir));
    const recorded = await backfillAgentPrCloseReasons({
      workerState: state,
      github: {
        fetchPr: async () => ({
          notModified: false,
          data: { state: "closed", merged: false },
        }),
      },
    });
    expect(recorded).toBe(1);
    state.markAgentPrClosed("acme/storefront", 2, "closed");
    state.markAgentChangeRequestClosed(identity(3), "closed");
    state.recordAgentChangeRequest(identity(4), {});
    state.markAgentChangeRequestClosed(identity(4), "closed");
    state.close();

    const closedNumbers = async (month: string) => {
      const { stdout } = await run("--repo", "web", "--offline", "--month", month);
      return [...stdout.matchAll(/\[#(\d+)\]/g)].map((match) => Number(match[1]));
    };
    expect(await closedNumbers("2026-06")).toEqual([1, 2, 3]);
    expect(await closedNumbers("2026-12")).toEqual([4]);
  });

  test("--output refuses to overwrite without --force", async () => {
    const file = join(dir, "report.md");
    const args = [...december, "--output", file];
    expect(await run(...args)).toMatchObject({ code: 0, stdout: "" });
    const written = readFileSync(file, "utf8");
    expect(written).toStartWith("DevIntern has no");
    writeFileSync(file, "mine");
    const refused = await run(...args);
    expect(refused).toMatchObject({ code: 1, stdout: "" });
    expect(refused.stderr).toContain("already exists; pass --force to overwrite it");
    expect(readFileSync(file, "utf8")).toBe("mine");
    expect(await run(...args, "--force")).toMatchObject({ code: 0 });
    expect(readFileSync(file, "utf8")).toBe(written);
  });

  test.each<[string[], string, string]>([
    [["--month", "2026-13", "--repo", "web"], "invalid_arguments", "--month must be a month"],
    [["--month", "2027-01", "--repo", "web"], "invalid_arguments", "has not started yet"],
    [["--since", "2026-02-30", "--repo", "web"], "invalid_arguments", "--since must be a date"],
    [
      ["--since", "2026-12-02", "--until", "2026-12-01", "--repo", "web"],
      "invalid_arguments",
      "is before --since",
    ],
    [["--until", "2026-12-01", "--repo", "web"], "invalid_arguments", "--until needs --since"],
    [
      ["--month", "2026-12", "--since", "2026-12-01", "--repo", "web"],
      "invalid_arguments",
      "--month cannot be combined",
    ],
    [["--tz", "Mars/Base", "--repo", "web"], "invalid_arguments", "--tz must be an IANA timezone"],
    [["--nope"], "invalid_arguments", "--nope"],
    [[], "invalid_arguments", "--repo is required"],
    [["--repo", "wbe"], "unknown_repo", 'Unknown repo "wbe"'],
  ])("%j fails with one JSON document", async (args, errorCode, message) => {
    const { code, stdout, stderr } = await run(...args, "--json");
    expect(code).toBe(1);
    const document = JSON.parse(stdout);
    expect(document.errorCode).toBe(errorCode);
    expect(document.error).toContain(message);
    expect(stderr).toContain(message);
    if (message.includes("epo")) expect(stderr).toContain("Valid repos: web, api");
  });

  test("a missing database is an error and is not created", async () => {
    rmSync(join(dir, "state"), { recursive: true });
    const { code, stdout } = await run(...december, "--json");
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({ errorCode: "database_unavailable" });
    expect(existsSync(join(dir, "state"))).toBe(false);
  });

  test("GitLab titles come from one list request per batch", async () => {
    writeFileSync(
      join(dir, "workspace.toml"),
      `[defaults]
tracker = "markdown"

[[repos]]
name = "shop"
remote = "git@gitlab.com:acme/group/shop.git"
[repos.env]
DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true"
GITLAB_CODE_HOST_TOKEN = "glpat"
`,
    );
    seed(
      [{ number: 3, project: "acme/group/shop", merged: "2026-12-03T10:00:00Z", taskKey: "12" }],
      {
        provider: "gitlab",
        instanceUrl: "https://gitlab.com",
      },
    );
    respond = () =>
      Response.json([{ iid: 3, title: "[12] Faster checkout", description: "Closes #12" }]);
    // The only repository needs no --repo.
    const { stdout, stderr } = await run("--month", "2026-12", "--tz", "UTC");
    expect(stderr).toBe("");
    expect(stdout).toContain("1 merge request merged, for 1 ticket.");
    expect(stdout).toContain("| Dec 3 | Faster checkout | 12 | [!3](");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.auth).toBe("glpat");
    expect(decodeURIComponent(requests[0]!.url)).toContain(
      "/projects/acme/group/shop/merge_requests?scope=all&state=all&per_page=100&iids[]=3",
    );
  });

  const bitbucket = {
    provider: "bitbucket",
    instanceUrl: "https://bitbucket.org",
    projectPath: "acme/shop",
    repository: "shop",
  } as const;

  test("Bitbucket is asked per PR, and a refusal stops further requests", async () => {
    respond = (url) =>
      url.endsWith("/2")
        ? new Response("", { status: 404 })
        : Response.json({ title: `Change ${url.split("/").at(-1)}`, description: null });
    const found = await readChangeTexts(bitbucket, { BITBUCKET_TOKEN: "bb" }, [1, 2, 3]);
    expect([...found.texts.keys()].sort()).toEqual([1, 3]);
    expect(found.problems).toEqual([expect.stringContaining("Bitbucket answered 404")]);

    requests.length = 0;
    respond = () => new Response("", { status: 429 });
    const numbers = Array.from({ length: 50 }, (_, i) => i + 1);
    const refused = await readChangeTexts(bitbucket, { BITBUCKET_TOKEN: "bb" }, numbers);
    expect(refused.problems).toHaveLength(1);
    expect(requests.length).toBeLessThanOrEqual(4);

    expect((await readChangeTexts(bitbucket, {}, [1])).problems).toEqual([
      "No BITBUCKET_TOKEN is configured for this repository.",
    ]);
  });

  test("a host that never answers is given up", async () => {
    respond = () => new Promise<Response>(() => {});
    const { texts, problems } = await readChangeTexts(bitbucket, { BITBUCKET_TOKEN: "bb" }, [1], {
      timeoutMs: 20,
    });
    expect(texts.size).toBe(0);
    expect(problems).toEqual(["Bitbucket did not answer in time."]);
  });
});
