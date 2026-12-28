/**
 * Confidential Jira tickets delivered to GitLab keep their text out of git and
 * the merge request, fully offline (docs/code/configuration.md, "Confidential
 * tasks"). `worker-github-confidential.test.ts` covers GitHub and Markdown.
 *
 * A real `devintern worker` polls the loopback Jira fake and delivers to the
 * loopback `helpers/fake-gitlab-forge.ts` over a local bare repository. The
 * confidential signal is a tracker label matching a custom `CONFIDENTIAL_LABELS`
 * in the workspace `.env`:
 *
 * - a confidential and an ordinary ticket in one workspace: only the ordinary
 *   one's text reaches a commit, a branch name or any request to GitLab;
 * - confidential runs the agent hands back: pushed only when the project's
 *   `visibility` is confirmed private.
 */

import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeGitlabForge } from "../../helpers/fake-gitlab-forge";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  redactSecrets,
  releaseAll,
  startForgeRemote,
  tokenResidue,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerRunRecord } from "../../helpers/worker";
import { randomToken } from "../../helpers/worker-doctor";
import { FakeJiraTracker } from "../../providers/fake-jira";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Differs from the ticket's label only in case. */
const CONFIGURED_LABEL = "internal-security";
const TICKET_LABEL = "Internal-Security";

/** A unique alphanumeric marker, so Markdown escaping cannot hide it. */
const marker = (prefix: string) => randomToken(prefix).toUpperCase();

interface Scenario {
  worker: WorkerFixture;
  forge: FakeGitlabForge;
  detail: () => string;
  /** Create a ticket the worker polls; `extra` goes into its description. */
  createTicket: (title: string, extra: string, labels?: string[]) => Promise<string>;
  /** Wait for the ticket's run to finish. */
  finished: (key: string) => Promise<WorkerRunRecord>;
  /** Full commit messages `branch` adds to the base, newest first, in `gitDir`. */
  commitMessages: (gitDir: string, branch: string) => Promise<string[]>;
}

async function withScenario(body: (scenario: Scenario) => Promise<void>): Promise<void> {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git is required for the forge fixture");
  // `/` and `+` make the URL-encoded form differ from the plain one.
  const forgeToken = `${randomToken("E2EGITLAB")}/+x`;
  const jiraToken = `${randomToken("E2EJIRA")}/+x`;
  const secrets = [forgeToken, jiraToken];
  const selector = marker("E2EPOLL");
  const tracker = new FakeJiraTracker({ wallClock: true, apiToken: jiraToken });
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let forge: FakeGitlabForge | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    const w = new WorkerFixture({
      rootPrefix: "devintern-e2e-gitlab-confidential-",
      tracker: "jira",
      workspaceTomlExtra: [
        `task_query = ${JSON.stringify(`text ~ "${selector}"`)}`,
        "poll_interval = 1",
      ].join("\n"),
      env: { ...tracker.environment(), ...proxyEnvironment(proxy.url) },
    });
    worker = w;
    await w.prepare();
    writeFileSync(join(w.workspaceDir, ".env"), `CONFIDENTIAL_LABELS=other,${CONFIGURED_LABEL}\n`);
    const f = await startForgeRemote(w, {
      gitBin,
      sourceBranch: "feature/unused",
      token: forgeToken,
    });
    forge = f;
    f.bodies = [];
    const detail = () =>
      redactSecrets(
        [
          `forge requests: ${JSON.stringify(f.requests)}`,
          `forge unexpected: ${JSON.stringify(f.unexpected)}`,
          `forge bodies: ${JSON.stringify(f.bodies)}`,
          `jira unexpected: ${JSON.stringify(tracker.unexpectedRequests)}`,
          `runs: ${JSON.stringify(w.runRecords())}`,
          w.tail(),
        ].join("\n"),
        secrets,
      );
    await body({
      worker: w,
      forge: f,
      detail,
      createTicket: async (title, extra, labels) => {
        const text = `Change the greeting to Hello, world! and run bun test.\n\n${extra}\n\n${selector}`;
        return (await tracker.createTicket({ title, body: text, labels })).key;
      },
      finished: (key) =>
        w.waitFor(
          `the run of ${key} to finish`,
          () => w.runRecords(key).find((run) => run.finished_at !== null),
          90_000,
        ),
      commitMessages: async (gitDir, branch) =>
        (
          await checkedCommand(
            [gitBin, "--git-dir", gitDir, "log", "--format=%B%x00", `${w.baseBranch}..${branch}`],
            w.root,
            w.env,
          )
        )
          .split("\0")
          .map((message) => message.trim())
          .filter(Boolean),
    });

    expect(f.unexpected, detail()).toEqual([]);
    expect(f.authFailures, detail()).toEqual([]);
    expect(tracker.unexpectedRequests, detail()).toEqual([]);
    expect(tracker.unauthorizedRequests, detail()).toEqual([]);
    expect(proxy.requests(), detail()).toEqual([]);
    expect(tokenResidue(w, secrets, f.bodies), "credential residue").toEqual([]);
    expect(w.running, detail()).toBe(true);
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake GitLab forge", () => forge?.stop()],
        ["fake Jira server", () => tracker.cleanup()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      secrets,
    );
  }
  if (failure) throw failure;
}

cliTest(
  "a Jira ticket with a custom confidential label is delivered as a neutral GitLab MR",
  async () => {
    await withScenario(async (s) => {
      const { worker, forge, detail } = s;
      const title = marker("E2ETITLE");
      const description = marker("E2EPROMPTMARKER");
      // The agent also commits on its own, quoting the ticket: that is rewritten.
      const quote = marker("E2ECOMMITQUOTE");
      const key = await s.createTicket(`Rotate the ${title} secret`, `${description} ${quote}`, [
        "backend",
        TICKET_LABEL,
      ]);
      const plainTitle = `Greet the ${marker("E2ETITLE")} users`;
      const plainKey = await s.createTicket(plainTitle, "An ordinary change.", ["backend"]);
      worker.start();
      await worker.waitForReady();
      for (const ticket of [key, plainKey]) {
        expect((await s.finished(ticket)).status, detail()).toBe("succeeded");
      }

      // The ticket text did reach the agent, so its absence is DevIntern's doing.
      expect(
        worker.agentInvocations().flatMap((run) => run.promptMarkers ?? []),
        detail(),
      ).toContain(description);
      const branch = `feature/${key.toLowerCase()}`;
      const plainBranch = `feature/${plainKey.toLowerCase()}`;
      const branches = await worker.remoteBranches();
      expect(branches.sort(), detail()).toEqual([worker.baseBranch, branch, plainBranch].sort());
      const messages = await s.commitMessages(worker.remote, branch);
      expect(messages, detail()).toEqual([`feat: implement ${key}`]);
      const mr = forge.mergeRequests.find((entry) => entry.sourceBranch === branch);
      expect(mr?.title, detail()).toBe(`[${key}] Confidential change`);
      expect(mr?.description, detail()).toContain(`Task ${key} is confidential`);
      // Nor the agent's implementation summary, which describes the work.
      expect(mr?.description, detail()).not.toContain("more descriptive greeting");

      // Positive control: the ordinary ticket's title is in its commit and MR.
      const plainMr = forge.mergeRequests.find((entry) => entry.sourceBranch === plainBranch);
      expect(plainMr?.title, detail()).toBe(`[${plainKey}] ${plainTitle}`);
      expect(plainMr?.description, detail()).toContain("more descriptive greeting");
      const plainMessages = await s.commitMessages(worker.remote, plainBranch);
      expect(plainMessages.join("\n"), detail()).toContain(plainTitle);
      expect(forge.bodies!.join("\n"), detail()).toContain(plainTitle);

      const published = JSON.stringify([
        forge.requests,
        forge.bodies,
        branches,
        messages,
        plainMessages,
      ]).toLowerCase();
      for (const secret of [title, description, quote]) {
        expect(published.includes(secret.toLowerCase()), `${secret} leaked\n${detail()}`).toBe(
          false,
        );
      }
    });
  },
  240_000,
);

cliTest(
  "a blocked confidential run is pushed only when GitLab confirms the project is private",
  async () => {
    await withScenario(async (s) => {
      const { worker, forge, detail } = s;
      const bareClone = join(worker.workspaceDir, "repos", `${worker.repoName}.git`);
      const unconfirmed = "the repository could not be confirmed private";
      const cases: Array<{
        name: string;
        visibility?: FakeGitlabForge["visibility"];
        status?: number;
        held?: string;
      }> = [
        {
          name: "public",
          visibility: "public",
          held: "confidential task on a public repository",
        },
        { name: "visibility omitted", held: unconfirmed },
        { name: "project read refused", visibility: "private", status: 403, held: unconfirmed },
        { name: "private", visibility: "private" },
      ];
      for (const scenario of cases) {
        forge.visibility = scenario.visibility;
        forge.failedProjectStatus = scenario.status;
        const title = marker("E2ETITLE");
        const key = await s.createTicket(`Fix the ${title} leak`, "E2EOUTCOMEBLOCKED", [
          TICKET_LABEL,
        ]);
        if (!worker.running) {
          worker.start();
          await worker.waitForReady();
        }
        const run = await s.finished(key);
        const label = `${scenario.name}: ${run.outcome_reason}\n${detail()}`;
        const branch = `feature/${key.toLowerCase()}`;
        const neutral = `feat: implement ${key}`;
        expect(run.status, label).toBe("escalated");
        const pushed = (await worker.remoteBranches()).filter((name) => name !== worker.baseBranch);

        if (scenario.held) {
          expect(run.outcome_reason, label).toContain(scenario.held);
          expect(run.outcome_reason, label).toContain("was not pushed");
          expect(pushed, label).toEqual([]);
          expect(forge.mutations(), label).toEqual([]);
          // The work survives on the local branch.
          expect(await s.commitMessages(bareClone, branch), label).toEqual([neutral]);
        } else {
          expect(run.outcome_reason, label).toContain("blocked: E2E fixture gate failed");
          expect(run.outcome_reason, label).not.toContain("was not pushed");
          expect(pushed, label).toEqual([branch]);
          expect(await s.commitMessages(worker.remote, branch), label).toEqual([neutral]);
          expect(
            forge.mergeRequests.map((mr) => [mr.sourceBranch, mr.title]),
            label,
          ).toEqual([[branch, `[${key}] Confidential change`]]);
        }
        expect(JSON.stringify([forge.requests, forge.bodies]).includes(title), label).toBe(false);
      }
    });
  },
  240_000,
);
