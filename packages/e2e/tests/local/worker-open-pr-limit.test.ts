/**
 * `max_open_prs` holds new tracker tickets while DevIntern's pull requests wait
 * for review, fully offline.
 *
 * A real `devintern worker` polls GitHub issues with a limit of one. The first
 * issue opens a PR; the second is ready but must not start: no run, no agent,
 * no write to GitHub. The log, `worker queue`, `worker status`, and
 * `GET /api/queue` say why. Merging the first PR starts the second issue,
 * which nobody touched. A task a person adds runs at the limit.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dashboardBaseUrl, waitForDashboardHealth } from "../../helpers/dashboard";
import { wireGitHubWorker } from "../../helpers/github-worker-wiring";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  countOccurrences,
  redactSecrets,
  releaseAll,
  tokenResidue,
  waitForPollTicks,
} from "../../helpers/tracker-forge-pr";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const STATUS = { todo: "Todo", inProgress: "In Progress", review: "In Review" } as const;
const TRIGGER = "e2e-ready";
const BODY = "Change the greeting to Hello, world! and run bun test.";

const USAGE = "1 of 1 DevIntern pull requests are open (max_open_prs)";
const WAITING = `Waiting for review: ${USAGE}`;

interface QueueEntry {
  kind: string;
  taskKey?: string;
  repo?: string;
  waitingOn?: string;
  blockReason?: string;
}

interface LimitEntry {
  repo: string;
  limit: number;
  open: number;
  holding: boolean;
}

test.skipIf(!existsSync(cliPath))(
  "max_open_prs holds a ready ticket without touching it and starts it once the open PR is merged",
  async () => {
    const github = new FakeGitHubIssues([...Object.values(STATUS), TRIGGER]);
    const port = await freePort();
    let proxy: RecordingProxy | undefined;
    let worker: WorkerFixture | undefined;
    let failure: unknown;
    try {
      proxy = await startRecordingProxy();
      const w = new WorkerFixture({
        tracker: "github",
        rootPrefix: "devintern-e2e-open-pr-limit-",
        workerTaskArgs: "--create-pr --skip-clarity-check",
        dashboard: { port, tailscaleAutodetect: false },
        workspaceTomlExtra: [
          `task_query = "is:open label:${TRIGGER}"`,
          "poll_interval = 1",
          "max_open_prs = 1",
          "",
          `[trackers.github.projects."${github.slug}"]`,
          `todo_status = "${STATUS.todo}"`,
          `in_progress_status = "${STATUS.inProgress}"`,
          `pr_status = "${STATUS.review}"`,
        ].join("\n"),
        env: {
          GITHUB_REPO: github.slug,
          GITHUB_STATUS_LABELS: Object.values(STATUS).join(","),
          ...proxyEnvironment(proxy.url),
        },
      });
      worker = w;
      const first = github.createIssue("Expand the greeting", BODY, [TRIGGER, STATUS.todo]);
      github.publish(first);
      await w.prepare();
      wireGitHubWorker(w, github);

      const detail = () =>
        redactSecrets(
          [
            `requests: ${JSON.stringify(github.requests.slice(-30))}`,
            `pulls: ${JSON.stringify(github.pulls)}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            w.tail(),
          ].join("\n"),
          [github.token],
        );
      const cli = async (...args: string[]): Promise<string> => {
        const result = await w.runCli(args);
        expect(result.exitCode, `${result.stderr}\n${detail()}`).toBe(0);
        return result.stdout;
      };

      const baseUrl = dashboardBaseUrl("127.0.0.1", port);
      w.start();
      await w.waitForReady();
      await waitForDashboardHealth(baseUrl, {
        assertAlive: () => {
          if (!w.running) throw new Error(`worker exited\n${detail()}`);
        },
        describe: detail,
      });
      await w.waitForOutput(
        new RegExp(`\\[poll:github\\] ${first} completed`),
        90_000,
        "the first issue to complete",
      );
      expect(github.pulls, detail()).toHaveLength(1);
      expect(w.logs, detail()).not.toContain("⏸️  [worker]");

      // A second ready ticket finds the only slot taken.
      const second = github.createIssue("Shorten the greeting", BODY, [TRIGGER, STATUS.todo]);
      const key = String(second);
      github.publish(second);
      const ticketState = () => [github.issueLabels(second), github.issueComments(second)];
      const before = ticketState();
      const writes = github.writes().length;
      await w.waitForOutput(
        new RegExp(`⏸️ {2}\\[worker\\] .+: ${USAGE.replace(/[()]/g, "\\$&")}`),
        30_000,
        "the open pull request limit line",
      );
      await waitForPollTicks(
        w,
        () => github.searches(`label:${TRIGGER}`),
        (request) => !request.query.includes("updated:>="),
        3,
      );

      expect(w.runRecords(key), detail()).toHaveLength(0);
      expect(w.agentInvocations(), detail()).toHaveLength(1);
      expect(github.writes(), detail()).toHaveLength(writes);
      expect(ticketState(), detail()).toEqual(before);
      expect(countOccurrences(w.logs, "⏸️  [worker]"), detail()).toBe(1);

      const api = (await (await fetch(`${baseUrl}/api/queue`)).json()) as { items: QueueEntry[] };
      const repo = w.repoName;
      const held = { kind: "tracker", taskKey: key, repo, waitingOn: "open-pr-limit" };
      expect(api.items, detail()).toMatchObject([{ ...held, blockReason: WAITING }]);
      const queueJson = JSON.parse(await cli("worker", "queue", "--json")) as {
        items: QueueEntry[];
      };
      expect(queueJson.items, detail()).toMatchObject([{ ...held, blockReason: WAITING }]);
      expect(await cli("worker", "queue"), detail()).toContain(`${key}   ${repo}   ${WAITING}`);

      const status = JSON.parse(await cli("worker", "status", "--json")) as {
        openPrLimits?: LimitEntry[];
      };
      expect(status.openPrLimits, detail()).toEqual([{ repo, limit: 1, open: 1, holding: true }]);
      expect(await cli("worker", "status"), detail()).toContain(
        `Open pull requests: ${repo} 1/1 (holding new work)`,
      );

      // A person's task is not held.
      const added = await w.addTask({ title: "Asked for by hand", body: BODY });
      const settled = await w.waitForSettled(added.id);
      expect(settled.task.status, detail()).toBe("done");
      expect(w.runRecords(key), detail()).toHaveLength(0);

      // Reviewers merge everything that is open; nobody touches the ticket.
      for (const pull of github.pulls) {
        Object.assign(pull, {
          state: "closed",
          merged: true,
          merged_at: new Date().toISOString(),
        });
      }
      await w.waitForOutput(
        /▶️ {2}\[worker\] .+: below max_open_prs again; picking up new tickets/,
        90_000,
        "the limit to be released",
      );
      await w.waitForOutput(
        new RegExp(`\\[poll:github\\] ${key} completed`),
        90_000,
        "the held issue to complete",
      );
      expect(
        w.runRecords(key).map((run) => run.status),
        detail(),
      ).toEqual(["succeeded"]);

      expect(github.unexpectedRequests, detail()).toEqual([]);
      expect(proxy.requests(), detail()).toEqual([]);
      expect(tokenResidue(w, [github.token], []), "credential residue").toEqual([]);
      expect(w.running, detail()).toBe(true);
    } catch (error) {
      failure = error;
    } finally {
      failure = await releaseAll(
        [
          ["worker fixture", () => worker?.dispose()],
          ["fake GitHub server", () => github.stop()],
          ["recording proxy", () => proxy?.close()],
        ],
        failure,
        [github.token],
      );
    }
    if (failure) throw failure;
  },
  300_000,
);
