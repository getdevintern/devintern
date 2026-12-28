/**
 * GitLab projects in nested subgroups, on an instance at the server root and on
 * one installed under a path (docs/code/gitlab-integration.md), fully offline.
 *
 * A real `devintern worker` delivers an injected task to
 * `acme/platform/web/app` on `helpers/fake-gitlab-forge.ts`. The forge serves
 * only that project's numeric id and fully encoded path, and nothing outside its
 * path prefix. A decoy `acme/web/app` answers if anything asks for it. Under the
 * prefix the worker also follows up a review and stops watching the merged MR.
 */

import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeGitlabForge } from "../../helpers/fake-gitlab-forge";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  agentPrs,
  mergeRequestPosts,
  redactSecrets,
  releaseAll,
  startForgeRemote,
  tokenResidue,
  waitForPollTicks,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";

const cliTest = test.skipIf(!existsSync(cliPath));

const PROJECT = "acme/platform/web/app";
const DECOY = "acme/web/app";
const DEVELOPER = { id: 22, username: "e2e-developer" };
const REVIEWED = 'export const greeting = "Hello, reviewer!";';

const readsOf = (iid: number) => (request: { path: string }) =>
  new RegExp(String.raw`/merge_requests/${iid}(?:[/?]|$)`).test(request.path);
const discussionReadsOf = (iid: number) => (request: { method: string; path: string }) =>
  request.method === "GET" && request.path.includes(`/merge_requests/${iid}/discussions`);

interface Delivery {
  worker: WorkerFixture;
  forge: FakeGitlabForge;
  branch: string;
  detail: () => string;
  /** Commits on the MR branch beyond the base branch. */
  commits: () => Promise<number>;
  /** Run one injected task to `done`. */
  deliver: (title: string) => Promise<void>;
}

/** Deliver one task to {@link PROJECT}, assert the MR's identity, then run `followUp`. */
async function withDeliveredMr(
  pathPrefix: string,
  followUp?: (delivery: Delivery) => Promise<void>,
): Promise<void> {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git is required for the forge fixture");
  // `/` and `+` make the URL-encoded form differ from the plain one.
  const token = `${randomToken("E2EGITLAB")}/+x`;
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let forge: FakeGitlabForge | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    const w = new WorkerFixture({
      rootPrefix: "devintern-e2e-gitlab-subgroup-",
      workspaceTomlExtra: "poll_interval = 1",
      env: proxyEnvironment(proxy.url),
    });
    worker = w;
    w.env.DEVINTERN_REVIEW_WORKTREE_PATH = join(w.root, "review-worktree");
    w.env.E2E_AGENT_PROMPT_FILE = join(w.root, "agent-prompts.txt");
    await w.prepare();
    const f = await startForgeRemote(w, {
      gitBin,
      sourceBranch: "feature/unused",
      token,
      projectPath: PROJECT,
      pathPrefix,
      decoyProjectPaths: [DECOY],
    });
    forge = f;
    const detail = () =>
      redactSecrets(
        [
          `forge requests: ${JSON.stringify(f.requests.slice(-60))}`,
          `forge unexpected: ${JSON.stringify(f.unexpected)}`,
          `replies: ${JSON.stringify(f.discussionReplies)}`,
          `runs: ${JSON.stringify(w.runRecords())}`,
          w.tail(),
        ].join("\n"),
        [token],
      );
    const deliver = async (title: string) => {
      const task = await w.addTask({
        title,
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      if (!w.running) {
        w.start();
        await w.waitForReady();
      }
      expect((await w.waitForSettled(task.id, 90_000)).task.status, detail()).toBe("done");
    };

    await deliver("Expand the greeting");
    const origin = new URL(f.baseUrl).origin;
    const mrUrl = `${origin}${pathPrefix}/${PROJECT}/-/merge_requests/1`;
    expect(f.mergeRequests, detail()).toHaveLength(1);
    expect(mergeRequestPosts(f), detail()).toBe(1);
    const branch = f.mergeRequests[0]!.sourceBranch;
    const commits = async () =>
      Number(
        await checkedCommand(
          [gitBin, "--git-dir", w.remote, "rev-list", "--count", `${w.baseBranch}..${branch}`],
          w.root,
          w.env,
        ),
      );
    expect(await commits(), detail()).toBe(1);

    expect(
      w.runRecords().map((run) => run.pr_url),
      detail(),
    ).toEqual([mrUrl]);
    expect(agentPrs(w.dbPath), detail()).toEqual([{ provider: "gitlab", web_url: mrUrl, branch }]);
    const db = new Database(w.dbPath, { readonly: true });
    try {
      expect(db.query("SELECT instance_url, project_path FROM agent_prs").all()).toEqual([
        { instance_url: `${origin}${pathPrefix}`, project_path: PROJECT },
      ]);
    } finally {
      db.close();
    }
    const listed = await w.runCli(["worker", "prs", "--json"]);
    expect(listed.exitCode, redactSecrets(listed.stderr, [token])).toBe(0);
    const { prs } = JSON.parse(listed.stdout) as { prs: Array<{ prUrl: string }> };
    expect(
      prs.map((pr) => pr.prUrl),
      detail(),
    ).toEqual([mrUrl]);

    await followUp?.({ worker: w, forge: f, branch, detail, commits, deliver });

    // Every request is an API call under the prefix, for this project's id or
    // fully encoded path, or one of the two instance-wide reads.
    const api = `${pathPrefix}/api/v4/`;
    const projects = new Set(["1", encodeURIComponent(PROJECT)]);
    const strays = f.requests.filter(({ path }) => {
      if (!path.startsWith(api)) return true;
      const [resource, id] = path.slice(api.length).split(/[/?]/);
      return resource === "projects" ? !projects.has(id!) : !/^(user|version)$/.test(resource!);
    });
    expect(strays, detail()).toEqual([]);
    expect(f.requests.some((r) => r.path.includes(encodeURIComponent(PROJECT)))).toBe(true);
    expect(f.decoyRequests, detail()).toEqual([]);
    expect(f.unexpected, detail()).toEqual([]);
    expect(f.authFailures, detail()).toEqual([]);
    expect(proxy.requests(), detail()).toEqual([]);
    const posted = [
      ...f.mergeRequests.flatMap((mr) => [mr.title, mr.description]),
      ...f.notes,
      ...f.discussionReplies.map((reply) => reply.body),
    ];
    expect(tokenResidue(w, [token], [...posted, listed.stdout]), "credential residue").toEqual([]);
    expect(w.running, detail()).toBe(true);
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake GitLab forge", () => forge?.stop()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      [token],
    );
  }
  if (failure) throw failure;
}

cliTest(
  "a project three subgroups deep gets one MR, recorded under its full URL",
  async () => {
    await withDeliveredMr("");
  },
  240_000,
);

cliTest(
  "under a path prefix: delivery, a review round on the same MR, and unwatching once merged",
  async () => {
    await withDeliveredMr("/gitlab", async (d) => {
      const { worker, forge, detail } = d;
      const marker = randomToken("E2EPROMPTMARKER").toUpperCase();
      forge.memberLevels.set(DEVELOPER.id, 30);
      const discussionId = forge.addDiscussion({
        noteId: 501,
        author: DEVELOPER,
        body: `E2E_REVIEW_GREETING: greet the reviewer. ${marker}`,
      });
      await worker.waitForOutput(
        new RegExp(`${PROJECT}!1 feedback addressed`),
        90_000,
        "the review run",
      );
      // The note stays unresolved; more polls must not start a second run.
      await waitForPollTicks(worker, () => forge.requests, discussionReadsOf(1), 4, 60_000);
      const reviews = worker.agentInvocations().filter((run) => run.mode === "review");
      expect(reviews, detail()).toHaveLength(1);
      expect(readFileSync(worker.env.E2E_AGENT_PROMPT_FILE!, "utf8"), detail()).toContain(marker);
      expect(await d.commits(), detail()).toBe(2);
      expect(await worker.branchFile(d.branch, "src/greeting.ts"), detail()).toBe(REVIEWED);
      expect(
        forge.discussionReplies.map((reply) => reply.discussionId),
        detail(),
      ).toEqual([discussionId]);
      expect(forge.mergeRequests, detail()).toHaveLength(1);

      forge.mergeMergeRequest(1);
      await worker.waitForOutput(
        new RegExp(`${PROJECT}!1 is merged; unwatching`),
        60_000,
        "the merged MR being unwatched",
      );
      const readsAfterMerge = forge.requests.filter(readsOf(1)).length;
      forge.addDiscussion({ noteId: 502, author: DEVELOPER, body: "E2E_REVIEW_GREETING: again" });
      // A second MR gives poll ticks to count while !1 must stay quiet.
      await d.deliver("Greet the world again");
      await waitForPollTicks(worker, () => forge.requests, discussionReadsOf(2), 4, 60_000);
      expect(forge.requests.filter(readsOf(1)).length, detail()).toBe(readsAfterMerge);
      expect(await d.commits(), detail()).toBe(2);
      expect(forge.discussionReplies, detail()).toHaveLength(1);
    });
  },
  360_000,
);
