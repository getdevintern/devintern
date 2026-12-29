/**
 * A polling worker on a GitLab repository whose API rejects the merge request
 * as invalid, fully offline: the ticket runs once and is not re-run.
 *
 * Tickets come from a loopback Linear and the repo remote is a loopback GitLab
 * project (`helpers/tracker-forge-pr.ts`), so the real `GitLabMRClient` gets
 * the rejection. A refusing recording proxy proves nothing else was contacted.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { FakeGitlabForge } from "../../helpers/fake-gitlab-forge";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  actionedMarker,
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
import { FakeLinearTracker } from "../../providers/fake-linear";

const REJECTION = "E2E rejected: target branch is restricted.";
// GitLab sends validation messages as a list, which the client reports as JSON.
const API_FAILURE = `GitLab MR creation failed: ${JSON.stringify([REJECTION])}`;
/** Poll ticks observed after the run settled, proving nothing else runs. */
const QUIET_TICKS = 3;

test.skipIf(!existsSync(cliPath))(
  "GitLab worker: after an API 400 the ticket runs once and is not re-run",
  async () => {
    const gitBin = Bun.which("git");
    if (!gitBin) throw new Error("git is required for the forge fixture");
    const linearToken = randomToken("E2ELINEAR");
    const forgeToken = randomToken("E2EGITLAB");
    const secrets = [linearToken, forgeToken];
    const marker = `E2EGLREJECT${crypto.randomUUID().replace(/-/g, "")}`;
    // Matches the ticket in every workflow state, so only the worker's own
    // bookkeeping can keep it from running again.
    const query = JSON.stringify({ description: { containsIgnoreCase: marker } });
    const tracker = new FakeLinearTracker({ clock: "wall", apiKey: linearToken });
    let proxy: RecordingProxy | undefined;
    let worker: WorkerFixture | undefined;
    let forge: FakeGitlabForge | undefined;
    let failure: unknown;
    try {
      proxy = await startRecordingProxy();
      const w = new WorkerFixture({
        tracker: "linear",
        rootPrefix: "devintern-e2e-worker-gitlab-rejected-",
        // No --skip-comments: the failure comment is part of what is under test.
        workerTaskArgs: "--create-pr --skip-clarity-check",
        workspaceTomlExtra: [`task_query = ${JSON.stringify(query)}`, "poll_interval = 1"].join(
          "\n",
        ),
        env: { ...tracker.environment(), ...proxyEnvironment(proxy.url) },
      });
      worker = w;
      const { key } = await tracker.createTicket({
        title: "Expand the greeting",
        body: `Change the greeting to Hello, world! and run bun test.\n\n${marker}\n`,
      });
      const branch = `feature/${key.toLowerCase()}`;
      await w.prepare();
      const f = await startForgeRemote(w, {
        gitBin,
        sourceBranch: branch,
        token: forgeToken,
        rejection: { status: 400, message: REJECTION },
      });
      forge = f;
      const detail = () =>
        redactSecrets(
          [
            `forge requests: ${JSON.stringify(f.requests)}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `linear unexpected: ${JSON.stringify(tracker.unexpectedOperations)}`,
            w.tail(),
          ].join("\n"),
          secrets,
        );

      w.start();
      await w.waitForReady();
      await w.waitForOutput(
        new RegExp(`\\[poll:linear\\] ${key} failed:`),
        90_000,
        "the polled ticket to fail",
      );
      await waitForPollTicks(
        w,
        () => tracker.searchRequests,
        (request) => JSON.stringify(request.filter) === query,
        QUIET_TICKS,
      );

      // A validation error needs a person, so there is no second attempt.
      expect(w.agentInvocations(), detail()).toHaveLength(1);
      expect(mergeRequestPosts(f), detail()).toBe(1);
      expect(f.mergeRequests, detail()).toEqual([]);
      expect(await w.branchFile(branch, "src/greeting.ts"), detail()).toContain("Hello, world!");
      expect(
        (await w.remoteBranches()).filter((name) => name.startsWith(branch)),
        detail(),
      ).toEqual([branch]);
      const report = await w.runCli(["worker", "runs", "--json"]);
      const { runs } = JSON.parse(report.stdout) as { runs: Array<{ taskKey?: string }> };
      expect(
        runs.filter((run) => run.taskKey === key),
        detail(),
      ).toMatchObject([
        { status: "failed", outcomeReason: `pushed but PR creation failed: ${API_FAILURE}` },
      ]);
      expect(agentPrs(w.dbPath), detail()).toEqual([]);
      expect(await tracker.getStatus(key), detail()).not.toBe(tracker.statuses.pr);
      const comments = (await tracker.listComments(key)).map((comment) => comment.body);
      expect(
        comments.filter((body) => body.includes("Pull request could not be created")),
        detail(),
      ).toEqual([
        expect.stringContaining("the worker will not run this ticket again until it changes"),
      ]);
      expect(actionedMarker(w, "linear", key), detail()).toMatchObject({ transitioned: 0 });
      expect(w.logs, detail()).toContain(`skipping ${key} (already actioned`);

      expect(f.unexpected, detail()).toEqual([]);
      expect(f.authFailures, detail()).toEqual([]);
      expect(tracker.unexpectedOperations, detail()).toEqual([]);
      expect(tracker.unauthorizedRequests, detail()).toBe(0);
      expect(proxy.requests(), detail()).toEqual([]);
      expect(
        tokenResidue(w, secrets, [...comments, report.stdout, report.stderr]),
        "credential residue",
      ).toEqual([]);
    } catch (error) {
      failure = error;
    } finally {
      failure = await releaseAll(
        [
          ["worker fixture", () => worker?.dispose()],
          ["fake GitLab forge", () => forge?.stop()],
          ["fake Linear server", () => tracker.cleanup()],
          ["recording proxy", () => proxy?.close()],
        ],
        failure,
        secrets,
      );
    }
    if (failure) throw failure;
  },
  180_000,
);
