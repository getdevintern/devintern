import { afterEach, describe, expect, test } from "bun:test";
import {
  GitHubPRClient,
  PRManager,
  isTransientPrFailure,
  parsePrAttribution,
  parsePrLabels,
} from "../src/lib/code-host";
import type { PRInfo } from "../src/lib/code-host";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const basePrInfo = (overrides: Partial<PRInfo> = {}): PRInfo => ({
  title: "[DEV-1] Test task",
  body: "PR body",
  sourceBranch: "feature/dev-1",
  targetBranch: "main",
  repository: "owner/repo",
  ...overrides,
});

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const mockFetch = (
  fn: (url: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response>,
) => fn as unknown as typeof fetch;

describe("isTransientPrFailure", () => {
  test("matches transport-level failures", () => {
    expect(
      isTransientPrFailure("GitHub PR creation failed: Was there a typo in the url or port?"),
    ).toBe(true);
    expect(isTransientPrFailure("GitHub PR creation failed: fetch failed")).toBe(true);
    expect(isTransientPrFailure("GitHub PR creation failed: ETIMEDOUT")).toBe(true);
    expect(isTransientPrFailure("request timed out after 5000ms")).toBe(true);
    expect(isTransientPrFailure("getaddrinfo ENOTFOUND api.github.com")).toBe(true);
    expect(isTransientPrFailure("socket hang up")).toBe(true);
  });

  test("does not match API-level validation failures", () => {
    expect(isTransientPrFailure("Validation Failed")).toBe(false);
    expect(isTransientPrFailure("Bad credentials")).toBe(false);
    expect(isTransientPrFailure("Not Found")).toBe(false);
    expect(
      isTransientPrFailure(
        "GitHub client not configured. Please set GITHUB_TOKEN or configure GitHub App.",
      ),
    ).toBe(false);
  });
});

describe("parsePrLabels", () => {
  test("splits a comma-separated value and drops empties", () => {
    expect(parsePrLabels("devintern, auto-pr,, backend ")).toEqual([
      "devintern",
      "auto-pr",
      "backend",
    ]);
    expect(parsePrLabels(undefined)).toEqual([]);
    expect(parsePrLabels("")).toEqual([]);
    expect(parsePrLabels(" , ")).toEqual([]);
  });
});

describe("parsePrAttribution", () => {
  test("defaults to on", () => {
    expect(parsePrAttribution(undefined)).toBe(true);
    expect(parsePrAttribution("")).toBe(true);
    expect(parsePrAttribution("true")).toBe(true);
    expect(parsePrAttribution("1")).toBe(true);
  });

  test("accepts the common false spellings", () => {
    for (const value of ["false", "FALSE", "0", "no", "off", " off "]) {
      expect(parsePrAttribution(value)).toBe(false);
    }
  });
});

describe("GitHubPRClient label application", () => {
  test("labels the PR after a successful create", async () => {
    const labelBodies: unknown[] = [];
    let labelRequested = "";
    globalThis.fetch = mockFetch(async (url, init) => {
      if (String(url).endsWith("/pulls") && init?.method === "POST") {
        return jsonResponse(201, {
          html_url: "https://github.com/owner/repo/pull/7",
          number: 7,
        });
      }
      labelRequested = String(url);
      labelBodies.push(JSON.parse(String(init?.body)));
      return jsonResponse(200, []);
    });

    const client = new GitHubPRClient("test-token");
    const result = await client.createPullRequest(basePrInfo({ labels: ["devintern", "auto-pr"] }));

    expect(result.success).toBe(true);
    expect(labelRequested).toBe("https://api.github.com/repos/owner/repo/issues/7/labels");
    expect(labelBodies).toEqual([{ labels: ["devintern", "auto-pr"] }]);
  });

  test("does not label when no labels are configured", async () => {
    let labelCalled = false;
    globalThis.fetch = mockFetch(async (url, init) => {
      if (String(url).endsWith("/pulls") && init?.method === "POST") {
        return jsonResponse(201, {
          html_url: "https://github.com/owner/repo/pull/7",
          number: 7,
        });
      }
      labelCalled = true;
      return jsonResponse(200, []);
    });

    const client = new GitHubPRClient("test-token");
    const result = await client.createPullRequest(basePrInfo());

    expect(result.success).toBe(true);
    expect(labelCalled).toBe(false);
  });

  test("labels an already-existing PR found via the 422 lookup", async () => {
    let labelRequested = "";
    globalThis.fetch = mockFetch(async (url, init) => {
      if (init?.method === "POST" && String(url).endsWith("/pulls")) {
        return jsonResponse(422, {
          message: "Validation Failed",
          errors: ["A pull request already exists for owner:feature/dev-1."],
        });
      }
      if (String(url).includes("/pulls?head=")) {
        return jsonResponse(200, [{ html_url: "https://github.com/owner/repo/pull/3" }]);
      }
      labelRequested = String(url);
      return jsonResponse(200, []);
    });

    const client = new GitHubPRClient("test-token");
    const result = await client.createPullRequest(basePrInfo({ labels: ["devintern"] }));

    expect(result.success).toBe(true);
    expect(labelRequested).toBe("https://api.github.com/repos/owner/repo/issues/3/labels");
  });

  test("label failure does not fail PR creation", async () => {
    globalThis.fetch = mockFetch(async (url, init) => {
      if (String(url).endsWith("/pulls") && init?.method === "POST") {
        return jsonResponse(201, {
          html_url: "https://github.com/owner/repo/pull/7",
          number: 7,
        });
      }
      return jsonResponse(403, { message: "Resource not accessible by integration" });
    });

    const client = new GitHubPRClient("test-token");
    const result = await client.createPullRequest(basePrInfo({ labels: ["devintern"] }));

    expect(result.success).toBe(true);
    expect(result.url).toBe("https://github.com/owner/repo/pull/7");
  });
});

describe("GitHubPRClient.createPullRequest", () => {
  test("returns success with PR url on 201", async () => {
    globalThis.fetch = mockFetch(async () =>
      jsonResponse(201, { html_url: "https://github.com/owner/repo/pull/7" }),
    );

    const client = new GitHubPRClient("test-token");
    const result = await client.createPullRequest(basePrInfo());

    expect(result.success).toBe(true);
    expect(result.url).toBe("https://github.com/owner/repo/pull/7");
  });

  test("treats 422 already-exists as success via existing-PR lookup", async () => {
    let listCalled = false;
    globalThis.fetch = mockFetch(async (_url, init) => {
      if (init?.method === "POST") {
        return jsonResponse(422, {
          message: "Validation Failed",
          errors: ["A pull request already exists for owner:feature/dev-1."],
        });
      }
      listCalled = true;
      return jsonResponse(200, [{ html_url: "https://github.com/owner/repo/pull/3" }]);
    });

    const client = new GitHubPRClient("test-token");
    const result = await client.createPullRequest(basePrInfo());

    expect(listCalled).toBe(true);
    expect(result.success).toBe(true);
    expect(result.url).toBe("https://github.com/owner/repo/pull/3");
    expect(result.message).toContain("already exists");
  });

  test("fails on 422 when no existing PR is found", async () => {
    globalThis.fetch = mockFetch(async (_url, init) => {
      if (init?.method === "POST") {
        return jsonResponse(422, { message: "Validation Failed" });
      }
      return jsonResponse(200, []);
    });

    const client = new GitHubPRClient("test-token");
    const result = await client.createPullRequest(basePrInfo());

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(true);
    expect(result.message).toContain("Validation Failed");
  });

  test("fails fast on non-transient API errors", async () => {
    let attempts = 0;
    globalThis.fetch = mockFetch(async () => {
      attempts++;
      return jsonResponse(404, { message: "Not Found" });
    });

    const client = new GitHubPRClient("bad-token");
    const result = await client.createPullRequest(basePrInfo());

    expect(attempts).toBe(1); // no retry and no lookup for non-transient errors
    expect(result.success).toBe(false);
    expect(result.permanent).toBe(true);
    expect(result.message).toContain("Not Found");
  });

  test("keeps an expired-token 401 retryable", async () => {
    globalThis.fetch = mockFetch(async () => jsonResponse(401, { message: "Bad credentials" }));

    const result = await new GitHubPRClient("expired").createPullRequest(basePrInfo());

    expect(result.success).toBe(false);
    expect(result.permanent).toBeUndefined();
  });
});

describe("PRManager permanent failures", () => {
  const saved: Record<string, string | undefined> = {};
  const keys = [
    "GITHUB_TOKEN",
    "GITHUB_APP_ID",
    "GITHUB_APP_PRIVATE_KEY_PATH",
    "GITHUB_APP_PRIVATE_KEY_BASE64",
    "GITHUB_APP_INSTALLATION_ID",
  ];
  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  test("tags a missing GITHUB_TOKEN as permanent", async () => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    const manager = new PRManager();
    manager.detectRepository = async () =>
      ({
        platform: "github",
        provider: "github",
        repository: "owner/repo",
      }) as Awaited<ReturnType<PRManager["detectRepository"]>>;

    const result = await manager.createPullRequest(
      { key: "DEV-1", summary: "Test" } as never,
      "feature/dev-1",
    );

    expect(result.success).toBe(false);
    expect(result.permanent).toBe(true);
    expect(result.message).toContain("GitHub client not configured");
  });
});

describe("PRManager attribution wiring", () => {
  const keys = ["GITHUB_TOKEN", "PR_ATTRIBUTION"] as const;
  const saved: Partial<Record<(typeof keys)[number], string | undefined>> = {};

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
      delete saved[key];
    }
  });

  /** Manager whose only network call is the GitHub PR create, capturing its body. */
  const managerFor = (postedBody: { value?: string }) => {
    process.env.GITHUB_TOKEN = "test-token";
    globalThis.fetch = mockFetch(async (url, init) => {
      if (String(url).endsWith("/pulls") && init?.method === "POST") {
        postedBody.value = (JSON.parse(String(init.body)) as { body: string }).body;
        return jsonResponse(201, {
          html_url: "https://github.com/owner/repo/pull/7",
          number: 7,
        });
      }
      return jsonResponse(500, { message: `unexpected request to ${String(url)}` });
    });
    const manager = new PRManager();
    manager.detectRepository = async () =>
      ({
        platform: "github",
        provider: "github",
        repository: "owner/repo",
      }) as Awaited<ReturnType<PRManager["detectRepository"]>>;
    return manager;
  };

  const createPr = (manager: PRManager) =>
    manager.createPullRequest(
      { key: "DEV-1", summary: "Test" } as never,
      "feature/dev-1",
      "main",
      undefined,
      {
        labels: [],
      },
    );

  test("omits the footer from the created PR when PR_ATTRIBUTION disables it", async () => {
    for (const key of keys) saved[key] = process.env[key];
    process.env.PR_ATTRIBUTION = "0";
    const posted: { value?: string } = {};

    const result = await createPr(managerFor(posted));

    expect(result.success).toBe(true);
    expect(posted.value).toContain("## Why");
    expect(posted.value).not.toContain("Opened by");
  });

  test("adds the footer to the created PR by default", async () => {
    for (const key of keys) saved[key] = process.env[key];
    delete process.env.PR_ATTRIBUTION;
    const posted: { value?: string } = {};

    const result = await createPr(managerFor(posted));

    expect(result.success).toBe(true);
    expect(posted.value).toContain(
      "🤖 Opened by [DevIntern](https://devintern.com/?ref=pr-footer) from DEV-1",
    );
  });
});

describe("GitHubPRClient adoption helpers", () => {
  test("finds an open PR for a branch and returns its identity", async () => {
    let requested = "";
    globalThis.fetch = mockFetch(async (url) => {
      requested = String(url);
      return jsonResponse(200, [{ html_url: "https://github.com/owner/repo/pull/9" }]);
    });

    const client = new GitHubPRClient("test-token");
    const identity = await client.findOpenChangeRequest("owner/repo", "feature/dev-1");

    expect(requested).toContain("/repos/owner/repo/pulls?head=owner:feature/dev-1&state=open");
    expect(identity).toEqual({
      provider: "github",
      instanceUrl: "https://github.com",
      projectPath: "owner/repo",
      number: 9,
      webUrl: "https://github.com/owner/repo/pull/9",
    });
  });

  test("returns undefined when no open PR exists", async () => {
    globalThis.fetch = mockFetch(async () => jsonResponse(200, []));

    const client = new GitHubPRClient("test-token");
    expect(await client.findOpenChangeRequest("owner/repo", "feature/dev-1")).toBeUndefined();
  });

  test.each<[string, unknown[], "open" | "closed" | "none"]>([
    ["an open PR", [{ state: "closed" }, { state: "open" }], "open"],
    ["only merged/closed PRs", [{ state: "closed", merged_at: "2026-11-01T00:00:00Z" }], "closed"],
    ["no PR", [], "none"],
  ])("reports PR state for a branch with %s", async (_label, pulls, expected) => {
    let requested = "";
    globalThis.fetch = mockFetch(async (url) => {
      requested = String(url);
      return jsonResponse(200, pulls);
    });
    const client = new GitHubPRClient("test-token");
    expect(await client.getChangeRequestState("owner/repo", "feature/dev-1")).toBe(expected);
    expect(requested).toContain("/repos/owner/repo/pulls?head=owner:feature/dev-1&state=all");
  });

  test("throws instead of reporting 'none' when the PR lookup fails", async () => {
    globalThis.fetch = mockFetch(async () => jsonResponse(401, { message: "Bad credentials" }));
    const client = new GitHubPRClient("expired");
    await expect(client.getChangeRequestState("owner/repo", "feature/dev-1")).rejects.toThrow(
      "401",
    );
  });

  test("applies labels to an adopted PR", async () => {
    let labelRequested = "";
    let labelBody: unknown;
    globalThis.fetch = mockFetch(async (url, init) => {
      labelRequested = String(url);
      labelBody = JSON.parse(String(init?.body));
      return jsonResponse(200, []);
    });

    const client = new GitHubPRClient("test-token");
    await client.applyLabelsToChangeRequest("owner/repo", 9, ["devintern-authored"]);

    expect(labelRequested).toBe("https://api.github.com/repos/owner/repo/issues/9/labels");
    expect(labelBody).toEqual({ labels: ["devintern-authored"] });
  });
});
