/**
 * A disabled automation or estimation keeps its stored schedule row, but no
 * surface (dashboard API, `worker automations`) reports a next run for it.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DashboardFixture, waitForDashboardHealth } from "../../helpers/dashboard";
import { freePort } from "../../helpers/free-port";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { cliReadJson } from "../../helpers/worker-cli-state";
import { FakeJiraTracker } from "../../providers/fake-jira";

// Midnight on January 1st: nothing comes due on its own during the test.
const NEVER_CRON = "0 0 1 1 *";
const DISABLED = ["off-past", "off-future", "estimation:off-sweep"];
const DAY_MS = 86_400_000;

interface ListedAutomation {
  id: string;
  enabled: boolean;
  nextDueAt?: number;
}

async function listed(baseUrl: string): Promise<Map<string, ListedAutomation>> {
  const response = await fetch(`${baseUrl}/api/automations`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { automations: ListedAutomation[] };
  return new Map(body.automations.map((item) => [item.id, item]));
}

test.skipIf(!existsSync(cliPath))(
  "disabled automations and estimations report no next run",
  async () => {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const prompt = "List the fixture files.";
    // Estimation needs a tracker that can estimate; no sweep comes due here.
    const tracker = new FakeJiraTracker();
    const worker = new WorkerFixture({
      tracker: "jira",
      env: tracker.environment(),
      dashboard: { port, tailscaleAutodetect: false },
      automations: ["on", "off-past", "off-future"].map((id) => ({
        id,
        cron: NEVER_CRON,
        prompt,
      })),
      estimations: [{ id: "off-sweep", cron: NEVER_CRON, query: "all" }],
    });
    let standalone: DashboardFixture | undefined;
    try {
      await worker.prepare();
      // Run everything enabled once, so each entry has a durable schedule row.
      worker.start();
      await worker.waitForReady();
      await worker.waitFor("four durable schedule rows", () =>
        worker.automationSchedules().length === 4 ? true : undefined,
      );
      await worker.stop();

      const tomlPath = join(worker.workspaceDir, "workspace.toml");
      let toml = readFileSync(tomlPath, "utf8");
      for (const id of ["off-past", "off-future", "off-sweep"]) {
        const entry = `id = "${id}"\nenabled = true`;
        expect(toml).toContain(entry);
        toml = toml.replace(entry, `id = "${id}"\nenabled = false`);
      }
      writeFileSync(tomlPath, toml);
      const past = Date.now() - 35 * DAY_MS;
      const future = Date.now() + 35 * DAY_MS;
      worker.setScheduleNextDue("on", future);
      worker.setScheduleNextDue("off-past", past);
      worker.setScheduleNextDue("off-future", future);
      worker.setScheduleNextDue("estimation:off-sweep", past);

      const expectNoNextRun = async () => {
        const entries = await listed(baseUrl);
        expect(entries.get("on")).toMatchObject({ enabled: true, nextDueAt: future });
        for (const id of DISABLED) {
          expect(entries.get(id)).toMatchObject({ enabled: false });
          expect(entries.get(id)).not.toHaveProperty("nextDueAt");
        }
      };

      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, { describe: () => worker.tail() });
      await expectNoNextRun();

      const { automations } = (await cliReadJson(worker, ["automations"])) as {
        automations: ListedAutomation[];
      };
      for (const item of automations.filter((entry) => DISABLED.includes(entry.id))) {
        expect(item).not.toHaveProperty("nextDueAt");
      }
      const text = await worker.runCli(["worker", "automations"]);
      expect(text.exitCode).toBe(0);
      for (const id of DISABLED) {
        const row = text.stdout.split("\n").find((line) => line.startsWith(`${id} `));
        // ID, KIND, ENABLED, SCHEDULE, REPO, NEXT DUE, LAST RUN
        expect(row?.trim().split(/ {2,}/)[5]).toBe("-");
      }

      // The standalone dashboard reads the rows itself, without a scheduler.
      await worker.stop();
      standalone = await DashboardFixture.start(worker);
      const entries = await listed(standalone.baseUrl);
      expect(entries.get("on")?.nextDueAt).toBe(future);
      for (const id of DISABLED) expect(entries.get(id)).not.toHaveProperty("nextDueAt");

      // The stored anchors survive for re-enabling.
      expect(
        Object.fromEntries(
          worker.automationSchedules().map((row) => [row.automation_id, row.next_due_at]),
        ),
      ).toEqual({
        on: future,
        "off-past": past,
        "off-future": future,
        "estimation:off-sweep": past,
      });
    } finally {
      await standalone?.stop().catch(() => undefined);
      await worker.dispose().finally(() => tracker.cleanup());
    }
  },
  120_000,
);
