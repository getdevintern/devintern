/**
 * Free for public repositories: a signed-in worker with no paid license starts,
 * runs tasks only on repositories confirmed public, and keeps the PR footer.
 *
 * The workspace comes from `helpers/public-repos-worker.ts`. A second
 * repository has a local remote, so its visibility is unknown.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import { addLocalRepo, enqueue, withFreeWorker } from "../../helpers/public-repos-worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const HELD_LOCAL = '"local-only" needs a Solo or Team license';
const HELD_PRIMARY = "needs a Solo or Team license: Free for public repositories";

cliTest(
  "a mixed workspace runs the public repository with the footer and holds the other",
  () =>
    withFreeWorker(async (offline, license) => {
      const { worker, github } = offline;
      github.repoPrivate = false;
      addLocalRepo(offline);
      const held = await enqueue(offline, "Held task", "local-only");
      const task = await enqueue(offline, "Public task");
      worker.start();
      await worker.waitForReady();
      const { task: settled } = await worker.waitForSettled(task.id);

      expect(settled.status, offline.detail()).toBe("done");
      // `pr_attribution = false` is ignored on the free tier.
      expect(github.created?.body, offline.detail()).toContain("Opened by [DevIntern]");
      expect(worker.injectedTask(held.id)?.status).not.toBe("done");
      expect(worker.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);
      await worker.stop();
      expect(worker.logs).toContain(HELD_LOCAL);
      expect(worker.logs).toContain("https://devintern.com/pricing");
      expect(worker.logs).toContain("is ignored on Free for public repositories");
      expect(license.requests().every((request) => request.publicRepos)).toBe(true);
    }),
  120_000,
);

cliTest(
  "a private repository is neither run nor accepted by `worker add`",
  () =>
    withFreeWorker(async (offline) => {
      const { worker, github } = offline;
      github.repoPrivate = true;
      const added = await worker.runCli(["worker", "add", "--title", "Denied", "--json"]);
      expect(added.exitCode).toBe(1);
      expect(added.stderr).toContain(HELD_PRIMARY);

      const task = await enqueue(offline, "Private task");
      worker.start();
      await worker.waitForReady();
      await worker.waitForOutput(/Holding .*needs a Solo or Team license/);
      // Long enough for several drain ticks.
      await Bun.sleep(3_000);
      expect(worker.exitStatus, offline.detail()).toBeUndefined();
      expect(worker.injectedTask(task.id)?.status).toBe("pending");
      expect(worker.agentInvocations()).toEqual([]);
      expect(github.created).toBeUndefined();
      await worker.stop();
    }),
  120_000,
);

cliTest(
  "doctor and headless init name the tier and say which repositories it covers",
  () =>
    withFreeWorker(async (offline) => {
      const { worker, github } = offline;
      github.repoPrivate = false;
      addLocalRepo(offline);

      const doctor = await worker.runCli(["worker", "doctor", "--json"]);
      const report = JSON.parse(doctor.stdout) as Report;
      expect(report.version, doctor.stdout).toBe(1);
      expect(entitlementMessage(report), doctor.stdout).toContain("Free for public repositories");
      expect(coverage(report)).toEqual([
        { repo: expect.any(String), covered: true, reason: "public" },
        { repo: "local-only", covered: false, reason: "visibility_unknown" },
      ]);
      expect(report.result, doctor.stdout).toBe("success");
      expect(report.setup).not.toBe("not_ready");

      const init = await worker.runCli(["worker", "init", "--non-interactive", "--yes", "--json"], {
        env: { MARKDOWN_TASKS_DIR: join(worker.workspaceDir, "tasks") },
      });
      const setup = JSON.parse(init.stdout) as Report;
      expect(entitlementMessage(setup), init.stdout + init.stderr).toContain(
        "public repositories run free",
      );
      expect(coverage(setup)).toHaveLength(2);
      expect(setup.checks.filter((check) => check.status === "fail")).toEqual([]);

      github.repoPrivate = true;
      const denied = await worker.runCli(["worker", "doctor", "--json"]);
      const deniedReport = JSON.parse(denied.stdout) as Report;
      expect(entitlementMessage(deniedReport)).toContain("covers none");
      expect(coverage(deniedReport)[0]).toMatchObject({ covered: false, reason: "private" });
      expect(deniedReport.setup).toBe("not_ready");
      expect(denied.exitCode).toBe(1);
    }),
  120_000,
);

interface Report {
  version: number;
  result: string;
  setup?: string;
  checks: Array<{ name: string; status: string; message: string; coverage?: unknown }>;
}

function entitlementMessage(report: Report): string | undefined {
  return report.checks.find((check) => check.name === "entitlement")?.message;
}

function coverage(report: Report): unknown[] {
  return report.checks.flatMap((check) => (check.coverage ? [check.coverage] : []));
}
