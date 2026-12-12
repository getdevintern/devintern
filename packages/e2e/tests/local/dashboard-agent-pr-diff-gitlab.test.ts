/**
 * `GET /api/agent-prs/diff` and `/discussion` for a merge request a real worker
 * run opened on the loopback GitLab forge (`lib/observability/
 * dashboard-pr-diff.ts` and the `code-host/gitlab/mr-{diff,discussion}.ts`
 * readers), through the built CLI's standalone dashboard.
 */

import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentPrReader } from "../../helpers/agent-pr-dashboard";
import { DashboardFixture } from "../../helpers/dashboard";
import { registerGitlabMergeRequest } from "../../helpers/gitlab-worker-follow-up";
import { agentPrs, startForgeRemote, tokenResidue } from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { FakeGitlabForge } from "../../helpers/fake-gitlab-forge";

const UPSTREAM = "E2E-UPSTREAM-BODY";
const PROJECT = "fixture/repo";
const OTHER_INSTANCE = "https://gitlab.e2e.invalid";
const HUNKS = '@@ -1 +1 @@\n-export const greeting = "Hello";\n+export const greeting = "Hi";\n';

function diffEntry(path: string, extra: Record<string, unknown> = {}) {
  return {
    old_path: path,
    new_path: path,
    new_file: false,
    renamed_file: false,
    deleted_file: false,
    diff: HUNKS,
    ...extra,
  };
}

function note(id: number, body: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    body,
    author: { username: "e2e-reviewer" },
    created_at: `2026-01-01T00:00:${String(id).padStart(2, "0")}Z`,
    system: false,
    ...extra,
  };
}

test.skipIf(!existsSync(cliPath))(
  "dashboard serves a GitLab agent MR's diff and discussion, by instance",
  async () => {
    const gitBin = Bun.which("git");
    if (!gitBin) throw new Error("git is required for the forge fixture");
    const forgeToken = `glpat-e2e-${randomUUID().replaceAll("-", "")}`;
    const repoToken = `glpat-e2erepo-${randomUUID().replaceAll("-", "")}`;
    const worker = new WorkerFixture({ workspaceTomlExtra: "poll_interval = 1" });
    let forge: FakeGitlabForge | undefined;
    let dashboard: DashboardFixture | undefined;
    try {
      await worker.prepare();
      forge = await startForgeRemote(worker, {
        gitBin,
        sourceBranch: "feature/unused",
        token: forgeToken,
      });
      const task = await worker.addTask({
        title: "Expand the greeting",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      worker.start();
      await worker.waitForReady();
      const { task: settled } = await worker.waitForSettled(task.id);
      expect(settled.status, worker.tail().replaceAll(forgeToken, "[redacted]")).toBe("done");
      const mrUrl = forge.webUrlFor(1);
      expect(agentPrs(worker.dbPath)).toMatchObject([{ provider: "gitlab", web_url: mrUrl }]);
      // Stop polling before seeding notes the worker would otherwise act on.
      await worker.stop();

      forge.reads = {
        diffPages: [
          [
            diffEntry("src/greeting.ts"),
            diffEntry("new.ts", { new_file: true }),
            diffEntry("gone.ts", { deleted_file: true }),
            diffEntry("moved.ts", { old_path: "old.ts", renamed_file: true, diff: "" }),
          ],
          [
            diffEntry("logo.png", { diff: "Binary files a/logo.png and b/logo.png differ\n" }),
            diffEntry("lock.json", { diff: "", too_large: true }),
            diffEntry("empty.txt", { diff: "" }),
          ],
        ],
        discussionPages: [
          [
            { notes: [note(1, "A conversation comment")] },
            { notes: [note(2, "changed the description", { system: true })] },
            { notes: [note(3, "members only", { internal: true })] },
          ],
          [
            {
              notes: [
                note(4, "A line comment", {
                  position: { new_path: "src/greeting.ts", new_line: 1 },
                }),
              ],
            },
          ],
        ],
      };
      // A second row for the same project and number on another GitLab host.
      registerGitlabMergeRequest(worker, {
        instanceUrl: OTHER_INSTANCE,
        projectPath: PROJECT,
        branch: "feature/other-host",
        createdAt: 1,
      });
      // Only the repo's `[repos.env]` token works now; the process still has the old one.
      forge.setToken(repoToken);
      const toml = join(worker.workspaceDir, "workspace.toml");
      const original = readFileSync(toml, "utf8");
      appendFileSync(toml, `\n[repos.env]\nGITLAB_CODE_HOST_TOKEN = "${repoToken}"\n`);
      forge.requests.length = 0;

      dashboard = await DashboardFixture.start(worker);
      const reader = new AgentPrReader(dashboard.baseUrl);
      const query = { provider: "gitlab", repo: PROJECT, number: "1", instance: forge.baseUrl };

      const diff = await reader.get("diff", query);
      expect(diff.status, dashboard.stderr).toBe(200);
      expect(diff.body).toMatchObject({
        available: true,
        prUrl: mrUrl,
        totalFiles: 7,
        moreFiles: false,
      });
      const files = diff.body.files as Array<Record<string, unknown>>;
      expect(files.map((f) => [f.path, f.status, f.additions, f.deletions, f.omitted])).toEqual([
        ["src/greeting.ts", "modified", 1, 1, undefined],
        ["new.ts", "added", 1, 1, undefined],
        ["gone.ts", "deleted", 1, 1, undefined],
        ["moved.ts", "renamed", 0, 0, "no-content"],
        ["logo.png", "modified", null, null, "binary"],
        ["lock.json", "modified", null, null, "too-large"],
        ["empty.txt", "modified", null, null, "unavailable"],
      ]);
      expect(files[0]!.patch).toBe(
        `diff --git a/src/greeting.ts b/src/greeting.ts\n--- a/src/greeting.ts\n+++ b/src/greeting.ts\n${HUNKS}`,
      );
      expect(files[3]).toMatchObject({ oldPath: "old.ts" });

      const discussion = await reader.get("discussion", query);
      expect(discussion.status).toBe(200);
      const description = forge.mergeRequests[0]!.description;
      expect(description).not.toBe("");
      expect(discussion.body).toMatchObject({
        available: true,
        prUrl: mrUrl,
        description,
        commentsTruncated: false,
        errors: [],
      });
      expect(discussion.body.comments).toEqual([
        {
          id: "note-1",
          kind: "conversation",
          author: "e2e-reviewer",
          createdAt: "2026-01-01T00:00:01Z",
          body: "A conversation comment",
        },
        {
          id: "note-4",
          kind: "inline",
          author: "e2e-reviewer",
          createdAt: "2026-01-01T00:00:04Z",
          body: "A line comment",
          path: "src/greeting.ts",
          line: 1,
        },
      ]);
      const mr = "/api/v4/projects/1/merge_requests/1";
      expect(forge.requests.map((r) => r.path).sort()).toEqual([
        mr,
        `${mr}/diffs?per_page=100&page=1`,
        `${mr}/diffs?per_page=100&page=2`,
        `${mr}/discussions?per_page=100&page=1`,
        `${mr}/discussions?per_page=100&page=2`,
      ]);
      expect(forge.authFailures).toEqual([]);

      // The other host's row is found by `instance`, and no token is sent for it.
      forge.requests.length = 0;
      for (const view of ["diff", "discussion"] as const) {
        const other = await reader.get(view, { ...query, instance: OTHER_INSTANCE });
        expect(other.body).toEqual({
          available: false,
          prUrl: `${OTHER_INSTANCE}/${PROJECT}/-/merge_requests/1`,
          reason: `GitLab remote belongs to ${OTHER_INSTANCE}, but the configured code-host profile is ${forge.baseUrl}`,
        });
      }
      expect(forge.requests).toEqual([]);

      // Host errors: a status and our wording; the other request is unaffected.
      const hostErrors = [
        [500, "GitLab answered 500."],
        [403, "GitLab answered 403: the token lacks access, or the rate limit is exhausted."],
      ] as const;
      for (const [status, error] of hostErrors) {
        forge.reads.failures = { diffs: { status, body: `${UPSTREAM} ${repoToken}` } };
        const failed = await reader.get("diff", query);
        expect(failed.status).toBe(502);
        expect(failed.body).toEqual({ error, prUrl: mrUrl });
      }
      expect((await reader.get("discussion", query)).body).toMatchObject({ errors: [] });
      forge.reads.failures = { discussions: { status: 500, body: `${UPSTREAM} ${repoToken}` } };
      expect((await reader.get("discussion", query)).body).toMatchObject({
        available: true,
        description,
        comments: [],
        errors: ["Comments: GitLab answered 500."],
      });
      expect((await reader.get("diff", query)).body.available).toBe(true);
      await dashboard.stop();
      const firstOutput = [dashboard.stdout, dashboard.stderr];

      // No code-host token: unavailable with a reason, and nothing is requested.
      writeFileSync(toml, original);
      forge.requests.length = 0;
      dashboard = await DashboardFixture.start(worker, { env: { GITLAB_CODE_HOST_TOKEN: "" } });
      const anonymous = new AgentPrReader(dashboard.baseUrl);
      const unavailable = await anonymous.get("diff", query);
      expect(unavailable.body).toMatchObject({ available: false, prUrl: mrUrl });
      expect(unavailable.body.reason).toStartWith("GitLab code-host client not configured.");
      expect(forge.requests).toEqual([]);

      await dashboard.stop();
      const exposed = [
        ...reader.bodies,
        ...anonymous.bodies,
        ...firstOutput,
        dashboard.stdout,
        dashboard.stderr,
      ];
      expect(tokenResidue(worker, [forgeToken, repoToken], exposed)).toEqual([]);
      expect(exposed.join("")).not.toContain(UPSTREAM);
    } finally {
      try {
        await dashboard?.stop();
        await worker.dispose();
      } finally {
        forge?.stop();
      }
    }
  },
  120_000,
);
