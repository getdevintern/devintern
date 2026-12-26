/**
 * Adding a bundled automation from the worker's dashboard: refused requests
 * leave `workspace.toml` alone, and an accepted one is served by the running
 * worker without a restart and ends the advisor's suggestion.
 *
 * Production code:
 * `packages/code/src/lib/observability/dashboard-automation-packs.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dashboardWriteHeaders, waitForDashboardHealth } from "../../helpers/dashboard";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";

const builtCli = existsSync(cliPath);
const KEY = "pack:dependency-security:fixture";
/** Midnight on January 1st: scheduled, but never due during the test. */
const NEVER = "0 0 1 1 *";

test.skipIf(!builtCli)(
  "a pack added in the dashboard is scheduled without a worker restart",
  async () => {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-dashboard-add-automation-",
      dashboard: { port, tailscaleAutodetect: false },
      automations: [
        { id: "e2e-audit", cron: NEVER, prompt: "Audit the fixture.", repo: "fixture" },
      ],
    });
    const get = async (path: string): Promise<unknown> => {
      const response = await fetch(`${baseUrl}${path}`);
      expect(response.status, worker.tail()).toBe(200);
      return response.json();
    };
    const add = async (body: unknown) => {
      const response = await fetch(`${baseUrl}/api/automations`, {
        method: "POST",
        headers: dashboardWriteHeaders(baseUrl),
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as unknown };
    };
    try {
      await worker.prepare();
      const configPath = join(worker.workspaceDir, "workspace.toml");
      // Registered for manual runs only, like `worker add-repo --manual-only`.
      writeFileSync(
        configPath,
        `${readFileSync(configPath, "utf8")}\n[[repos]]\nname = "laptop"\nremote = "https://github.com/acme/laptop.git"\nmanual_only = true\n`,
      );
      const checkout = join(worker.workspaceDir, "worktrees", "fixture", "base");
      mkdirSync(checkout, { recursive: true });
      writeFileSync(join(checkout, "Cargo.lock"), "version = 4\n");
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, { describe: () => worker.tail() });

      expect(await get("/api/advisor")).toMatchObject({
        opportunities: [{ key: KEY, status: "open" }],
      });
      const packs = (await get("/api/automation-packs")) as {
        packs: { id: string; prompt: string }[];
        repos: { name: string }[];
      };
      expect(packs.repos.map(({ name }) => name)).toEqual(["fixture"]);
      const pack = packs.packs.find(({ id }) => id === "dependency-security");
      expect(pack?.prompt.length).toBeGreaterThan(200);

      const request = { packId: "dependency-security", repo: "fixture", schedule: NEVER };
      const before = readFileSync(configPath, "utf8");
      for (const [refused, status] of [
        [{ ...request, schedule: "every monday" }, 400],
        [{ ...request, packId: "nope" }, 404],
        [{ ...request, repo: "laptop" }, 409],
        [{ ...request, prompt: "Something else" }, 400],
      ] as const) {
        expect(await add(refused)).toMatchObject({ status, body: { error: expect.any(String) } });
      }
      expect(readFileSync(configPath, "utf8")).toBe(before);

      const added = await add(request);
      expect(added, worker.tail()).toMatchObject({
        status: 201,
        body: { automationId: "dependency-security", repo: "fixture", reload: "applied" },
      });
      // Listed by the scheduler of the worker that was running all along.
      const { automations } = (await get("/api/automations")) as {
        automations: { id: string; schedule?: string; prompt: string; nextDueAt?: number }[];
      };
      const listed = automations.find(({ id }) => id === "dependency-security");
      expect(listed).toMatchObject({ schedule: NEVER, repo: "fixture", openPr: true });
      expect(listed?.prompt.trimEnd()).toBe(pack?.prompt ?? "missing");
      expect(listed?.nextDueAt).toBeGreaterThan(Date.now());
      expect(await get("/api/advisor?all=true")).toMatchObject({
        opportunities: [{ key: KEY, status: "resolved" }],
      });

      const proposals = await worker.runCli(["worker", "proposals", "list", "--all", "--json"]);
      expect(proposals.exitCode, proposals.stderr).toBe(0);
      expect(JSON.stringify(singleJson(proposals))).toContain("dashboard:local");
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
