import { afterEach, describe, expect, test } from "bun:test";

import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import {
  isGitHubAuthError,
  isGitHubTransientError,
} from "../src/lib/code-host/github/github-errors";
import {
  bodyParser,
  GitHubUnexpectedResponseError,
  pullRequestInfoSchema,
} from "../src/lib/code-host/github/response-schemas";

const originalFetch = globalThis.fetch;
const originalRetryEnv = process.env.DEVINTERN_FETCH_MAX_RETRIES;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalRetryEnv === undefined) {
    delete process.env.DEVINTERN_FETCH_MAX_RETRIES;
  } else {
    process.env.DEVINTERN_FETCH_MAX_RETRIES = originalRetryEnv;
  }
});

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const mockFetch = (
  fn: (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>,
) => fn as unknown as typeof fetch;

/**
 * Conflict resolution keys off GitHub's computed mergeability. The client
 * passes the raw PR API payload through unfiltered — these tests guard that
 * `mergeable_state`/`mergeable` actually reach callers instead of being
 * dropped by a future response-mapping refactor.
 */
describe("GitHubReviewsClient.getPullRequest", () => {
  test("token-only mode never falls back to a custom GitHub App", async () => {
    let authorization = "";
    globalThis.fetch = mockFetch(async (_url, init) => {
      authorization = new Headers(init?.headers).get("Authorization") ?? "";
      return jsonResponse(200, {
        number: 7,
        title: "Test PR",
        body: null,
        state: "open",
        html_url: "https://github.com/acme/widgets/pull/7",
        head: { ref: "feature/change", sha: "abc" },
        base: { ref: "main", sha: "def" },
      });
    });

    const appAuth = {
      getTokenForRepository: async () => {
        throw new Error("custom App must not be used");
      },
    };
    const client = new GitHubReviewsClient({
      token: "workspace-token",
      appAuth: appAuth as never,
      authMode: "token-only",
    });
    await client.getPullRequest("acme", "widgets", 7);

    expect(authorization).toBe("Bearer workspace-token");
  });

  test("app-first mode preserves customer-owned App auth for no-relay installs", async () => {
    let authorization = "";
    globalThis.fetch = mockFetch(async (_url, init) => {
      authorization = new Headers(init?.headers).get("Authorization") ?? "";
      return jsonResponse(200, {
        number: 8,
        title: "Air-gapped PR",
        body: null,
        state: "open",
        html_url: "https://github.com/acme/widgets/pull/8",
        head: { ref: "feature/offline", sha: "abc" },
        base: { ref: "main", sha: "def" },
      });
    });

    const appAuth = {
      getTokenForRepository: async () => "customer-app-token",
    };
    const client = new GitHubReviewsClient({
      token: "fallback-pat",
      appAuth: appAuth as never,
      authMode: "app-first",
    });
    await client.getPullRequest("acme", "widgets", 8);

    expect(authorization).toBe("Bearer customer-app-token");
  });

  test("surfaces mergeable_state and mergeable from the API payload", async () => {
    globalThis.fetch = mockFetch(async () =>
      jsonResponse(200, {
        number: 7,
        title: "Test PR",
        body: null,
        state: "open",
        html_url: "https://github.com/acme/widgets/pull/7",
        head: { ref: "feature/change", sha: "abc", repo: { full_name: "acme/widgets" } },
        base: { ref: "main", sha: "def" },
        // Recomputed asynchronously; must not be stripped by the client.
        mergeable: false,
        mergeable_state: "dirty",
      }),
    );

    const client = new GitHubReviewsClient({ token: "test-token" });
    const pr = await client.getPullRequest("acme", "widgets", 7);

    expect(pr.mergeable_state).toBe("dirty");
    expect((pr as PullRequestWithMergeable).mergeable).toBe(false);
    expect(pr.state).toBe("open");
    expect(pr.head.sha).toBe("abc");
  });

  test("leaves mergeable_state absent while GitHub has never computed it", async () => {
    globalThis.fetch = mockFetch(async () =>
      jsonResponse(200, {
        number: 8,
        title: "Fresh PR",
        body: null,
        state: "open",
        html_url: "https://github.com/acme/widgets/pull/8",
        head: { ref: "feature/new", sha: "111", repo: null },
        base: { ref: "main", sha: "222" },
        mergeable: null,
        // No mergeable_state key at all.
      }),
    );

    const client = new GitHubReviewsClient({ token: "test-token" });
    const pr = await client.getPullRequest("acme", "widgets", 8);

    expect(pr.mergeable_state).toBeUndefined();
    expect((pr as PullRequestWithMergeable).mergeable).toBeNull();
  });
});

/** `mergeable` exists on the wire format but is not part of PullRequestInfo. */
type PullRequestWithMergeable = { mergeable?: boolean | null };

describe("GitHubReviewsClient CI APIs", () => {
  test("downloads job logs from the documented job-id endpoint", async () => {
    let requested = "";
    globalThis.fetch = mockFetch(async (url) => {
      requested = String(url);
      return new Response("failing test output", { status: 200 });
    });
    const client = new GitHubReviewsClient({ token: "test-token" });
    expect(await client.getJobLogs("acme", "widgets", 399444496)).toBe("failing test output");
    expect(requested).toBe("https://api.github.com/repos/acme/widgets/actions/jobs/399444496/logs");
  });
});

/**
 * An expired/revoked `GITHUB_TOKEN` fails identically on every request.
 * The client must surface the 401 with credential guidance so operators can
 * renew the token (and so polling loops can stop re-reporting the same
 * permanent failure as a fresh event on every tick).
 */
describe("GitHubReviewsClient auth failure path", () => {
  test("an API 401 keeps the raw message and adds credential guidance", async () => {
    globalThis.fetch = mockFetch(async () => jsonResponse(401, { message: "Bad credentials" }));

    const client = new GitHubReviewsClient({ token: "expired-token" });
    try {
      await client.getPullRequest("acme", "widgets", 7);
      throw new Error("expected getPullRequest to reject");
    } catch (error) {
      expect((error as Error).message).toMatch(/^GitHub API error \(401\): Bad credentials\./);
      expect((error as Error).message).toContain("GITHUB_TOKEN");
    }
  });

  test("a conditionalGet 401 is reported the same way", async () => {
    globalThis.fetch = mockFetch(async () => jsonResponse(401, { message: "Bad credentials" }));

    const client = new GitHubReviewsClient({ token: "expired-token" });
    try {
      await client.conditionalGet("/repos/acme/widgets/pulls/7", "acme", "widgets");
      throw new Error("expected conditionalGet to reject");
    } catch (error) {
      expect((error as Error).message).toContain("GitHub API error (401): Bad credentials");
      expect((error as Error).message).toContain("GITHUB_TOKEN");
    }
  });

  test("isGitHubAuthError distinguishes credential failures from other API errors", () => {
    expect(isGitHubAuthError(new Error("GitHub API error (401): Bad credentials. Renew ..."))).toBe(
      true,
    );
    expect(isGitHubAuthError(new Error("No GitHub authentication configured."))).toBe(true);
    expect(
      isGitHubAuthError(
        new Error("GitHub API error (403): Resource not accessible by personal access token"),
      ),
    ).toBe(true);
    expect(
      isGitHubAuthError(
        new Error("GitHub API error (403): Resource not accessible by integration"),
      ),
    ).toBe(true);
    // Rate limits are transient, not credential failures.
    expect(isGitHubAuthError(new Error("GitHub API error (403): API rate limit exceeded"))).toBe(
      false,
    );
    expect(
      isGitHubAuthError(new Error("GitHub API error (403): You have triggered abuse detection")),
    ).toBe(false);
    // GitHub reuses 403 for non-credential conditions; these must keep the
    // normal capture/retry path instead of being hidden behind auth throttles.
    for (const detail of [
      "Repository was archived so is read-only.",
      "This issue is locked.",
      "Repository access blocked",
      "Forbidden",
    ]) {
      expect(isGitHubAuthError(new Error(`GitHub API error (403): ${detail}`))).toBe(false);
    }
    expect(isGitHubAuthError(new Error("GitHub API error (404): Not Found"))).toBe(false);
    expect(isGitHubAuthError(new Error("GitHub API error (500): Server Error"))).toBe(false);
    expect(isGitHubAuthError(null)).toBe(false);
  });

  test("isGitHubTransientError recognizes retryable upstream statuses only", () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      expect(isGitHubTransientError(new Error(`GitHub API error (${status}): Unknown error`))).toBe(
        true,
      );
    }
    expect(isGitHubTransientError(new Error("GitHub API error (401): Bad credentials"))).toBe(
      false,
    );
    expect(isGitHubTransientError(new Error("GitHub API error (404): Not Found"))).toBe(false);
    expect(isGitHubTransientError(new Error("GitHub API error (422): Validation Failed"))).toBe(
      false,
    );
    expect(isGitHubTransientError(new Error("GitHub API error (422): network policy"))).toBe(false);
    expect(isGitHubTransientError(null)).toBe(false);
  });

  test("a 403 rate limit is transient but a plain 403 is not", () => {
    expect(
      isGitHubTransientError(new Error("GitHub API error (403): API rate limit exceeded")),
    ).toBe(true);
    expect(
      isGitHubTransientError(
        new Error("GitHub API error (403): You have exceeded a secondary rate limit."),
      ),
    ).toBe(true);
    expect(
      isGitHubTransientError(new Error("GitHub API error (403): abuse detection mechanism")),
    ).toBe(true);
    expect(isGitHubTransientError(new Error("GitHub API error (403): Forbidden"))).toBe(false);
    expect(
      isGitHubTransientError(new Error("GitHub API error (403): Resource not accessible")),
    ).toBe(false);
  });

  test("transport failures are transient like fetchWithRetry treats them", () => {
    for (const message of [
      "fetch failed",
      "connect ECONNREFUSED 140.82.112.5:443",
      "getaddrinfo ENOTFOUND api.github.com",
      "socket hang up",
    ]) {
      expect(isGitHubTransientError(new Error(message))).toBe(true);
    }
    expect(isGitHubTransientError(new Error("Invalid private key"))).toBe(false);
  });

  test("parse failures are non-transient regardless of repo name", () => {
    for (const repo of ["network-tools", "timeout-tools", "widgets"]) {
      const what = `/repos/acme/${repo}/pulls/1`;
      let thrown: unknown;
      try {
        bodyParser(pullRequestInfoSchema, what)(null);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(GitHubUnexpectedResponseError);
      expect((thrown as Error).message).toContain(what);
      expect(isGitHubTransientError(thrown)).toBe(false);
    }
  });

  test("App-auth HTTP failures carry the status used for classification", async () => {
    // Without this the default 3 retries (1s/2s/4s backoff) make this test
    // exceed Bun's 5s timeout and add ~7s to every suite run.
    process.env.DEVINTERN_FETCH_MAX_RETRIES = "0";
    let fetchCalls = 0;
    globalThis.fetch = mockFetch(async () => {
      fetchCalls += 1;
      return jsonResponse(503, { message: "Service Unavailable" });
    });

    const { generateKeyPairSync } = await import("node:crypto");
    const { GitHubAppAuth } = await import("../src/lib/code-host/github/app-auth");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const appAuth = new GitHubAppAuth({
      appId: "1",
      privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    });
    try {
      await appAuth.getInstallationToken(42);
      throw new Error("expected getInstallationToken to reject");
    } catch (error) {
      expect((error as Error).message).toBe(
        "GitHub API error (503): Failed to create installation access token: Service Unavailable",
      );
      expect(isGitHubTransientError(error)).toBe(true);
      // A single attempt proves the retry backoff was disabled, not just that
      // the environment variable happened to be set somewhere.
      expect(fetchCalls).toBe(1);
    }
  });

  test("non-401 API errors keep the bare status message", async () => {
    globalThis.fetch = mockFetch(async () => jsonResponse(404, { message: "Not Found" }));

    const client = new GitHubReviewsClient({ token: "test-token" });
    try {
      await client.getPullRequest("acme", "widgets", 999);
      throw new Error("expected getPullRequest to reject");
    } catch (error) {
      expect((error as Error).message).toBe("GitHub API error (404): Not Found");
    }
  });
});

describe("GitHubReviewsClient.upsertMarkedIssueComment", () => {
  const MARKER = "<!-- marker -->";

  function recorder(comments: Array<{ id: number; body: string; user: { login: string } }>) {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    globalThis.fetch = mockFetch(async (url, init) => {
      const method = init?.method ?? "GET";
      const target = String(url);
      calls.push({ method, url: target, body: init?.body as string | undefined });
      if (target.endsWith("/user")) return jsonResponse(200, { login: "devintern-bot" });
      if (method === "GET") return jsonResponse(200, comments);
      return jsonResponse(200, { id: 99 });
    });
    return calls;
  }

  test("edits this credential's marked comment in place", async () => {
    const calls = recorder([
      { id: 1, body: `${MARKER}\nhuman copy`, user: { login: "alice" } },
      { id: 2, body: `${MARKER}\nold status`, user: { login: "Devintern-Bot" } },
    ]);
    const client = new GitHubReviewsClient({ token: "t", authMode: "token-only" });
    await client.upsertMarkedIssueComment("acme", "widgets", 7, MARKER, `${MARKER}\nnew`);
    const write = calls.at(-1)!;
    expect(write.method).toBe("PATCH");
    expect(write.url).toEndWith("/repos/acme/widgets/issues/comments/2");
    expect(JSON.parse(write.body!)).toEqual({ body: `${MARKER}\nnew` });
  });

  test("creates a comment when only other authors carry the marker", async () => {
    const calls = recorder([{ id: 1, body: `${MARKER}\nhuman copy`, user: { login: "alice" } }]);
    const client = new GitHubReviewsClient({ token: "t", authMode: "token-only" });
    await client.upsertMarkedIssueComment("acme", "widgets", 7, MARKER, `${MARKER}\nnew`);
    const write = calls.at(-1)!;
    expect(write.method).toBe("POST");
    expect(write.url).toEndWith("/repos/acme/widgets/issues/7/comments");
  });
});

describe("GitHubReviewsClient issue labels", () => {
  function recorder(status: number) {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    globalThis.fetch = mockFetch(async (url, init) => {
      calls.push({
        method: init?.method ?? "GET",
        url: String(url),
        body: init?.body as string | undefined,
      });
      return jsonResponse(status, status === 404 ? { message: "Label does not exist" } : []);
    });
    return calls;
  }

  test("adds labels with one POST", async () => {
    const calls = recorder(200);
    const client = new GitHubReviewsClient({ token: "t", authMode: "token-only" });
    await client.addIssueLabels("acme", "widgets", 7, ["needs-human-review"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toEndWith("/repos/acme/widgets/issues/7/labels");
    expect(JSON.parse(calls[0]!.body!)).toEqual({ labels: ["needs-human-review"] });
  });

  test("removes a label by its URL-encoded name", async () => {
    const calls = recorder(200);
    const client = new GitHubReviewsClient({ token: "t", authMode: "token-only" });
    await client.removeIssueLabel("acme", "widgets", 7, "needs review/human");
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.url).toEndWith("/repos/acme/widgets/issues/7/labels/needs%20review%2Fhuman");
  });

  test("removing an absent label (404) succeeds; other errors throw", async () => {
    recorder(404);
    const client = new GitHubReviewsClient({ token: "t", authMode: "token-only" });
    await client.removeIssueLabel("acme", "widgets", 7, "needs-human-review");
    recorder(403);
    await expect(client.removeIssueLabel("acme", "widgets", 7, "x")).rejects.toThrow(
      "GitHub API error (403)",
    );
  });
});
