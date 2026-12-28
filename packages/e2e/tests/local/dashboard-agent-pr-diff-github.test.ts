/**
 * `GET /api/agent-prs/diff`, `/discussion` and `/summary` for a PR a real worker run opened
 * on an offline GitHub (`lib/observability/dashboard-pr-diff.ts` and the
 * `code-host/github/pr-{diff,discussion}.ts` readers), through the built CLI's
 * standalone dashboard over the worker's database.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentPrReader } from "../../helpers/agent-pr-dashboard";
import { DashboardFixture } from "../../helpers/dashboard";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { tokenResidue } from "../../helpers/tracker-forge-pr";
import { FakeGitHubPrDiffPulls } from "../../providers/fake-github-pr-diff";
import type { FakeGitHubDiffFile, FakeGitHubPrView } from "../../providers/fake-github-pr-diff";

const QUERY = { provider: "github", repo: "e2e-org/fixture", number: "7" };
const PR_URL = "https://github.com/e2e-org/fixture/pull/7";
const NO_CREDENTIALS = "No GitHub token or GitHub App is configured for this repository.";
const UNREADABLE = "The code host sent a response the dashboard could not read.";
const UPSTREAM = "E2E-UPSTREAM-BODY";
const PATCH = '@@ -1 +1 @@\n-export const greeting = "Hello";\n+export const greeting = "Hi";';
const HUGE_PATCH = `@@ -0,0 +1 @@\n+${"x".repeat(200 * 1024)}`;

function file(filename: string, extra: Partial<FakeGitHubDiffFile> = {}): FakeGitHubDiffFile {
  return { filename, status: "modified", additions: 1, deletions: 1, patch: PATCH, ...extra };
}

/** Six files with distinct shapes, then filler up to `count`. */
function diffFiles(count: number): FakeGitHubDiffFile[] {
  const noText = { additions: 0, deletions: 0, patch: undefined };
  const shaped = [
    file("src/greeting.ts"),
    file("new.ts", { status: "added", deletions: 0 }),
    file("gone.ts", { status: "removed", additions: 0 }),
    file("moved.ts", { status: "renamed", previous_filename: "old.ts", ...noText }),
    file("logo.png", noText),
    file("lock.json", { additions: 9000, patch: undefined }),
    file("huge.txt", { patch: HUGE_PATCH }),
  ];
  const filler = Array.from({ length: count - shaped.length }, (_, i) => file(`filler/${i}.ts`));
  return [...shaped, ...filler];
}

const comment = (id: number, login: string, body: string, minute: number) => ({
  id,
  user: { login },
  body,
  created_at: `2026-01-01T00:0${minute}:00Z`,
});

function prView(): FakeGitHubPrView {
  const review = (id: number, state: string, body: string, minute: number) => ({
    id,
    user: { login: "e2e-reviewer" },
    state,
    body,
    submitted_at: state === "PENDING" ? null : `2026-01-01T00:0${minute}:00Z`,
  });
  const line = (id: number, minute: number, extra: Record<string, unknown>) => ({
    ...comment(id, "e2e-reviewer", `line note ${id}`, minute),
    path: "src/greeting.ts",
    ...extra,
  });
  return {
    files: diffFiles(105),
    commentPages: [
      [comment(1, "alice", "First page comment", 1)],
      [comment(2, "bob", "Second page comment", 4)],
    ],
    reviews: [
      review(11, "APPROVED", "Looks good", 2),
      // A private draft and an empty grouping review are both left out.
      review(12, "PENDING", "draft", 3),
      review(13, "COMMENTED", "", 3),
    ],
    lineComments: [line(21, 3, { line: 1 }), line(22, 5, { line: null, original_line: 3 })],
  };
}

/** A worker run that opened PR #7, stopped, with the fake serving its diff view. */
async function openViewedPr(offline: GitHubOfflineWorker): Promise<FakeGitHubPrDiffPulls> {
  await offline.setup();
  await offline.openAgentPr();
  await offline.worker.stop();
  const github = offline.github as FakeGitHubPrDiffPulls;
  github.view = prView();
  github.requests.length = 0;
  return github;
}

const viewedWorker = () =>
  new GitHubOfflineWorker({
    createFake: (bare, base) => new FakeGitHubPrDiffPulls(bare, base),
  });

describe.skipIf(!existsSync(cliPath))("dashboard agent PR diff: GitHub", () => {
  test("serves the diff and discussion with the repository's own token", async () => {
    const offline = viewedWorker();
    let dashboard: DashboardFixture | undefined;
    try {
      const github = await openViewedPr(offline);
      const { worker } = offline;
      // Only the repo's `[repos.env]` token works now; the process still has the old one.
      const oldToken = github.token;
      github.token = `ghp_e2erepo${randomUUID().replaceAll("-", "")}`;
      const toml = join(worker.workspaceDir, "workspace.toml");
      const original = readFileSync(toml, "utf8");
      appendFileSync(toml, `\n[repos.env]\nGITHUB_TOKEN = "${github.token}"\n`);

      dashboard = await DashboardFixture.start(worker);
      // The list says what the PR is about, from the task and not the code host.
      const listed = await fetch(`${dashboard.baseUrl}/api/agent-prs`);
      expect(await listed.json()).toMatchObject({
        prs: [{ prUrl: PR_URL, title: "Expand the greeting" }],
      });

      const reader = new AgentPrReader(dashboard.baseUrl);
      const summary = await reader.get("summary", QUERY);
      expect(summary).toMatchObject({
        status: 200,
        body: {
          prUrl: PR_URL,
          state: "open",
          title: "Expand the greeting",
          latestRun: { origin: expect.any(String), status: "succeeded" },
        },
      });
      expect(github.requests).toEqual([]);

      const diff = await reader.get("diff", QUERY);
      expect(diff.status, dashboard.stderr).toBe(200);
      expect(diff.body).toMatchObject({
        available: true,
        prUrl: PR_URL,
        totalFiles: 105,
        moreFiles: false,
      });
      const files = diff.body.files as Array<Record<string, unknown>>;
      expect(files.map((entry) => entry.path)).toEqual(diffFiles(105).map((f) => f.filename));
      expect(files[0]).toEqual({
        path: "src/greeting.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: `diff --git a/src/greeting.ts b/src/greeting.ts\n--- a/src/greeting.ts\n+++ b/src/greeting.ts\n${PATCH}\n`,
      });
      expect(files[1]).toMatchObject({ status: "added" });
      expect(files[1]!.patch).toContain("--- /dev/null");
      expect(files[2]).toMatchObject({ status: "deleted" });
      expect(files[2]!.patch).toContain("+++ /dev/null");
      expect(files.slice(3, 7).map((f) => [f.path, f.oldPath, f.omitted, "patch" in f])).toEqual([
        ["moved.ts", "old.ts", "no-content", false],
        ["logo.png", undefined, "binary", false],
        ["lock.json", undefined, "too-large", false],
        ["huge.txt", undefined, "too-large", false],
      ]);
      expect(files[104]!.patch).toContain("b/filler/97.ts");
      expect(github.requests.map((r) => `${r.path}${r.query} ${r.status}`)).toEqual([
        "/repos/e2e-org/fixture/pulls/7 200",
        "/repos/e2e-org/fixture/pulls/7/files?per_page=100&page=1 200",
        "/repos/e2e-org/fixture/pulls/7/files?per_page=100&page=2 200",
      ]);

      const discussion = await reader.get("discussion", QUERY);
      expect(discussion.status).toBe(200);
      expect(github.created!.body).not.toBe("");
      expect(discussion.body).toMatchObject({
        available: true,
        prUrl: PR_URL,
        description: github.created!.body,
        descriptionTruncated: false,
        commentsTruncated: false,
        errors: [],
      });
      const inline = { kind: "inline", author: "e2e-reviewer", path: "src/greeting.ts" };
      expect(discussion.body.comments).toMatchObject([
        { id: "conversation-1", kind: "conversation", author: "alice" },
        { id: "review-11", kind: "review", reviewState: "approved", body: "Looks good" },
        { id: "inline-21", line: 1, ...inline },
        { id: "conversation-2", author: "bob", body: "Second page comment" },
        { id: "inline-22", line: 3, outdated: true, ...inline },
      ]);
      expect(discussion.body.comments as unknown[]).toHaveLength(5);
      expect(github.requests.every((r) => r.status === 200)).toBe(true);
      expect(github.unexpectedRequests).toEqual([]);

      // More files than the dashboard lists: three pages, the rest only counted.
      github.view!.files = diffFiles(305);
      const capped = await reader.get("diff", QUERY);
      expect(capped.body).toMatchObject({ totalFiles: 305, moreFiles: true });
      expect(capped.body.files as unknown[]).toHaveLength(300);

      // The repo entry's token is what was sent: without it, the old one is refused.
      writeFileSync(toml, original);
      const refused = await reader.get("diff", QUERY);
      expect(refused.status).toBe(502);
      expect(refused.body).toEqual({
        error: "GitHub answered 401: the configured token was rejected.",
        prUrl: PR_URL,
      });

      await dashboard.stop();
      const exposed = [...reader.bodies, dashboard.stdout, dashboard.stderr];
      const secrets = [oldToken, `${github.token}`];
      // workspace.toml, which stored the repo token, has been restored.
      expect(tokenResidue(worker, secrets, exposed)).toEqual([]);
    } finally {
      await dashboard?.stop();
      await offline.dispose();
    }
  }, 120_000);

  test("answers bad queries, unknown PRs, missing credentials and host errors safely", async () => {
    const offline = viewedWorker();
    let dashboard: DashboardFixture | undefined;
    try {
      const github = await openViewedPr(offline);
      const { worker } = offline;
      dashboard = await DashboardFixture.start(worker);
      const reader = new AgentPrReader(dashboard.baseUrl);

      const badQueries: Array<Record<string, string>> = [
        {},
        { repo: QUERY.repo, number: "7" },
        { provider: "github", number: "7" },
        { provider: "github", repo: QUERY.repo },
        ...["0", "-1", "1.5", "seven"].map((number) => ({ ...QUERY, number })),
      ];
      const unknownPrs = [
        { ...QUERY, number: "8" },
        { ...QUERY, repo: "e2e-org/other" },
        { ...QUERY, provider: "gitlab" },
        { ...QUERY, instance: "https://github.example.invalid" },
      ];
      for (const view of ["diff", "discussion", "summary"] as const) {
        for (const query of badQueries) {
          expect(await reader.get(view, query), JSON.stringify(query)).toMatchObject({
            status: 400,
            body: { error: "provider, repo, and a positive number are required" },
          });
        }
        for (const query of unknownPrs) {
          expect(await reader.get(view, query), JSON.stringify(query)).toMatchObject({
            status: 404,
            body: { error: "no such agent PR" },
          });
        }
        // The Host check refuses a rebound name before anything is read.
        const rebound = await reader.get(view, QUERY, {
          headers: { Host: `attacker.example:${dashboard.port}` },
        });
        expect(rebound.status).toBe(403);
        expect(rebound.body.error).toStartWith("forbidden host");
        const crossWrite = await reader.get(view, QUERY, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        });
        expect(crossWrite).toMatchObject({
          status: 403,
          body: { error: "forbidden: cross-origin request" },
        });
      }
      expect(github.requests).toEqual([]);

      // A cross-origin GET is answered, but with no CORS header a page cannot read it.
      const crossRead = await reader.get("diff", QUERY, {
        headers: { Origin: "https://evil.example" },
      });
      expect(crossRead).toMatchObject({ status: 200, allowOrigin: null });

      // The instance the row was recorded with, and repo names in any case, match.
      const exact = { ...QUERY, repo: "E2E-Org/Fixture", instance: "https://github.com" };
      expect((await reader.get("diff", exact)).body.available).toBe(true);

      // Host failures on the files route: our wording only, and the discussion still loads.
      const hostErrors = [
        [500, "GitHub answered 500."],
        [403, "GitHub answered 403: the token lacks access, or the rate limit is exhausted."],
      ] as const;
      for (const [status, error] of hostErrors) {
        github.failures.set("files", { status, body: `${UPSTREAM} ${github.token}` });
        const failed = await reader.get("diff", QUERY);
        expect(failed.status).toBe(502);
        expect(failed.body).toEqual({ error, prUrl: PR_URL });
      }
      expect((await reader.get("discussion", QUERY)).body).toMatchObject({
        available: true,
        errors: [],
      });

      github.failures.set("files", { status: 200, body: `{"${UPSTREAM}":` });
      expect((await reader.get("diff", QUERY)).body).toEqual({ error: UNREADABLE, prUrl: PR_URL });
      github.failures.clear();

      // A failing comment list loses only that list; the diff is its own request.
      github.failures.set("comments", { status: 500, body: `${UPSTREAM} ${github.token}` });
      const partial = await reader.get("discussion", QUERY);
      expect(partial.status).toBe(200);
      expect(partial.body).toMatchObject({
        available: true,
        description: github.created!.body,
        errors: ["Comments: GitHub answered 500."],
      });
      expect((partial.body.comments as Array<{ id: string }>).map((c) => c.id)).toEqual([
        "review-11",
        "inline-21",
        "inline-22",
      ]);
      expect((await reader.get("diff", QUERY)).body.available).toBe(true);
      expect(dashboard.stderr).not.toContain(UPSTREAM);
      await dashboard.stop();
      const firstOutput = [dashboard.stdout, dashboard.stderr];

      // No token anywhere, and no App: the PR is still listed, but never read.
      github.requests.length = 0;
      dashboard = await DashboardFixture.start(worker, { env: { GITHUB_TOKEN: "" } });
      const anonymous = new AgentPrReader(dashboard.baseUrl);
      for (const view of ["diff", "discussion"] as const) {
        const unavailable = await anonymous.get(view, QUERY);
        expect(unavailable.status).toBe(200);
        expect(unavailable.body).toEqual({
          available: false,
          prUrl: PR_URL,
          reason: NO_CREDENTIALS,
        });
      }
      // What the page heads itself with needs no credentials.
      expect(await anonymous.get("summary", QUERY)).toMatchObject({
        status: 200,
        body: { state: "open", title: "Expand the greeting" },
      });
      expect(github.requests).toEqual([]);

      await dashboard.stop();
      const exposed = [
        ...reader.bodies,
        ...anonymous.bodies,
        ...firstOutput,
        dashboard.stdout,
        dashboard.stderr,
      ];
      expect(tokenResidue(worker, [github.token], exposed)).toEqual([]);
      expect(exposed.join("")).not.toContain(UPSTREAM);
    } finally {
      await dashboard?.stop();
      await offline.dispose();
    }
  }, 120_000);
});
