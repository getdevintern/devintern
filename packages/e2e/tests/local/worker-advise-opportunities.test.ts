/**
 * Opportunities in `devintern worker advise`: a repository with a lockfile and
 * no update tool gets one suggestion from the CLI and `GET /api/advisor`, a
 * dismissal survives a worker restart, and running the printed command installs
 * the pack and ends the suggestion. A Sentry SDK without a monitor, and a task
 * queued by hand again and again, are suggested with a guide instead.
 *
 * Production code: `packages/code/src/lib/advisor/opportunities.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listNotifications, waitForDashboardHealth } from "../../helpers/dashboard";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";

const builtCli = existsSync(cliPath);
const KEY = "pack:dependency-security:fixture";

interface AdvisorBody {
  checkCount: number;
  findings: unknown[];
  opportunities: { key: string; status: string; detail: string; action: unknown }[];
  moreOpportunities: number;
}

test.skipIf(!builtCli)(
  "worker advise suggests a pack until it is dismissed or installed",
  async () => {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-worker-opportunities-",
      dashboard: { port, tailscaleAutodetect: false },
      // Midnight on January 1st: gives the worker something to serve, but never due.
      automations: [
        { id: "e2e-audit", cron: "0 0 1 1 *", prompt: "Audit the fixture.", repo: "fixture" },
      ],
    });
    const advise = async (...args: string[]): Promise<AdvisorBody> => {
      const result = await worker.runCli(["worker", "advise", ...args, "--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      return singleJson<AdvisorBody>(result);
    };
    const start = async () => {
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, { describe: () => worker.tail() });
    };
    try {
      await worker.prepare();
      await start();
      expect(await advise()).toMatchObject({ opportunities: [], moreOpportunities: 0 });

      const checkout = join(worker.workspaceDir, "worktrees", "fixture", "base");
      mkdirSync(checkout, { recursive: true });
      writeFileSync(join(checkout, "Cargo.lock"), "version = 4\n");
      expect(await advise()).toMatchObject({
        checkCount: 7,
        findings: [],
        opportunities: [
          {
            key: KEY,
            status: "open",
            detail: "fixture has a Cargo.lock and no Dependabot or Renovate configuration.",
            action: { kind: "add_pack", packId: "dependency-security" },
          },
        ],
        moreOpportunities: 0,
      });
      const response = await fetch(`${baseUrl}/api/advisor`);
      expect((await response.json()) as AdvisorBody).toMatchObject({
        findings: [],
        opportunities: [{ key: KEY }],
      });
      expect((await listNotifications(baseUrl)).notifications).toEqual([]);

      const dismissed = await worker.runCli(["worker", "advise", "dismiss", KEY, "--json"]);
      expect(singleJson(dismissed)).toMatchObject({
        opportunity: { key: KEY, status: "dismissed" },
      });
      await worker.stop();
      await start();
      await worker.stop();
      expect((await advise()).opportunities).toEqual([]);
      expect((await advise("--all")).opportunities).toMatchObject([
        { key: KEY, status: "dismissed" },
      ]);
      const fixed = await worker.runCli(["worker", "advise", "fixed", KEY, "--json"]);
      expect(fixed.exitCode).toBe(1);
      expect(singleJson(fixed)).toMatchObject({ errorCode: "invalid_arguments" });

      const reopened = await worker.runCli(["worker", "advise", "reopen", KEY]);
      expect(reopened.stdout).toContain(`${KEY} is now open`);
      const text = (await worker.runCli(["worker", "advise"])).stdout;
      expect(text).toContain(`Key:  ${KEY}`);
      const command = /Add: {2}devintern (automations add .*)/.exec(text)?.[1];
      expect(command).toStartWith("automations add dependency-security --repo fixture");

      const added = await worker.runCli((command ?? "").split(" "));
      expect(added.exitCode, added.stderr).toBe(0);
      expect(readFileSync(join(worker.workspaceDir, "workspace.toml"), "utf8")).toContain(
        'id = "dependency-security"',
      );
      expect((await advise()).opportunities).toEqual([]);

      writeFileSync(
        join(checkout, "package.json"),
        JSON.stringify({ dependencies: { "@sentry/node": "^9.0.0" } }),
      );
      const addTask = async () => {
        const task = await worker.runCli([
          "worker",
          "add",
          "--repo",
          "fixture",
          "--title",
          "Update the changelog",
          "--body",
          "Add the merged changes.",
          "--json",
        ]);
        expect(task.exitCode, task.stderr).toBe(0);
      };
      for (let count = 0; count < 3; count++) await addTask();
      const sentry = {
        key: "sentry-unmonitored:fixture",
        action: { kind: "open_docs" },
        docsPath: "/docs/code/sentry-integration",
      };
      expect((await advise()).opportunities).toMatchObject([sentry]);
      await addTask();
      expect((await advise()).opportunities).toMatchObject([
        sentry,
        {
          title: 'Run "Update the changelog" on a schedule',
          action: { kind: "open_docs" },
          docsPath: "/docs/code/automations",
        },
      ]);
      const guides = (await worker.runCli(["worker", "advise"])).stdout;
      expect(guides).toContain("Opportunities: what this workspace could gain from.");
      expect(guides).toContain("Docs: https://devintern.com/docs/code/sentry-integration");
      expect(guides).not.toContain("Add:  ");
      const dismissal = ["worker", "advise", "dismiss", sentry.key, "--json"];
      expect(singleJson(await worker.runCli(dismissal))).toMatchObject({
        opportunity: { key: sentry.key, status: "dismissed" },
      });
      expect((await advise()).opportunities).toHaveLength(1);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
