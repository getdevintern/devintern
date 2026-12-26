/**
 * Trying a suggested automation from the worker's dashboard, offline against a
 * loopback GitHub: the trial publishes nothing, its diff is served, the
 * suggestion links to it, and adding the pack from the run keeps the chosen
 * schedule and ends the suggestion.
 *
 * Production code:
 * `packages/code/src/lib/observability/dashboard-automation-trial.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  dashboardBaseUrl,
  dashboardWriteHeaders,
  waitForDashboardHealth,
} from "../../helpers/dashboard";
import { wireGitHubWorker } from "../../helpers/github-worker-wiring";
import { redactSecrets } from "../../helpers/tracker-forge-pr";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const PACK = "dependency-security";
const KEY = `pack:${PACK}:fixture`;
/** Midnight on January 1st: scheduled, but never due during the test. */
const NEVER = "0 0 1 1 *";

interface RunDetail {
  run: { status: string; trial?: boolean };
  artifacts: { id: string; key: string }[];
  addPack?: unknown;
}

test.skipIf(!existsSync(cliPath))(
  "a pack tried in the dashboard is added from its trial",
  async () => {
    const github = new FakeGitHubIssues([]);
    const port = await freePort();
    const baseUrl = dashboardBaseUrl("127.0.0.1", port);
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-dashboard-try-",
      dashboard: { port, tailscaleAutodetect: false },
      automations: [
        { id: "e2e-audit", cron: NEVER, prompt: "Audit the fixture.", repo: "fixture" },
      ],
    });
    const detail = () => redactSecrets(worker.tail(), [github.token]);
    const get = async <T>(path: string): Promise<T> => {
      const response = await fetch(`${baseUrl}${path}`);
      expect(response.status, detail()).toBe(200);
      return (await response.json()) as T;
    };
    const post = async (path: string, body: unknown) => {
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: dashboardWriteHeaders(baseUrl),
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as unknown };
    };
    try {
      await worker.prepare();
      const seed = join(worker.root, "seed");
      writeFileSync(join(seed, "Cargo.lock"), "version = 4\n");
      for (const args of [["add", "Cargo.lock"], ["commit", "-m", "Add a lockfile"], ["push"]]) {
        const git = Bun.spawnSync(["git", ...args], { cwd: seed, env: worker.env });
        expect(git.exitCode, git.stderr.toString()).toBe(0);
      }
      // Stands in for the checkout that the first run makes.
      const checkout = join(worker.workspaceDir, "worktrees", "fixture", "base");
      mkdirSync(checkout, { recursive: true });
      writeFileSync(join(checkout, "Cargo.lock"), "version = 4\n");
      wireGitHubWorker(worker, github);
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, { describe: detail });
      expect(await get("/api/advisor")).toMatchObject({
        opportunities: [{ key: KEY, status: "open" }],
      });
      expect(await get("/api/automation-packs")).not.toHaveProperty("trialsUnavailable");

      const trial = `/api/automations/${PACK}/trial`;
      expect(await post(trial, { repo: "fixture", schedule: "daily" })).toMatchObject({
        status: 400,
      });
      rmSync(checkout, { recursive: true });
      const started = await post(trial, { repo: "fixture", schedule: NEVER });
      expect(started, detail()).toMatchObject({ status: 202, body: { trial: true } });
      const { id } = await worker.waitFor("the trial to finish", () =>
        worker.automationRuns(PACK).find((run) => run.status !== "in_progress"),
      );

      const result = await get<RunDetail>(`/api/runs/${id}`);
      expect(result.run, detail()).toMatchObject({ status: "succeeded", trial: true });
      const diff = result.artifacts.find(({ key }) => key === "trial-diff");
      expect(
        (await get<{ content: string }>(`/api/runs/${id}/artifacts/${diff?.id}`)).content,
      ).toContain('+export const greeting = "Hello, world!";');
      expect(await worker.remoteBranches()).toEqual([worker.baseBranch]);
      expect(github.writes()).toEqual([]);
      expect(await get("/api/advisor")).toMatchObject({
        opportunities: [{ key: KEY, status: "open", latestTrial: { runId: id } }],
      });

      expect(result.addPack).toEqual({ packId: PACK, repo: "fixture", schedule: NEVER });
      expect(await post("/api/automations", result.addPack), detail()).toMatchObject({
        status: 201,
        body: { automationId: PACK, reload: "applied" },
      });
      expect(await get("/api/advisor?all=true")).toMatchObject({
        opportunities: [{ key: KEY, status: "resolved" }],
      });
      expect(await get(`/api/runs/${id}`)).not.toHaveProperty("addPack");
      const { automations } = await get<{ automations: { id: string; schedule?: string }[] }>(
        "/api/automations",
      );
      expect(automations.find((automation) => automation.id === PACK)?.schedule).toBe(NEVER);
    } finally {
      await worker.dispose();
      github.stop();
    }
  },
  180_000,
);
