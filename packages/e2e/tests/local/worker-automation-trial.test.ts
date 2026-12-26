/**
 * `devintern automations try`: one run of an automation that publishes nothing,
 * offline against a loopback GitHub.
 *
 * The agent changes a file each time. A trial of a pack nobody installed, of a
 * configured automation, and a retry of a failed trial must leave no remote branch, no
 * pull request and no write to GitHub, and keep the diff and the report.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { holdAgents } from "../../helpers/agent-gate";
import {
  dashboardBaseUrl,
  dashboardWriteHeaders,
  waitForDashboardHealth,
} from "../../helpers/dashboard";
import { wireGitHubWorker } from "../../helpers/github-worker-wiring";
import { redactSecrets } from "../../helpers/tracker-forge-pr";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const PACK = "dependency-security";
const CONFIGURED = "nightly-greeting";
const FAILING = "failing-greeting";
const INCOMPLETE_MARKER = "E2ETRIALINCOMPLETE";
/** Never due on its own during a test. */
const NEVER_CRON = "0 0 1 1 *";
const CHANGED_LINE = '+export const greeting = "Hello, world!";';

interface ApiRun {
  id: number;
  status: string;
  trial?: boolean;
  automationId?: string;
}

interface Artifact {
  id: string;
  key: string;
  title: string;
}

test.skipIf(!existsSync(cliPath))(
  "a trial changes files without publishing anything and keeps its diff and report",
  async () => {
    const github = new FakeGitHubIssues([]);
    const port = await freePort();
    const baseUrl = dashboardBaseUrl("127.0.0.1", port);
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-trial-",
      dashboard: { port },
      automations: [
        {
          id: CONFIGURED,
          cron: NEVER_CRON,
          prompt: "Change the greeting to Hello, world! and run bun test.",
          repo: "fixture",
          openPr: false,
        },
        {
          id: FAILING,
          enabled: false,
          cron: NEVER_CRON,
          prompt: `Change the greeting. ${INCOMPLETE_MARKER}`,
          repo: "fixture",
          openPr: true,
        },
      ],
      env: { E2E_INCOMPLETE_PROMPT_MARKER: INCOMPLETE_MARKER },
    });
    const detail = () =>
      redactSecrets(
        [
          `requests: ${JSON.stringify(github.requests.slice(-20))}`,
          `runs: ${JSON.stringify(worker.runRecords())}`,
          worker.tail(),
        ].join("\n"),
        [github.token],
      );
    const cli = async (...args: string[]) => {
      const result = await worker.runCli(args);
      expect(result.exitCode, `${args.join(" ")}\n${result.stderr}\n${detail()}`).toBe(0);
      return result;
    };
    const tomlPath = join(worker.workspaceDir, "workspace.toml");

    /** Wait for the `count`th run of `id` to settle; returns it as the CLI lists it. */
    const settledTrial = async (id: string, count: number): Promise<ApiRun> => {
      const row = await worker.waitFor(`run ${count} of ${id} to finish`, () => {
        const runs = worker.automationRuns(id);
        const settled = runs.every((run) => run.status !== "in_progress");
        return runs.length === count && settled ? runs.at(-1) : undefined;
      });
      const { runs } = singleJson<{ runs: ApiRun[] }>(
        await cli("worker", "runs", "--automation", id, "--json"),
      );
      const listed = runs.find((run) => run.id === row.id);
      if (!listed) throw new Error(`run ${row.id} is not listed\n${detail()}`);
      return listed;
    };
    const expectNothingPublished = async () => {
      expect(await worker.remoteBranches(), detail()).toEqual([worker.baseBranch]);
      expect(github.pulls, detail()).toEqual([]);
      expect(github.writes(), detail()).toEqual([]);
    };

    const expectResultKept = async (runId: number) => {
      const { artifacts } = singleJson<{ artifacts: Artifact[] }>(
        await cli("worker", "runs", "artifacts", String(runId), "--json"),
      );
      const content = async (key: string) => {
        const artifact = artifacts.find((item) => item.key === key);
        if (!artifact) throw new Error(`no ${key}: ${JSON.stringify(artifacts)}\n${detail()}`);
        return (await cli("worker", "runs", "artifacts", String(runId), artifact.id)).stdout;
      };
      expect(artifacts.map((item) => item.title)).toContain("Trial diff (1 file)");
      expect(await content("trial-diff")).toContain(CHANGED_LINE);
      expect(await content("trial-report")).toContain("## What changed");
    };

    try {
      await worker.prepare();
      wireGitHubWorker(worker, github);
      const gate = holdAgents(worker);
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, { describe: detail });

      // The configured automation comes due while its own trial is running.
      const started = await cli("automations", "try", CONFIGURED);
      expect(started.stdout).toContain(`Trial of "${CONFIGURED}" started`);
      const schedule = () =>
        worker.automationSchedules().find((row) => row.automation_id === CONFIGURED)!;
      expect(schedule().last_scheduled_at).toBeNull();
      await worker.waitFor("the trial's agent to start", () =>
        worker.agentInvocations().length === 1 ? true : undefined,
      );
      const again = await worker.runCli(["automations", "try", CONFIGURED]);
      expect(again.exitCode).toBe(1);
      expect(again.stderr).toContain("in progress");
      worker.setScheduleNextDue(CONFIGURED, Date.now() - 1_000, { whileRunning: true });
      // Any reload re-arms the schedule timer from the moved cursor.
      worker.appendAutomation({
        id: "reload-nudge",
        enabled: false,
        cron: NEVER_CRON,
        prompt: "Never runs.",
      });
      await worker.waitForOutput(
        new RegExp(`\\[automation:${CONFIGURED}\\] occurrence skipped: previous run is active`),
        20_000,
        "the due occurrence to be skipped",
      );
      gate.release();
      const configured = await settledTrial(CONFIGURED, 1);
      expect(configured, detail()).toMatchObject({ status: "succeeded", trial: true });
      // `open_pr` is off, so this run makes no commit; its diff is kept all the same.
      await expectResultKept(configured.id);
      await expectNothingPublished();

      // A pack that is not installed.
      const toml = readFileSync(tomlPath, "utf8");
      await cli("automations", "try", PACK, "--repo", worker.repoName);
      const trial = await settledTrial(PACK, 1);
      expect(trial, detail()).toMatchObject({ status: "succeeded", trial: true });
      await expectNothingPublished();
      expect(readFileSync(tomlPath, "utf8")).toBe(toml);
      expect(existsSync(join(worker.workspaceDir, "prompts"))).toBe(false);
      expect(worker.automationSchedules().map((row) => row.automation_id)).toEqual([CONFIGURED]);

      // The result outlives the worktree.
      await worker.waitFor("the trial's worktree to be removed", () =>
        worker.allTaskWorktrees().length === 0 ? true : undefined,
      );
      await expectResultKept(trial.id);
      expect((await cli("worker", "runs", "show", String(trial.id))).stdout).toMatch(/trial/i);

      // A retry of a trial is a trial, here of a disabled automation that fails.
      await cli("automations", "try", FAILING);
      const failed = await settledTrial(FAILING, 1);
      expect(failed.trial, detail()).toBe(true);
      expect(failed.status, detail()).not.toBe("succeeded");
      await expectNothingPublished();
      const retried = await fetch(`${baseUrl}/api/runs/${failed.id}/retry`, {
        method: "POST",
        headers: dashboardWriteHeaders(baseUrl),
        body: "{}",
      });
      expect(retried.status, await retried.text()).toBe(202);
      expect((await settledTrial(FAILING, 2)).trial, detail()).toBe(true);
      await expectNothingPublished();

      const stats = (await (await fetch(`${baseUrl}/api/stats?window=all`)).json()) as {
        stats: { totals: { runs: number }; automations?: unknown };
      };
      expect(stats.stats.totals.runs).toBe(0);
      expect(stats.stats).not.toHaveProperty("automations");
    } finally {
      await worker.dispose();
      github.stop();
    }
  },
  240_000,
);
