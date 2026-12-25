/**
 * `GET /api/agent-prs/diff` and `/discussion` for a Bitbucket pull request a
 * real worker run opened (`lib/observability/dashboard-pr-diff.ts` and the
 * `code-host/bitbucket/pr-{diff,discussion}.ts` readers), through the built
 * CLI's standalone dashboard. All HTTP(S) that is not for the Bitbucket fake
 * goes to a recording proxy that refuses it.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AgentPrReader } from "../../helpers/agent-pr-dashboard";
import { DashboardFixture } from "../../helpers/dashboard";
import { installGitlabGitRewrite } from "../../helpers/gitlab-worker-follow-up";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { agentPrs, redactSecrets, releaseAll, tokenResidue } from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeBitbucket } from "../../providers/fake-bitbucket";
import type { FakeBitbucketPrReads } from "../../providers/fake-bitbucket-pr-reads";

const PRELOAD = resolve(import.meta.dir, "../../helpers/bitbucket-api-redirect-preload.cjs");
const UPSTREAM = "E2E-UPSTREAM-BODY";
/** Shares the API host as a string prefix, so a loose origin check would accept it. */
const FOREIGN_ORIGIN = "https://api.bitbucket.org.e2e-foreign.invalid";
const REPO_ROUTE = "/2.0/repositories/e2e-ws/fixture";
const PR_ROUTE = `${REPO_ROUTE}/pullrequests/7`;
const SPEC = "e2e-head..e2e-base";
const QUERY = { provider: "bitbucket", repo: "e2e-ws/fixture", number: "7" };

/** One raw-diff chunk per file, in the git format Bitbucket sends. */
const PATCHES = {
  modified:
    "diff --git a/src/greeting.ts b/src/greeting.ts\nindex 1111111..2222222 100644\n--- a/src/greeting.ts\n+++ b/src/greeting.ts\n@@ -1 +1,2 @@\n-Hello\n+Hi\n+there\n",
  added:
    "diff --git a/new.ts b/new.ts\nnew file mode 100644\nindex 0000000..3333333\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+new\n",
  deleted:
    "diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\nindex 4444444..0000000\n--- a/gone.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-gone\n-too\n",
  renamed:
    "diff --git a/old.ts b/moved.ts\nsimilarity index 80%\nrename from old.ts\nrename to moved.ts\nindex 5555555..6666666 100644\n--- a/old.ts\n+++ b/moved.ts\n@@ -1 +1 @@\n-old\n+moved\n",
  binary:
    "diff --git a/logo.png b/logo.png\nindex 7777777..8888888 100644\nBinary files a/logo.png and b/logo.png differ\n",
};

function stat(status: string, added: number, removed: number, from?: string, to?: string) {
  const side = (path?: string) => (path ? { type: "commit_file", path } : null);
  return {
    type: "diffstat",
    status,
    lines_added: added,
    lines_removed: removed,
    old: side(from),
    new: side(to),
  };
}

function comment(id: number, body: string, extra: Record<string, unknown> = {}) {
  return {
    type: "pullrequest_comment",
    id,
    content: { raw: body, markup: "markdown" },
    user: { display_name: "E2E Reviewer" },
    created_on: `2026-01-01T00:00:0${id}.000000+00:00`,
    deleted: false,
    pending: false,
    ...extra,
  };
}

/** The dashboard's form of {@link comment}. */
function shown(id: number, body: string, inline?: { path: string; line: number }) {
  return {
    id: `comment-${id}`,
    kind: inline ? "inline" : "conversation",
    author: "E2E Reviewer",
    createdAt: `2026-01-01T00:00:0${id}.000000+00:00`,
    body,
    ...inline,
  };
}

function seededReads(description: string): FakeBitbucketPrReads {
  return {
    description,
    diffstatPages: [
      [
        stat("modified", 2, 1, "src/greeting.ts", "src/greeting.ts"),
        stat("added", 1, 0, undefined, "new.ts"),
      ],
      [
        stat("removed", 0, 2, "gone.ts"),
        stat("renamed", 1, 1, "old.ts", "moved.ts"),
        stat("modified", 0, 0, "logo.png", "logo.png"),
      ],
    ],
    rawDiff: Object.values(PATCHES).join(""),
    commentPages: [
      [
        comment(1, "A conversation comment"),
        comment(2, "Withdrawn", { deleted: true }),
        comment(3, "On a new line", { inline: { path: "src/greeting.ts", from: null, to: 2 } }),
      ],
      [
        comment(4, "Unpublished draft", { pending: true }),
        comment(5, "On a removed line", { inline: { path: "gone.ts", from: 1, to: null } }),
        comment(6, "A closing comment"),
      ],
    ],
  };
}

interface BitbucketPr {
  bitbucket: FakeBitbucket;
  proxy: RecordingProxy;
  reader: AgentPrReader;
  /** Description the worker's run gave the pull request. */
  description: string;
  /** Drop the repository's own token from `workspace.toml`. */
  removeRepoToken: () => void;
}

/**
 * Let a worker run open the pull request, stop the worker, and serve the
 * dashboard over its state. By then Bitbucket accepts only a new token that
 * the repository's `[repos.env]` holds; `processToken` is what the dashboard
 * process has. Ends with the checks every read must pass: no other egress, no
 * unexpected or unauthorized request, no token or upstream text anywhere.
 */
async function withBitbucketPr(
  processToken: "revoked" | "none",
  scenario: (pr: BitbucketPr) => Promise<void>,
): Promise<void> {
  const worker = new WorkerFixture({ rootPrefix: "devintern-e2e-bitbucket-dashboard-" });
  const secrets: string[] = [];
  let bitbucket: FakeBitbucket | undefined;
  let proxy: RecordingProxy | undefined;
  let dashboard: DashboardFixture | undefined;
  let failure: unknown;
  try {
    bitbucket = new FakeBitbucket();
    secrets.push(bitbucket.token);
    proxy = await startRecordingProxy();
    await worker.prepare();
    const tomlPath = join(worker.workspaceDir, "workspace.toml");
    const toml = readFileSync(tomlPath, "utf8").replace(
      `remote = "${worker.remote}"`,
      `remote = "${bitbucket.remoteUrl}"`,
    );
    writeFileSync(tomlPath, toml);
    installGitlabGitRewrite(worker, Bun.which("git") ?? "git", bitbucket.remoteUrl);
    Object.assign(worker.env, proxyEnvironment(proxy.url), {
      BUN_OPTIONS: `--preload ${PRELOAD}`,
      E2E_BITBUCKET_API_URL: bitbucket.url,
      BITBUCKET_TOKEN: bitbucket.token,
    });
    const added = await worker.addTask({
      title: "Expand the greeting",
      body: "Change the greeting to Hello, world! and run bun test.",
    });
    worker.start();
    await worker.waitForReady();
    const { task } = await worker.waitForSettled(added.id);
    expect(task.status, redactSecrets(worker.tail(), secrets)).toBe("done");
    expect(agentPrs(worker.dbPath)).toMatchObject([
      { provider: "bitbucket", web_url: bitbucket.pullRequestUrl },
    ]);
    await worker.stop();

    const created = bitbucket.requests[0]!.body as { description: string };
    expect(created.description).not.toBe("");
    bitbucket.reads = seededReads(created.description);
    bitbucket.token = `bb_e2erepo+/=${crypto.randomUUID().replaceAll("-", "")}`;
    secrets.push(bitbucket.token);
    writeFileSync(tomlPath, `${toml}\n[repos.env]\nBITBUCKET_TOKEN = "${bitbucket.token}"\n`);
    bitbucket.requests.length = 0;

    dashboard = await DashboardFixture.start(worker, {
      env: processToken === "none" ? { BITBUCKET_TOKEN: "" } : {},
    });
    const reader = new AgentPrReader(dashboard.baseUrl);
    const removeRepoToken = () => writeFileSync(tomlPath, toml);
    await scenario({ bitbucket, proxy, reader, description: created.description, removeRepoToken });

    await dashboard.stop();
    removeRepoToken();
    expect(proxy.requests()).toEqual([]);
    expect(bitbucket.unexpectedRequests).toEqual([]);
    expect(bitbucket.requests.filter((request) => !request.bearerMatched)).toEqual([]);
    const exposed = [...reader.bodies, dashboard.stdout, dashboard.stderr];
    expect(tokenResidue(worker, secrets, exposed)).toEqual([]);
    expect(exposed.some((text) => text.includes(UPSTREAM))).toBe(false);
  } catch (error) {
    failure = error;
  }
  failure = await releaseAll(
    [
      ["dashboard", async () => void (await dashboard?.stop())],
      [worker.root, () => worker.dispose()],
      ["fake Bitbucket server", () => bitbucket?.stop()],
      ["recording proxy", () => proxy?.close()],
    ],
    failure,
    secrets,
  );
  if (failure) throw failure;
}

test.skipIf(!existsSync(cliPath))(
  "dashboard serves a Bitbucket agent PR's diff and never follows a foreign next URL",
  async () => {
    await withBitbucketPr("revoked", async ({ bitbucket, proxy, reader }) => {
      const diff = await reader.get("diff", QUERY);
      expect(diff.status).toBe(200);
      const file = (path: string, status: string, additions: number, deletions: number) => ({
        path,
        status,
        additions,
        deletions,
      });
      const firstPage = [
        { ...file("src/greeting.ts", "modified", 2, 1), patch: PATCHES.modified },
        { ...file("new.ts", "added", 1, 0), patch: PATCHES.added },
      ];
      expect(diff.body).toEqual({
        available: true,
        prUrl: bitbucket.pullRequestUrl,
        totalFiles: 5,
        moreFiles: false,
        files: [
          ...firstPage,
          { ...file("gone.ts", "deleted", 0, 2), patch: PATCHES.deleted },
          { ...file("moved.ts", "renamed", 1, 1), oldPath: "old.ts", patch: PATCHES.renamed },
          { ...file("logo.png", "modified", 0, 0), omitted: "binary" },
        ],
      });
      expect(bitbucket.requests.map((request) => request.path)).toEqual([
        `${PR_ROUTE}/diffstat?pagelen=100`,
        `${REPO_ROUTE}/diffstat/${SPEC}?pagelen=100`,
        `${REPO_ROUTE}/diffstat/${SPEC}?pagelen=100&page=2`,
        `${PR_ROUTE}/diff`,
        `${REPO_ROUTE}/diff/${SPEC}`,
      ]);

      // Paging stops at the foreign URL; the files read so far are returned
      // with Bitbucket's own total. `moreFiles` is left out: see the coverage row.
      bitbucket.reads!.nextOrigin = FOREIGN_ORIGIN;
      const foreign = await reader.get("diff", QUERY);
      expect(foreign.status).toBe(200);
      expect(foreign.body).toMatchObject({ available: true, totalFiles: 5, files: firstPage });
      expect(proxy.requests()).toEqual([]);
    });
  },
  90_000,
);

test.skipIf(!existsSync(cliPath))(
  "dashboard serves a Bitbucket agent PR's description and published comments",
  async () => {
    await withBitbucketPr("revoked", async ({ bitbucket, proxy, reader, description }) => {
      const firstPage = [
        shown(1, "A conversation comment"),
        shown(3, "On a new line", { path: "src/greeting.ts", line: 2 }),
      ];
      const discussion = await reader.get("discussion", QUERY);
      expect(discussion.status).toBe(200);
      expect(discussion.body).toEqual({
        available: true,
        prUrl: bitbucket.pullRequestUrl,
        description,
        descriptionTruncated: false,
        comments: [
          ...firstPage,
          shown(5, "On a removed line", { path: "gone.ts", line: 1 }),
          shown(6, "A closing comment"),
        ],
        commentsTruncated: false,
        errors: [],
      });
      // The description and the comments are read at the same time.
      expect(bitbucket.requests.map((request) => request.path).sort()).toEqual([
        PR_ROUTE,
        `${PR_ROUTE}/comments?pagelen=100`,
        `${PR_ROUTE}/comments?pagelen=100&page=2`,
      ]);

      bitbucket.reads!.nextOrigin = FOREIGN_ORIGIN;
      const foreign = await reader.get("discussion", QUERY);
      expect(foreign.body).toMatchObject({ description, comments: firstPage, errors: [] });
      expect(proxy.requests()).toEqual([]);
    });
  },
  90_000,
);

test.skipIf(!existsSync(cliPath))(
  "dashboard words Bitbucket errors itself and does not call the host without a token",
  async () => {
    await withBitbucketPr("none", async ({ bitbucket, reader, description, removeRepoToken }) => {
      const prUrl = bitbucket.pullRequestUrl;
      const failed = (status: number) => ({ status, body: `${UPSTREAM} ${bitbucket.token}` });
      const notFound = "Bitbucket answered 404: not found, or the configured token cannot see it.";
      const hostErrors = [
        [401, "Bitbucket answered 401: the configured token was rejected."],
        [404, notFound],
      ] as const;
      for (const [status, error] of hostErrors) {
        const failure = failed(status);
        bitbucket.reads!.failures = { pull: failure, diffstat: failure, comments: failure };
        const diff = await reader.get("diff", QUERY);
        expect(diff).toMatchObject({ status: 502, body: { error, prUrl } });
        const discussion = await reader.get("discussion", QUERY);
        expect(discussion.status).toBe(200);
        expect(discussion.body).toMatchObject({
          available: true,
          description: null,
          comments: [],
          errors: [`Description: ${error}`, `Comments: ${error}`],
        });
      }

      // The raw diff failing fails the diff; comments failing keep the description.
      bitbucket.reads!.failures = { diff: failed(404), comments: failed(404) };
      expect(await reader.get("diff", QUERY)).toMatchObject({
        status: 502,
        body: { error: notFound, prUrl },
      });
      expect((await reader.get("discussion", QUERY)).body).toMatchObject({
        description,
        comments: [],
        errors: [`Comments: ${notFound}`],
      });

      bitbucket.reads!.failures = undefined;
      removeRepoToken();
      bitbucket.requests.length = 0;
      for (const view of ["diff", "discussion"] as const) {
        const { status, body } = await reader.get(view, QUERY);
        expect(status).toBe(200);
        expect(body).toEqual({
          available: false,
          prUrl,
          reason: "No BITBUCKET_TOKEN is configured for this repository.",
        });
      }
      expect(bitbucket.requests).toEqual([]);
    });
  },
  90_000,
);
