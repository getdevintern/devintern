/**
 * Who may steer an agent run on a GitLab MR, fully offline
 * (docs/code/pr-follow-up.md, docs/code/gitlab-integration.md).
 *
 * A real `devintern worker` opens MR !1 on the loopback
 * `helpers/fake-gitlab-forge.ts`, which registers it for review polling. Then
 * discussions arrive from authors with different project access:
 *
 * - a Reporter and a non-member: nothing starts, and their notes stay out of
 *   the prompt of the run a Developer starts later;
 * - a failing member lookup: nothing starts until it recovers, and the log
 *   says that access could not be checked instead of calling it a refusal;
 * - `GITLAB_REVIEWER_ALLOWLIST`: only the listed Developer starts a run.
 *
 * Every registered-MR poll reads the MR's discussions once, so "nothing
 * started" is asserted after more of those reads, not after a sleep.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeGitlabForge, FakeGitlabNote } from "../../helpers/fake-gitlab-forge";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  redactSecrets,
  releaseAll,
  startForgeRemote,
  tokenResidue,
  waitForPollTicks,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";

const cliTest = test.skipIf(!existsSync(cliPath));

const REPORTER = 20;
const DEVELOPER = 30;
const REFUSAL = "not a Developer-or-higher member";
const REVIEWED = 'export const greeting = "Hello, reviewer!";';

const isDiscussionRead = (request: { method: string; path: string }) =>
  request.method === "GET" && /\/merge_requests\/1\/discussions(?:\?|$)/.test(request.path);

/** An actionable note with its own unique prompt marker. */
function noteBy(id: number, username: string): FakeGitlabNote & { marker: string } {
  const marker = randomToken("E2EPROMPTMARKER").toUpperCase();
  return {
    noteId: 500 + id,
    author: { id, username },
    marker,
    body: `E2E_REVIEW_GREETING: greet the reviewer. ${marker}`,
  };
}

interface Scenario {
  worker: WorkerFixture;
  forge: FakeGitlabForge;
  detail: () => string;
  /** Wait for `count` more polls of the MR's discussions. */
  morePolls: (count?: number) => Promise<void>;
  /** No review run, push or forge write since the MR was opened. */
  expectUntouched: () => Promise<void>;
  /** One review run pushed once and answered only `discussionIds`; returns its prompt. */
  expectOneRun: (discussionIds?: string[]) => Promise<string>;
}

async function withAgentMr(
  env: Record<string, string>,
  body: (scenario: Scenario) => Promise<void>,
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
      rootPrefix: "devintern-e2e-gitlab-access-gate-",
      workspaceTomlExtra: "poll_interval = 1",
      env: { ...proxyEnvironment(proxy.url), ...env },
    });
    worker = w;
    const promptFile = join(w.root, "agent-prompts.txt");
    Object.assign(w.env, {
      E2E_AGENT_PROMPT_FILE: promptFile,
      DEVINTERN_REVIEW_WORKTREE_PATH: join(w.root, "review-worktree"),
    });
    await w.prepare();
    const f = await startForgeRemote(w, { gitBin, sourceBranch: "feature/unused", token });
    forge = f;
    const reviewRuns = () => w.agentInvocations().filter((run) => run.mode === "review");
    const detail = () =>
      redactSecrets(
        [
          `forge requests: ${JSON.stringify(f.requests.slice(-60))}`,
          `forge unexpected: ${JSON.stringify(f.unexpected)}`,
          `replies: ${JSON.stringify(f.discussionReplies)}`,
          `agent: ${JSON.stringify(w.agentInvocations())}`,
          `runs: ${JSON.stringify(w.runRecords())}`,
          w.tail(),
        ].join("\n"),
        [token],
      );

    const task = await w.addTask({
      title: "Expand the greeting",
      body: "Change the greeting to Hello, world! and run bun test.",
    });
    w.start();
    await w.waitForReady();
    expect((await w.waitForSettled(task.id, 90_000)).task.status, detail()).toBe("done");
    expect(f.mergeRequests, detail()).toHaveLength(1);
    const branch = f.mergeRequests[0]!.sourceBranch;
    const commits = async () =>
      Number(
        await checkedCommand(
          [gitBin, "--git-dir", w.remote, "rev-list", "--count", `${w.baseBranch}..${branch}`],
          w.root,
          w.env,
        ),
      );
    const writes = f.mutations().length;
    const promptBytes = readFileSync(promptFile, "utf8").length;
    expect(await commits(), detail()).toBe(1);

    const morePolls = (count = 4) =>
      waitForPollTicks(w, () => f.requests, isDiscussionRead, count, 60_000);
    await body({
      worker: w,
      forge: f,
      detail,
      morePolls,
      expectUntouched: async () => {
        expect(reviewRuns(), detail()).toEqual([]);
        expect(f.mutations().slice(writes), detail()).toEqual([]);
        expect(await commits(), detail()).toBe(1);
      },
      expectOneRun: async (discussionIds) => {
        await w.waitForOutput(/fixture\/repo!1 feedback addressed/, 90_000, "the review run");
        // The addressed note is still unresolved; more polls must not repeat it.
        await morePolls();
        expect(reviewRuns(), detail()).toHaveLength(1);
        expect(await commits(), detail()).toBe(2);
        expect(await w.branchFile(branch, "src/greeting.ts"), detail()).toBe(REVIEWED);
        if (discussionIds) {
          expect(
            f.discussionReplies.map((reply) => reply.discussionId),
            detail(),
          ).toEqual(discussionIds);
          // The reply is the run's only write.
          expect(f.mutations().slice(writes), detail()).toHaveLength(discussionIds.length);
        }
        return readFileSync(promptFile, "utf8").slice(promptBytes);
      },
    });

    expect(f.unexpected, detail()).toEqual([]);
    expect(f.authFailures, detail()).toEqual([]);
    expect(proxy.requests(), detail()).toEqual([]);
    const posted = [...f.notes, ...f.discussionReplies.map((reply) => reply.body)];
    expect(tokenResidue(w, [token], posted), "credential residue").toEqual([]);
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
  "notes by a Reporter and a non-member start nothing and stay out of a Developer's run",
  async () => {
    await withAgentMr({}, async (s) => {
      const { forge, worker, detail } = s;
      const reporter = noteBy(20, "e2e-reporter");
      const outsider = noteBy(21, "e2e-outsider");
      const developer = noteBy(22, "e2e-developer");
      forge.memberLevels.set(reporter.author.id, REPORTER);
      forge.memberLevels.set(developer.author.id, DEVELOPER);
      forge.addDiscussion(reporter);
      forge.addDiscussion(outsider);

      for (const { author } of [reporter, outsider]) {
        await worker.waitForOutput(
          new RegExp(`ignoring note by @${author.username} on fixture/repo!1: ${REFUSAL}`),
          60_000,
          `the refusal of @${author.username}`,
        );
      }
      await s.morePolls();
      await s.expectUntouched();

      // The Developer's own thread also carries a reply by the non-member.
      const intrusion = { ...noteBy(23, outsider.author.username), author: outsider.author };
      const prompt = await s.expectOneRun([forge.addDiscussion(developer, intrusion)]);
      expect(prompt, detail()).toContain(developer.marker);
      for (const { marker } of [reporter, outsider, intrusion]) {
        expect(prompt.includes(marker), detail()).toBe(false);
      }
    });
  },
  240_000,
);

cliTest(
  "a failing member lookup starts nothing, and the note runs once after it recovers",
  async () => {
    // Without request retries, one poll makes one lookup per author.
    await withAgentMr({ DEVINTERN_FETCH_MAX_RETRIES: "0" }, async (s) => {
      const { forge, worker, detail } = s;
      const developer = noteBy(22, "e2e-developer");
      forge.memberLevels.set(developer.author.id, DEVELOPER);
      forge.failedMemberStatus = 500;
      const discussionId = forge.addDiscussion(developer);

      // More than one failed lookup: a later poll looked at the same note again.
      await worker.waitFor(
        "three failed member lookups",
        () =>
          forge.requests.filter((r) => r.path.endsWith(`/members/all/${developer.author.id}`))
            .length >= 3
            ? true
            : undefined,
        60_000,
      );
      await worker.waitForOutput(
        new RegExp(
          `could not check access for @${developer.author.username} on fixture/repo!1 ` +
            String.raw`\(HTTP 500\); .*will try again on the next poll`,
        ),
        60_000,
        "the failed lookup in the log",
      );
      await s.morePolls(2);
      await s.expectUntouched();
      expect(worker.logs.includes(REFUSAL), detail()).toBe(false);
      expect(worker.logs.includes("member lookup failed on purpose"), detail()).toBe(false);

      forge.failedMemberStatus = undefined;
      expect(await s.expectOneRun([discussionId]), detail()).toContain(developer.marker);
    });
  },
  240_000,
);

cliTest(
  "GITLAB_REVIEWER_ALLOWLIST lets only the listed Developer start a run",
  async () => {
    await withAgentMr({ GITLAB_REVIEWER_ALLOWLIST: "E2E-Lead" }, async (s) => {
      const { forge, detail } = s;
      const unlisted = noteBy(22, "e2e-developer");
      const listed = noteBy(24, "e2e-lead");
      for (const { author } of [unlisted, listed]) {
        forge.memberLevels.set(author.id, DEVELOPER);
      }
      forge.addDiscussion(unlisted);
      await s.morePolls(6);
      await s.expectUntouched();

      forge.addDiscussion(listed);
      const prompt = await s.expectOneRun();
      expect(prompt, detail()).toContain(listed.marker);
    });
  },
  240_000,
);
