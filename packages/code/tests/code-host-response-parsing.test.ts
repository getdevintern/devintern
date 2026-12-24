import { afterEach, describe, expect, spyOn, test, mock } from "bun:test";

import { BitbucketPRClient } from "../src/lib/code-host/bitbucket/pr-client";
import { upsertArtifactComment } from "../src/lib/code-host/github/artifact-comment";
import { createGitHubAttachmentUploader } from "../src/lib/code-host/github/attachment-uploader";
import {
  checkRollupForRef,
  listCheckRunsForRef,
  listLatestCommitStatuses,
} from "../src/lib/code-host/github/commit-checks";
import { GitHubPRClient } from "../src/lib/code-host/github/pr-client";
import { pullRequestReviewDecision } from "../src/lib/code-host/github/review-decision";
import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import { autoMergePr } from "../src/lib/review/auto-merge";
import type { AutoMergeOptions } from "../src/lib/review/auto-merge";
import { forkHeadRepoName } from "../src/lib/review/fork-head";
import { GitLabApi, gitLabErrorMessage } from "../src/lib/code-host/gitlab/api";
import { upsertArtifactNote } from "../src/lib/code-host/gitlab/artifact-note";
import { GitLabMRClient } from "../src/lib/code-host/gitlab/mr-client";
import { GitLabReviewsClient } from "../src/lib/code-host/gitlab/reviews";
import { createGitLabUploadAdapter } from "../src/lib/code-host/gitlab/upload-adapter";
import { GitLabWebhookAdminClient } from "../src/lib/code-host/gitlab/webhook-admin";
import { Utils } from "../src/lib/utils";
import type { RunArtifact } from "../src/lib/artifacts/types";

afterEach(() => {
  mock.restore();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Handler = (url: string, init?: RequestInit) => Response;

/** Route every `fetchWithRetry` call to `handler`. */
function respond(handler: Handler): void {
  spyOn(Utils, "fetchWithRetry").mockImplementation((async (url: unknown, init?: RequestInit) =>
    handler(String(url), init)) as typeof Utils.fetchWithRetry);
}

const prInfo = {
  repository: "o/r",
  title: "t",
  body: "b",
  sourceBranch: "feature",
  targetBranch: "main",
};

describe("GitHubPRClient", () => {
  const client = () => new GitHubPRClient("token");

  test("keeps a valid number when html_url is null", async () => {
    const urls: string[] = [];
    respond((url) => {
      urls.push(url);
      return url.endsWith("/labels") ? json([]) : json({ number: 7, html_url: null }, 201);
    });
    const result = await client().createPullRequest({ ...prInfo, labels: ["bot"] });
    expect(result.success).toBe(true);
    expect(result.url).toBeUndefined();
    expect(urls).toContain("https://api.github.com/repos/o/r/issues/7/labels");
  });

  test("keeps a valid html_url when number is null", async () => {
    respond(() => json({ number: null, html_url: "https://github.com/o/r/pull/7" }, 201));
    const result = await client().createPullRequest(prInfo);
    expect(result.url).toBe("https://github.com/o/r/pull/7");
  });

  test.each([
    ["a null html_url", { html_url: null }],
    ["an empty html_url", { html_url: "" }],
    ["a missing html_url", {}],
    ["a null element", null],
  ])("finds the open PR listed after %s", async (_name, bad) => {
    respond(() => json([bad, { html_url: "https://github.com/o/r/pull/9" }]));
    expect((await client().findOpenChangeRequest("o/r", "feature"))?.number).toBe(9);
  });

  test("reads branch state from a list with malformed elements", async () => {
    respond(() => json([null, "x", { state: "open" }]));
    expect(await client().getChangeRequestState("o/r", "feature")).toBe("open");
    respond(() => json([null, {}]));
    expect(await client().getChangeRequestState("o/r", "feature")).toBe("closed");
    respond(() => json({}));
    await expect(client().getChangeRequestState("o/r", "feature")).rejects.toThrow(
      "unexpected body",
    );
  });

  test("parses a snapshot whose optional fields are missing or null", async () => {
    respond(() =>
      json({ state: "open", head: { ref: "f", sha: "abc" }, base: { ref: "main" }, merged: null }),
    );
    expect(await client().getPullRequestSnapshot("o/r", 3)).toMatchObject({
      state: "open",
      headSha: "abc",
    });
    respond(() => json({ state: "open", head: null }));
    expect(await client().getPullRequestSnapshot("o/r", 3)).toBeNull();
  });

  test.each([{}, { private: null }, null])("visibility is unknown for %p", async (body) => {
    respond(() => json(body));
    expect(await client().getRepositoryVisibility("o/r")).toBeUndefined();
  });
});

describe("GitHubReviewsClient", () => {
  const client = () => new GitHubReviewsClient({ token: "token" });
  const comment = (id: number) => ({ id, body: "fix", user: { login: "alice" } });

  test("a malformed element does not end review-comment pagination early", async () => {
    respond((url) =>
      url.endsWith("page=1")
        ? json([null, ...Array.from({ length: 99 }, (_, i) => comment(i + 1))])
        : json([comment(500)]),
    );
    const comments = await client().getPullRequestReviewComments("o", "r", 1);
    expect(comments).toHaveLength(100);
    expect(comments.at(-1)?.id).toBe(500);
  });

  test("review comments tolerate null and missing fields and keep unknown ones", async () => {
    respond(() =>
      json([{ id: 1, user: { login: "a" }, line: null, original_line: 4, body: null, extra: 1 }]),
    );
    const [parsed] = await client().getPullRequestReviewComments("o", "r", 1);
    expect(parsed).toMatchObject({ line: null, original_line: 4, body: "", extra: 1 });
    expect(parsed?.in_reply_to_id).toBeUndefined();
  });

  test("getPullRequest keeps valid fields next to invalid ones", async () => {
    respond(() =>
      json({
        state: "open",
        body: null,
        title: 5,
        head: { ref: "f", sha: "abc", repo: null },
        base: { ref: "main", sha: "def" },
        mergeable_state: null,
        mergeable: true,
      }),
    );
    const pr = await client().getPullRequest("o", "r", 1);
    expect(pr).toMatchObject({ state: "open", title: "", head: { sha: "abc", repo: null } });
    expect(pr.mergeable_state).toBeUndefined();
    expect(pr.draft).toBeUndefined();
    expect(pr).toHaveProperty("mergeable", true);
  });

  test.each([
    [null, "an unavailable fork"],
    [{ full_name: "evil/r" }, "evil/r"],
    [{ full_name: "o/r" }, undefined],
  ])("fork guard for head.repo %p", async (repo, expected) => {
    respond(() => json({ state: "open", head: { ref: "main", sha: "a", repo } }));
    const pr = await client().getPullRequest("o", "r", 1);
    expect(forkHeadRepoName(pr.head.repo, "o/r")).toBe(expected as string | undefined);
  });

  test.each([null, {}, { id: null, user: null }])(
    "a posted comment with body %p is not reported as a failure",
    async (body) => {
      respond(() => json(body, 201));
      const reply = await client().replyToComment("o", "r", 1, 2, "done");
      expect(reply).toMatchObject({ id: 0, user: { login: "" } });
      const created = await client().createReviewComment({
        owner: "o",
        repo: "r",
        prNumber: 1,
        body: "b",
        commitId: "c",
        path: "a.ts",
        line: 1,
      });
      expect(created.id).toBe(0);
    },
  );

  test("an unreadable draft flag counts as a draft", async () => {
    respond(() => json({ state: "open", draft: "yes", head: { ref: "f", sha: "abc" } }));
    expect((await client().getPullRequest("o", "r", 1)).draft).toBe(true);
  });

  test.each(["many", "3", {}])(
    "changed_files %p keeps the rest of the PR and exceeds any file list",
    async (count) => {
      respond(() =>
        json({ number: 1, state: "open", head: { ref: "f", sha: "abc" }, changed_files: count }),
      );
      const pr = await client().getPullRequest("o", "r", 1);
      expect(pr.number).toBe(1);
      expect(pr.head.sha).toBe("abc");
      // Auto-merge refuses when `files.length < changed_files`.
      expect(3000 < (pr.changed_files ?? 0)).toBe(true);
    },
  );

  test.each([{}, { full_name: null }, { full_name: "" }, "o/r", 7])(
    "head repository %p keeps the rest of the PR and reads as a fork",
    async (repo) => {
      respond(() => json({ number: 1, state: "open", head: { ref: "f", sha: "abc", repo } }));
      const pr = await client().getPullRequest("o", "r", 1);
      expect(pr.number).toBe(1);
      expect(pr.head.ref).toBe("f");
      expect(pr.head.sha).toBe("abc");
      expect(forkHeadRepoName(pr.head.repo, "o/r")).toBeDefined();
      // Auto-merge and conflict resolution guard with `repo && full_name !== base`.
      expect(pr.head.repo?.full_name).toBeTruthy();
      expect(pr.head.repo?.full_name).not.toBe("o/r");
    },
  );

  test.each([null, undefined, "main"])("head %p keeps the PR and reads as a fork", async (head) => {
    respond(() => json({ number: 1, state: "open", head }));
    const pr = await client().getPullRequest("o", "r", 1);
    expect(pr.number).toBe(1);
    expect(forkHeadRepoName(pr.head.repo, "o/r")).toBeDefined();
  });

  test("a null head repository stays null", async () => {
    respond(() => json({ state: "open", head: { ref: "f", sha: "abc", repo: null } }));
    expect((await client().getPullRequest("o", "r", 1)).head.repo).toBeNull();
  });

  test("issue comments keep a null-author marker comment", async () => {
    respond(() => json([{ id: 1, body: "<!-- marker -->", user: null }, null]));
    const comments = await client().getIssueComments("o", "r", 1);
    expect(comments.map(({ body, user }) => ({ body, user }))).toEqual([
      { body: "<!-- marker -->", user: null },
    ]);
  });

  test("changed files keep a slot for an unreadable entry", async () => {
    respond(() => json([{ filename: "a.ts", status: "added" }, null, { filename: null }]));
    const files = await client().listPullRequestFiles("o", "r", 1);
    expect(files.map((file) => file.filename)).toEqual(["a.ts", "", ""]);
  });

  test("merge-gate reviews accept a null author", async () => {
    respond(() =>
      json([
        { state: "APPROVED", user: null },
        { state: "CHANGES_REQUESTED", user: { login: "bob" } },
      ]),
    );
    expect(await client().listPullRequestReviews("o", "r", 1)).toEqual([
      { state: "APPROVED", user: null },
      { state: "CHANGES_REQUESTED", user: { login: "bob" } },
    ]);
  });

  test.each<[string, unknown]>([
    ["a null element", null],
    ["a mistyped login", { state: "CHANGES_REQUESTED", user: { login: 5 } }],
    ["an empty login", { state: "CHANGES_REQUESTED", user: { login: "" } }],
    ["a mistyped user", { state: "CHANGES_REQUESTED", user: "bob" }],
    ["a missing user", { state: "CHANGES_REQUESTED" }],
    ["a null state", { state: null, user: { login: "bob" } }],
    ["a missing state", { user: { login: "bob" } }],
  ])("auto-merge does not proceed past a review with %s", async (_name, review) => {
    respond(() => json([review]));
    const getReviewDecision = mock();
    const merge = mock();
    const run = autoMergePr("https://github.com/o/r/pull/1", {
      policy: {},
      github: {
        getPullRequest: async () => ({
          state: "open",
          head: { ref: "f", sha: "abc", repo: { full_name: "o/r" } },
          base: { ref: "main", sha: "d" },
        }),
        listReviews: () => client().listPullRequestReviews("o", "r", 1),
        getReviewDecision,
        merge,
      },
    } as unknown as AutoMergeOptions);
    await expect(run).rejects.toThrow(
      "unexpected response for /repos/o/r/pulls/1/reviews?per_page=100&page=1",
    );
    expect(getReviewDecision).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });

  test("reviews, issue comments and reactions keep the valid elements", async () => {
    respond(() => json([null, { id: 1, user: { login: "a" }, content: "+1" }]));
    expect(await client().getReviews("o", "r", 1)).toHaveLength(1);
    expect(await client().getIssueComments("o", "r", 1)).toHaveLength(1);
    expect(await client().getCommentReactions("o", "r", 1)).toHaveLength(1);
    expect(await client().getIssueCommentReactions("o", "r", 1)).toHaveLength(1);
  });

  test("collaborator permission with a null role", async () => {
    respond(() => json({ permission: "write", role_name: null }));
    expect(await client().getCollaboratorPermission("o", "r", "a")).toEqual({
      permission: "write",
      roleName: undefined,
    });
  });

  test("an unusable permission body stays a failure, not a denial", async () => {
    respond(() => json(null));
    await expect(client().userHasPushAccessOrThrow("o", "r", "a")).rejects.toThrow(
      "unexpected response",
    );
  });

  test.each([
    [{ message: "boom" }, "GitHub API error (500): boom"],
    [{}, "GitHub API error (500): Oops"],
    [{ message: null }, "GitHub API error (500): Oops"],
  ])("error body %p keeps the message", async (body, expected) => {
    respond(() => new Response(JSON.stringify(body), { status: 500, statusText: "Oops" }));
    await expect(client().getReviews("o", "r", 1)).rejects.toThrow(expected);
  });

  test("combined status and workflow runs keep valid elements", async () => {
    respond(() =>
      json({
        state: "failure",
        total_count: 2,
        statuses: [null, { id: null, state: "failure", context: null }],
        workflow_runs: [null, { id: 3, status: "completed", conclusion: "failure", name: null }],
      }),
    );
    const { data } = await client().getCombinedStatus("o", "r", "sha");
    expect(data?.statuses).toMatchObject([{ id: 0, state: "failure" }]);
    expect(await client().getWorkflowRunsForSha("o", "r", "sha")).toMatchObject([
      { id: 3, conclusion: "failure" },
    ]);
  });

  test.each([
    ["a null state", { state: null }],
    ["a missing state", {}],
    ["an unexpected state", { state: "draft" }],
  ])("a PR with %s keeps the rest and is not auto-merged", async (_name, state) => {
    respond(() =>
      json({
        number: 1,
        ...state,
        head: { ref: "f", sha: "abc", repo: { full_name: "o/r" } },
        base: { ref: "main", sha: "d" },
      }),
    );
    const getPullRequest = () => client().getPullRequest("o", "r", 1);
    expect(await getPullRequest()).toMatchObject({
      number: 1,
      state: "unknown",
      head: { ref: "f", sha: "abc" },
      base: { ref: "main", sha: "d" },
    });
    const merge = mock();
    const result = await autoMergePr("https://github.com/o/r/pull/1", {
      policy: {},
      github: { getPullRequest, merge },
    } as unknown as AutoMergeOptions);
    expect(result).toMatchObject({ outcome: "skipped", message: "PR is unknown" });
    expect(merge).not.toHaveBeenCalled();
  });

  test.each([
    [{ state: "failure", total_count: 0, statuses: null }, "failure", 0],
    [{ state: "failure", total_count: 3 }, "failure", 3],
    [{ state: "pending", total_count: 1, statuses: "broken" }, "pending", 1],
    [{ state: "success", total_count: 2, statuses: null }, "error", 2],
    [{ state: "success", total_count: 2 }, "error", 2],
    [{ state: "success", total_count: 0, statuses: [] }, "success", 0],
  ])("combined status %p reads as %s", async (body, state, total) => {
    respond(() => json(body));
    const { data } = await client().getCombinedStatus("o", "r", "sha");
    expect(data).toMatchObject({ state, total_count: total, statuses: [] });
  });

  test("merge result and file content", async () => {
    respond(() => json({ merged: true, sha: null }));
    expect(
      (await client().mergePullRequest("o", "r", 1, { sha: "a", method: "squash" })).merged,
    ).toBe(true);
    respond(() => json({ path: "a", sha: "s", encoding: "base64", content: btoa("hello") }));
    expect(await client().getFileContent("o", "r", "a", "main")).toEqual({
      path: "a",
      sha: "s",
      content: "hello",
    });
  });

  test("bot username needs both a login and the Bot type", async () => {
    respond(() => json({ login: "app[bot]", type: "Bot" }));
    expect(await client().getBotUsername("o", "r")).toBe("app[bot]");
    respond(() => json({ login: "alice" }));
    expect(await client().getBotUsername("o", "r")).toBeNull();
  });
});

describe("GitHub commit checks and review decision", () => {
  const tokens = { getToken: async () => "token" };
  const getter = (data: unknown) => ({
    conditionalGet: (async () => ({
      data,
      notModified: false,
    })) as unknown as GitHubReviewsClient["conditionalGet"],
  });

  test("an unreadable check run stays in the list as not completed", async () => {
    const result = await listCheckRunsForRef(
      getter({ total_count: 2, check_runs: [{ id: 1, name: "ci", status: null }, { id: 2 }] }),
      "o",
      "r",
      "sha",
    );
    expect(result.complete).toBe(true);
    expect(result.checkRuns.map((run) => [run.status, run.conclusion])).toEqual([
      ["", null],
      ["", null],
    ]);
  });

  test("a missing total_count reads as incomplete", async () => {
    const result = await listLatestCommitStatuses(
      getter({ statuses: [{ id: 1, state: "success" }] }),
      "o",
      "r",
      "sha",
    );
    expect(result.complete).toBe(false);
  });

  test.each([
    [{ errors: [{ message: "denied" }] }, "denied"],
    [{ data: null, errors: [{ message: "denied" }, null] }, "denied; "],
    [
      {
        data: { repository: { object: { statusCheckRollup: null } } },
        errors: [{ message: "partial" }],
      },
      "partial",
    ],
    [{}, "no CI state"],
    [null, "unreadable CI state"],
    [
      { data: { repository: { object: { statusCheckRollup: null } } }, errors: "denied" },
      "unreadable",
    ],
    [
      {
        data: { repository: { object: { statusCheckRollup: null } } },
        errors: { message: "denied" },
      },
      "unreadable",
    ],
    [{ data: { repository: { object: { statusCheckRollup: { state: "SUCCESS" } } } } }, "no CI"],
  ])("rollup response %p throws", async (body, message) => {
    respond(() => json(body));
    await expect(checkRollupForRef(tokens, "o", "r", "sha")).rejects.toThrow(message);
  });

  test("a commit whose rollup is null or omitted has no checks", async () => {
    for (const object of [{ statusCheckRollup: null }, {}]) {
      respond(() => json({ data: { repository: { object } }, errors: [] }));
      expect(await checkRollupForRef(tokens, "o", "r", "sha")).toEqual({ state: null, total: 0 });
    }
  });

  test.each([
    [{ errors: [{ message: "denied" }] }, "denied"],
    [
      { data: { repository: { pullRequest: { reviewDecision: "APPROVED" } } }, errors: [{}] },
      "refused",
    ],
    [{ data: { repository: { pullRequest: {} } } }, "no review decision"],
    [{ data: { repository: { pullRequest: null } } }, "no review decision"],
    [null, "unreadable review decision"],
    [
      { data: { repository: { pullRequest: { reviewDecision: "APPROVED" } } }, errors: "denied" },
      "unreadable",
    ],
    [
      { data: { repository: { pullRequest: { reviewDecision: null } } }, errors: { message: "x" } },
      "unreadable",
    ],
  ])("review decision response %p throws", async (body, message) => {
    respond(() => json(body));
    await expect(pullRequestReviewDecision(tokens, "o", "r", 1)).rejects.toThrow(message);
  });

  test.each([null, "REVIEW_REQUIRED"])("review decision %p is returned", async (decision) => {
    respond(() => json({ data: { repository: { pullRequest: { reviewDecision: decision } } } }));
    expect(await pullRequestReviewDecision(tokens, "o", "r", 1)).toBe(decision);
  });
});

describe("GitHub artifacts", () => {
  test("finds the managed comment after a comment with a null author", async () => {
    let patched = "";
    const marker = "<!-- devintern:artifacts -->";
    const { ARTIFACT_COMMENT_MARKER } = await import("../src/lib/artifacts/publication");
    respond((url, init) => {
      if (init?.method === "PATCH") {
        patched = url;
        return json({ id: 2, html_url: null });
      }
      return json([
        { id: 1, body: null, user: null },
        { id: 2, body: ARTIFACT_COMMENT_MARKER, user: { login: "bot" } },
      ]);
    });
    const result = await upsertArtifactComment({
      token: "t",
      baseUrl: "https://api.github.com",
      repository: "o/r",
      number: 1,
      body: marker,
      authorLogin: "bot",
    });
    expect(result).toMatchObject({ status: "published", commentId: 2 });
    expect(patched).toBe("https://api.github.com/repos/o/r/issues/comments/2");
  });

  const artifact = { name: "a.png", mediaType: "image/png" } as RunArtifact;
  const upload = () =>
    createGitHubAttachmentUploader({ token: "ghp_x", repository: "o/r" }).upload(
      artifact,
      new Uint8Array(1),
    );

  test.each([
    [{ id: null }, "did not return a repository ID"],
    [{ id: 1, permissions: "nope" }, "read-only access"],
    [{ id: 1, permissions: { push: null } }, "read-only access"],
  ])("repository %p is refused", async (body, message) => {
    respond(() => json(body));
    await expect(upload()).rejects.toThrow(message);
  });

  test.each([
    [json({ url: null }, 201), "returned no attachment URL"],
    [json({ message: null }, 422), "validation failed"],
    [json({ message: "too\nsmall" }, 422), "too; small"],
  ])("upload response %p", async (response, message) => {
    respond((url) =>
      url.includes("uploads.github.com") ? response : json({ id: 1, permissions: null }),
    );
    await expect(upload()).rejects.toThrow(message);
  });
});

describe("GitLab", () => {
  const instance = "https://gitlab.example.com";
  const gitlab = (handler: Handler) =>
    new GitLabReviewsClient("token", instance, {
      fetch: async (input, init) => handler(String(input), init),
    });
  const project = {
    id: 5,
    path_with_namespace: "g/p",
    permissions: { project_access: null, group_access: { access_level: 40 } },
  };
  const mr = {
    iid: 1,
    title: "t",
    state: "opened",
    sha: "abc",
    source_branch: "f",
    target_branch: "main",
    source_project_id: 5,
    target_project_id: 5,
    web_url: "u",
  };

  test("polling snapshot keeps valid notes and reviewers next to malformed ones", async () => {
    const client = gitlab((url) => {
      if (url.endsWith("/user")) return json({ id: 99 });
      if (url.includes("/discussions"))
        return json([
          null,
          { id: "empty", notes: null },
          {
            id: "d1",
            notes: [
              null,
              { id: 3, author: null },
              { id: 4, author: { id: 7 }, body: "please", resolvable: true, resolved: null },
            ],
          },
        ]);
      return json({ ...mr, merged_at: null, diff_refs: null, reviewers: [null, { id: 7 }] });
    });
    const snapshot = await client.getPollingSnapshot(5, 1);
    expect(snapshot.assignedReviewerIds).toEqual([7]);
    expect(snapshot.feedback).toMatchObject([{ discussionId: "d1", noteId: 4 }]);
    expect(snapshot.mergeability).toBe("unknown");
  });

  test.each([
    [{ ...mr, source_project_id: "5" }, project, "Fork merge requests"],
    [
      mr,
      { ...project, permissions: { group_access: { access_level: null } } },
      "Developer-or-higher",
    ],
    [mr, project, "cannot push"],
  ])("unreadable access fields deny (%#)", async (mergeRequest, projectBody, message) => {
    const client = gitlab((url) => {
      if (url.includes("/branches/")) return json({ name: "f", can_push: null });
      if (url.includes("/merge_requests/")) return json(mergeRequest);
      return json(projectBody);
    });
    await expect(client.getChangeRequest("g/p", 1)).rejects.toThrow(message);
  });

  test("CI snapshot keeps a failed job whose other fields are malformed", async () => {
    const client = gitlab((url) => {
      if (url.includes("/jobs")) return json([null, { id: null, status: "failed", name: null }]);
      if (url.includes("/statuses")) return json([{ id: 9, status: "failed", target_url: 4 }]);
      if (url.includes("/pipelines")) return json([{ id: 1, status: "success", web_url: null }]);
      return json(project);
    });
    const snapshot = await client.getCiSnapshot("g/p", "abc");
    expect(snapshot.state).toBe("failure");
    expect(snapshot.failures).toHaveLength(2);
  });

  test.each([
    ["a null job", [null], [], undefined],
    ["a null status entry", [], [null], undefined],
    ["a mistyped job status", [{ id: 2, name: "test", status: 7 }], [], undefined],
    ["a mistyped status field", [], [{ id: 9, status: false }], undefined],
    ["a null pipeline entry", [], [], [null]],
    ["an array pipeline entry", [], [], [[1]]],
    ["a successful pipeline with an unreadable id", [], [], [{ id: null, status: "success" }]],
    [
      "a failed pipeline with an unreadable id",
      [],
      [],
      [
        { id: null, status: "failed" },
        { id: 1, status: "success" },
      ],
    ],
  ])(
    "CI snapshot is not success with %s next to a successful pipeline",
    async (_name, jobs, statuses, pipelines) => {
      const urls: string[] = [];
      const client = gitlab((url) => {
        urls.push(url);
        if (url.includes("/jobs")) return json(jobs);
        if (url.includes("/statuses")) return json(statuses);
        if (url.includes("/pipelines")) return json(pipelines ?? [{ id: 1, status: "success" }]);
        return json(project);
      });
      const snapshot = await client.getCiSnapshot("g/p", "abc");
      expect(snapshot.state).toBe("unknown");
      expect(snapshot.failures).toEqual([]);
      expect(urls.some((url) => url.includes("/pipelines/0/jobs"))).toBe(false);
    },
  );

  test.each([
    ["a null pipeline entry", [null]],
    ["an array pipeline entry", [[1]]],
  ])("CI snapshot with only %s does not request jobs for id 0", async (_name, pipelines) => {
    const urls: string[] = [];
    const client = gitlab((url) => {
      urls.push(url);
      if (url.includes("/jobs")) return json([]);
      if (url.includes("/statuses")) return json([]);
      if (url.includes("/pipelines")) return json(pipelines);
      return json(project);
    });
    const snapshot = await client.getCiSnapshot("g/p", "abc");
    expect(snapshot.state).toBe("unknown");
    expect(snapshot.failures).toEqual([]);
    expect(urls.some((url) => url.includes("/jobs"))).toBe(false);
  });

  test("CI snapshot still reports success when every entry is readable", async () => {
    const client = gitlab((url) => {
      if (url.includes("/jobs")) return json([{ id: 2, name: "test", status: "success" }]);
      if (url.includes("/statuses")) return json([{ id: 9, status: "success" }]);
      if (url.includes("/pipelines")) return json([{ id: 1, status: "success" }]);
      return json(project);
    });
    const snapshot = await client.getCiSnapshot("g/p", "abc");
    expect(snapshot.state).toBe("success");
  });

  test.each([
    [{ access_level: 30 }, 30],
    [{ access_level: null }, null],
    [{}, null],
  ])("member %p has level %p", async (body, level) => {
    const client = gitlab(() => json(body));
    expect(await client.getMemberAccessLevelOrThrow(5, 7)).toBe(level);
  });

  test.each([
    [{ message: "nope" }, "nope"],
    [{ error: "bad" }, "bad"],
    [{ message: ["taken"] }, '["taken"]'],
    [{}, "409 Conflict"],
    [null, "409 Conflict"],
  ])("error body %p", async (body, detail) => {
    const response = () =>
      new Response(JSON.stringify(body), { status: 409, statusText: "Conflict" });
    await expect(gitlab(response).assertHeadSha(5, 1, "abc")).rejects.toThrow(
      `GitLab API error (409): ${detail}`,
    );
    expect(await gitLabErrorMessage(response())).toBe(
      detail === "409 Conflict" ? detail : `409 ${detail}`,
    );
  });

  test("MR client keeps valid labels and recovers the matching MR from a mixed list", async () => {
    let applied: unknown;
    respond((url, init) => {
      if (url.includes("/labels?")) return json([null, { name: null }, { name: "Bot" }]);
      if (url.includes("/branches/")) return json({});
      if (init?.method === "PUT") {
        applied = JSON.parse(String(init.body));
        return json({});
      }
      if (init?.method === "POST") return json({ message: "exists" }, 409);
      if (url.includes("/merge_requests?"))
        return json([
          null,
          {
            iid: 4,
            web_url: null,
            source_branch: "feature",
            target_branch: "main",
            source_project_id: 5,
            target_project_id: 5,
            labels: [null, "other"],
          },
        ]);
      return json({ id: 5, path_with_namespace: "g/p", default_branch: null, visibility: null });
    });
    const result = await new GitLabMRClient("token").createPullRequest({
      ...prInfo,
      repository: "g/p",
      labels: ["bot"],
    });
    expect(result.success).toBe(true);
    expect(result.changeRequest?.number).toBe(4);
    expect(result.url).toBeUndefined();
    expect(result.message).toBe("Merge request already exists: null");
    expect(applied).toEqual({ add_labels: "Bot" });
  });

  test.each([null, undefined])(
    "a created MR with iid %p gets no fabricated number",
    async (iid) => {
      const writes: string[] = [];
      respond((url, init) => {
        if (url.includes("/labels?")) return json([]);
        if (url.includes("/branches/")) return json({});
        if (init?.method) {
          writes.push(`${init.method} ${url}`);
          return json({ iid, web_url: "https://gitlab.com/g/p/-/merge_requests/3" }, 201);
        }
        return json({ id: 5, path_with_namespace: "g/p" });
      });
      const result = await new GitLabMRClient("token").createPullRequest({
        ...prInfo,
        repository: "g/p",
        artifactComment: "artifacts",
      });
      expect(result.success).toBe(true);
      expect(result.url).toBe("https://gitlab.com/g/p/-/merge_requests/3");
      expect(result.changeRequest).toBeUndefined();
      expect(result.warnings).toContain(
        "GitLab returned no merge request IID; artifacts were not published",
      );
      expect(writes).toEqual(["POST https://gitlab.com/api/v4/projects/5/merge_requests"]);
    },
  );

  test("an existing MR without an iid is not labelled", async () => {
    const methods: string[] = [];
    respond((url, init) => {
      if (url.includes("/labels?")) return json([{ name: "bot" }]);
      if (url.includes("/branches/")) return json({});
      if (init?.method) {
        methods.push(init.method);
        return json({ message: "exists" }, 409);
      }
      if (url.includes("/merge_requests?"))
        return json([
          {
            web_url: "u",
            source_branch: "feature",
            target_branch: "main",
            source_project_id: 5,
            target_project_id: 5,
          },
        ]);
      return json({ id: 5, path_with_namespace: "g/p" });
    });
    const result = await new GitLabMRClient("token").createPullRequest({
      ...prInfo,
      repository: "g/p",
      labels: ["bot"],
    });
    expect(result.success).toBe(true);
    expect(result.warnings).toContain(
      "GitLab returned no merge request IID; labels were not applied",
    );
    expect(methods).toEqual(["POST"]);
  });

  test("artifact note search skips malformed notes", async () => {
    const { ARTIFACT_COMMENT_MARKER } = await import("../src/lib/artifacts/publication");
    let method = "";
    respond((url, init) => {
      if (url.endsWith("/user")) return json({ id: 3 });
      if (init?.method) {
        method = init.method;
        return json({ id: 8 });
      }
      return json([null, { id: 8, body: ARTIFACT_COMMENT_MARKER, author: { id: 3 } }]);
    });
    const result = await upsertArtifactNote({
      api: new GitLabApi({ token: "t", instanceUrl: instance }),
      projectId: 5,
      mergeRequestIid: 1,
      webUrl: "https://x/mr/1",
      body: "b",
    });
    expect(result).toMatchObject({ status: "published", commentId: 8 });
    expect(method).toBe("PUT");
  });

  test("upload adapter tolerates null optional fields", async () => {
    respond((url) =>
      url.endsWith("/uploads")
        ? json({ id: null, url: null, full_path: "/-/project/5/uploads/h/a.png" }, 201)
        : json({ id: 5, path_with_namespace: "g/p", visibility: null }),
    );
    const result = await createGitLabUploadAdapter({
      token: "t",
      instanceUrl: instance,
      projectPath: "g/p",
    }).upload({ name: "a.png", mediaType: "image/png" } as RunArtifact, new Uint8Array(1));
    expect(result.url).toBe(`${instance}/-/project/5/uploads/h/a.png`);
  });

  test("hook listing keeps valid hooks", async () => {
    const admin = new GitLabWebhookAdminClient("token", instance, {
      fetch: (async () =>
        json([
          null,
          { id: "x" },
          { id: 2, url: "https://h", name: null },
        ])) as unknown as typeof fetch,
    });
    expect(await admin.listHooks(5)).toEqual([{ id: 2, url: "https://h", name: undefined }]);
  });
});

describe("BitbucketPRClient", () => {
  test.each([
    [{ is_private: true }, "private"],
    [{ is_private: false }, "public"],
    [{ is_private: null }, undefined],
    [null, undefined],
  ])("visibility of %p is %p", async (body, expected) => {
    respond(() => json(body));
    expect(await new BitbucketPRClient("t", "ws").getRepositoryVisibility("r")).toBe(
      expected as "private" | "public" | undefined,
    );
  });
});
