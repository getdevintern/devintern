import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { saveGitHubOAuthCredential } from "@devintern/task-trackers";

import { startDashboardServer } from "../src/dashboard-server";
import {
  DIFF_READ_TIMEOUT_MS,
  MAX_DIFF_FILES,
  MAX_DIFF_FILE_BYTES,
} from "../src/lib/code-host/change-diff";
import { defaultDashboardAccessSettings } from "../src/lib/observability/dashboard-access";
import type { AgentPrDiffResponse } from "../src/lib/observability/dashboard-pr-diff";
import { WorkerState } from "../src/lib/state/worker-state";

const GITHUB_TOKEN = "ghp_secretRepoToken";
const GITLAB_TOKEN = "glpat-secretToken";
const BITBUCKET_TOKEN = "bb-secretToken";

const WORKSPACE_TOML = `
[defaults]
tracker = "jira"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
[repos.env]
GITHUB_TOKEN = "${GITHUB_TOKEN}"

[[repos]]
name = "web"
remote = "git@gitlab.com:acme/web.git"
[repos.env]
DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true"
GITLAB_CODE_HOST_TOKEN = "${GITLAB_TOKEN}"

[[repos]]
name = "legacy"
remote = "git@bitbucket.org:acme/legacy.git"
[repos.env]
BITBUCKET_TOKEN = "${BITBUCKET_TOKEN}"
`;

type HostHandler = (url: URL, init: RequestInit | undefined) => Response;

let dir: string;
let server: ReturnType<typeof startDashboardServer>;
let host: HostHandler;
let hostRequests: Array<{ url: string; headers: Headers }>;
let anonymousRead = true;
let fetchSpy: { mockRestore: () => void };
const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
const CLEARED_ENV = [
  "GITHUB_TOKEN",
  "GITHUB_APP_ID",
  "BITBUCKET_TOKEN",
  "GITLAB_CODE_HOST_TOKEN",
  "GITLAB_CODE_HOST_URL",
];

function register(
  provider: "github" | "gitlab" | "bitbucket",
  projectPath: string,
  number: number,
): void {
  const state = new WorkerState(join(dir, "queue.db"));
  const instanceUrl = {
    github: "https://github.com",
    gitlab: "https://gitlab.com",
    bitbucket: "https://bitbucket.org",
  }[provider];
  state.recordAgentChangeRequest({
    provider,
    instanceUrl,
    projectPath,
    number,
    webUrl: `${instanceUrl}/${projectPath}/${number}`,
  });
  state.close();
}

beforeEach(() => {
  for (const key of CLEARED_ENV) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  dir = mkdtempSync(join(tmpdir(), "devintern-pr-diff-"));
  writeFileSync(join(dir, "workspace.toml"), WORKSPACE_TOML);
  register("github", "acme/backend", 7);
  register("gitlab", "acme/web", 8);
  register("bitbucket", "acme/legacy", 9);
  host = () => new Response("unexpected", { status: 500 });
  hostRequests = [];
  anonymousRead = true;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") return realFetch(input, init);
    hostRequests.push({ url: url.href, headers: new Headers(init?.headers) });
    return host(url, init);
  }) as typeof fetch);
  server = startDashboardServer({
    port: 0,
    dbPath: join(dir, "queue.db"),
    workspaceDir: dir,
    workingDir: dir,
    tailscaleAutodetect: false,
    allowedOrigins: [{ origin: "https://dash.example", source: "flag" } as never],
    accessSettings: () => ({
      ...defaultDashboardAccessSettings(),
      ...(anonymousRead ? {} : { read: [], act: [] }),
    }),
  });
});

afterEach(() => {
  server.stop(true);
  fetchSpy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
  for (const key of CLEARED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

async function getDiff(query: string, headers: Record<string, string> = {}) {
  const response = await fetch(`http://127.0.0.1:${server.port}/api/agent-prs/diff?${query}`, {
    headers,
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    body: JSON.parse(text) as AgentPrDiffResponse & { error?: string },
  };
}

function available(body: AgentPrDiffResponse): Extract<AgentPrDiffResponse, { available: true }> {
  if (!body.available) throw new Error(`diff unavailable: ${body.reason}`);
  return body;
}

const GITHUB_QUERY = "provider=github&repo=acme/backend&number=7";

function githubFile(filename: string, extra: Record<string, unknown> = {}) {
  return {
    filename,
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: "@@ -1 +1 @@\n-a\n+b",
    ...extra,
  };
}

function githubHost(files: unknown[], changedFiles = files.length): HostHandler {
  return (url) => {
    if (!url.pathname.endsWith("/files")) return Response.json({ changed_files: changedFiles });
    const page = Number(url.searchParams.get("page"));
    return Response.json(files.slice((page - 1) * 100, page * 100));
  };
}

describe("GET /api/agent-prs/diff", () => {
  test("returns one git patch per file with the repo's token", async () => {
    host = githubHost([
      githubFile("src/a.ts"),
      githubFile("new name.ts", { status: "renamed", previous_filename: "old.ts" }),
    ]);

    const { status, body, text } = await getDiff(GITHUB_QUERY);

    expect(status).toBe(200);
    const diff = available(body);
    expect(diff.totalFiles).toBe(2);
    expect(diff.moreFiles).toBe(false);
    expect(diff.files[0]).toMatchObject({ path: "src/a.ts", additions: 1, deletions: 1 });
    expect(diff.files[0]?.patch).toBe(
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
    );
    expect(diff.files[1]?.patch).toContain("rename from old.ts\nrename to new name.ts\n");
    expect(hostRequests[0]?.url).toBe("https://api.github.com/repos/acme/backend/pulls/7");
    expect(hostRequests[0]?.headers.get("authorization")).toBe(`Bearer ${GITHUB_TOKEN}`);
    expect(text).not.toContain(GITHUB_TOKEN);
  });

  test("reports binary, rename-only, too large, and over-budget files", async () => {
    const big = `@@ -0,0 +1 @@\n+${"x".repeat(MAX_DIFF_FILE_BYTES)}`;
    const chunk = `@@ -0,0 +1 @@\n+${"y".repeat(MAX_DIFF_FILE_BYTES - 200)}`;
    host = githubHost([
      githubFile("logo.png", { additions: 0, deletions: 0, patch: undefined }),
      githubFile("moved", { status: "renamed", additions: 0, deletions: 0, patch: undefined }),
      githubFile("huge.json", { patch: undefined, additions: 90000 }),
      githubFile("big.js", { patch: big }),
      ...Array.from({ length: 12 }, (_, i) => githubFile(`chunk${i}`, { patch: chunk })),
    ]);

    const diff = available((await getDiff(GITHUB_QUERY)).body);

    expect(diff.files.slice(0, 4).map((file) => file.omitted)).toEqual([
      "binary",
      "no-content",
      "too-large",
      "too-large",
    ]);
    expect(diff.files).toHaveLength(16);
    expect(diff.files.at(-1)?.omitted).toBe("budget");
    expect(diff.files.at(-1)?.patch).toBeUndefined();
  });

  test("lists at most the file limit and says how many files there are", async () => {
    host = githubHost(
      Array.from({ length: 400 }, (_, i) => githubFile(`f${i}`)),
      400,
    );

    const diff = available((await getDiff(GITHUB_QUERY)).body);

    expect(diff.files).toHaveLength(MAX_DIFF_FILES);
    expect(diff).toMatchObject({ totalFiles: 400, moreFiles: true });
  });

  test("a merged PR's diff is still readable", async () => {
    const state = new WorkerState(join(dir, "queue.db"));
    state.markAgentPrClosed("acme/backend", 7, "merged");
    state.close();
    host = githubHost([githubFile("src/a.ts")]);

    expect((await getDiff(GITHUB_QUERY)).status).toBe(200);
  });

  test("an unknown PR is 404 and nothing is requested from a host", async () => {
    for (const query of [
      "provider=github&repo=acme/backend&number=999",
      "provider=github&repo=evil/repo&number=7",
      "provider=gitlab&repo=acme/backend&number=7",
      `${GITHUB_QUERY}&instance=https://evil.example`,
    ]) {
      expect((await getDiff(query)).status).toBe(404);
    }
    expect(hostRequests).toEqual([]);
  });

  test("a malformed identifier is 400, and a URL is not an identifier", async () => {
    for (const query of [
      "",
      "url=https://github.com/acme/backend/pull/7",
      "provider=github&repo=acme/backend&number=-1",
    ]) {
      expect((await getDiff(query)).status).toBe(400);
    }
  });

  test("callers without read access are refused", async () => {
    anonymousRead = false;
    const response = await realFetch(
      `http://127.0.0.1:${server.port}/api/agent-prs/diff?${GITHUB_QUERY}`,
      { headers: { host: "dash.example" } },
    );

    expect(response.status).toBe(403);
    expect(hostRequests).toEqual([]);
  });

  test("a foreign Host header is refused like on other routes", async () => {
    const { status } = await getDiff(GITHUB_QUERY, { host: "attacker.example" });

    expect(status).toBe(403);
    expect(hostRequests).toEqual([]);
  });

  test("a host error is 502 without the token or the host's body", async () => {
    host = () => new Response(`bad credentials ${GITHUB_TOKEN}`, { status: 401 });

    const { status, body, text } = await getDiff(GITHUB_QUERY);

    expect(status).toBe(502);
    expect(body.error).toBe("GitHub answered 401: the configured token was rejected.");
    expect(text).not.toContain(GITHUB_TOKEN);
  });

  test("a network failure or unreadable response is 502 without details", async () => {
    host = () => {
      throw new Error(`connect failed for ${GITHUB_TOKEN}`);
    };
    expect((await getDiff(GITHUB_QUERY)).body.error).toBe("Could not reach GitHub.");

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    host = () => Response.json({ surprise: GITHUB_TOKEN });
    const { status, text } = await getDiff(GITHUB_QUERY);
    warn.mockRestore();

    expect(status).toBe(502);
    expect(text).not.toContain(GITHUB_TOKEN);
  });

  test("the route may stay open past the read deadline", async () => {
    const timeout = spyOn(server, "timeout");
    host = githubHost([githubFile("src/a.ts")]);

    await getDiff(GITHUB_QUERY);

    expect(timeout).toHaveBeenCalledTimes(1);
    expect(timeout.mock.calls[0]?.[1]).toBeGreaterThan(DIFF_READ_TIMEOUT_MS / 1000);
  });

  test.each([
    ["before the host answers", GITHUB_QUERY, "GitHub", false],
    ["in a GitHub response body", GITHUB_QUERY, "GitHub", true],
    ["in a GitLab response body", "provider=gitlab&repo=acme/web&number=8", "GitLab", true],
    ["in a Bitbucket raw diff", "provider=bitbucket&repo=acme/legacy&number=9", "Bitbucket", true],
  ])("the deadline expiring %s is reported as a timeout", async (_, query, name, answers) => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(50));
    // A body that stalls until the request's signal aborts it, as fetch does.
    const stalled = (signal: AbortSignal) =>
      new ReadableStream({
        start(controller) {
          signal.addEventListener("abort", () => controller.error(signal.reason));
        },
      });
    host = (url, init) => {
      if (!answers) return new Promise<Response>(() => {}) as unknown as Response;
      if (url.pathname.endsWith("/diffstat")) return Response.json({ values: [] });
      return new Response(stalled(init!.signal!));
    };

    const { status, body } = await getDiff(query);
    timeout.mockRestore();

    expect(status).toBe(502);
    expect(body.error).toBe(`${name} did not answer in time.`);
  });

  test("missing credentials are an unavailable state with the PR link", async () => {
    writeFileSync(join(dir, "workspace.toml"), "");

    const { status, body } = await getDiff(GITHUB_QUERY);

    expect(status).toBe(200);
    expect(body).toEqual({
      available: false,
      prUrl: "https://github.com/acme/backend/7",
      reason: "No GitHub token or GitHub App is configured for this repository.",
    });
  });

  test("reads a GitHub diff with the stored OAuth connection", async () => {
    writeFileSync(join(dir, "workspace.toml"), "");
    await saveGitHubOAuthCredential(
      {
        version: 1,
        accessToken: "ghu_storedConnectionToken",
        userId: 7,
        login: "octocat",
        clientId: "Iv1.test",
      },
      { workspaceDir: dir },
    );
    host = githubHost([githubFile("src/a.ts")]);

    const { body, text } = await getDiff(GITHUB_QUERY);

    expect(available(body).totalFiles).toBe(1);
    expect(hostRequests[0]?.headers.get("authorization")).toBe("Bearer ghu_storedConnectionToken");
    expect(text).not.toContain("ghu_storedConnectionToken");
  });

  test("GitLab merge requests: counts from hunks, omissions, and pagination", async () => {
    const entry = (path: string, extra: Record<string, unknown>) => ({
      old_path: path,
      new_path: path,
      new_file: false,
      renamed_file: false,
      deleted_file: false,
      ...extra,
    });
    host = (url) =>
      url.searchParams.get("page") === "1"
        ? Response.json([entry("a.rb", { diff: "@@ -1 +1,2 @@\n-a\n+b\n+c\n" })], {
            headers: { "x-next-page": "2" },
          })
        : Response.json([
            entry("big.sql", { diff: "", too_large: true }),
            entry("pic.png", { diff: "Binary files a/pic.png and b/pic.png differ\n" }),
          ]);

    const diff = available((await getDiff("provider=gitlab&repo=acme/web&number=8")).body);

    expect(diff.files[0]).toMatchObject({ path: "a.rb", additions: 2, deletions: 1 });
    expect(diff.files.slice(1).map((file) => file.omitted)).toEqual(["too-large", "binary"]);
    expect(diff.files[1]).toMatchObject({ additions: null, deletions: null });
    expect(diff.totalFiles).toBe(3);
    expect(hostRequests[0]?.url).toStartWith(
      "https://gitlab.com/api/v4/projects/acme%2Fweb/merge_requests/8/diffs",
    );
    expect(hostRequests[0]?.headers.get("private-token")).toBe(GITLAB_TOKEN);
  });

  test("Bitbucket pull requests: file list from diffstat, patches from the raw diff", async () => {
    const patch =
      "diff --git a/a.py b/a.py\nindex 1..2 100644\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-a\n+b\n";
    const binary = "diff --git a/p.png b/p.png\nBinary files a/p.png and b/p.png differ\n";
    const stat = (path: string) => ({
      status: "modified",
      lines_added: 1,
      lines_removed: 1,
      old: { path },
      new: { path },
    });
    host = (url) =>
      url.pathname.endsWith("/diffstat")
        ? Response.json({ size: 2, values: [stat("a.py"), stat("p.png")] })
        : new Response(patch + binary);

    const diff = available((await getDiff("provider=bitbucket&repo=acme/legacy&number=9")).body);

    expect(diff.files[0]?.patch).toBe(patch);
    expect(diff.files[1]?.omitted).toBe("binary");
    expect(hostRequests.map((r) => r.headers.get("authorization"))).toEqual([
      `Bearer ${BITBUCKET_TOKEN}`,
      `Bearer ${BITBUCKET_TOKEN}`,
    ]);
  });
});
