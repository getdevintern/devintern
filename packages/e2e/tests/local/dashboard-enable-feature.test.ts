/**
 * Enabling a worker feature the advisor suggests, from the worker's dashboard:
 * the change is shown first, needs `admin`, writes only what was shown, is
 * served by the running worker without a restart, and ends the suggestion.
 *
 * Production code:
 * `packages/code/src/lib/observability/dashboard-advisor-enable.ts`.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dashboardWriteHeaders, waitForDashboardHealth } from "../../helpers/dashboard";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";

const KEY = "feature:pr-limit:web";
const PATH = `/api/advisor/opportunities/${encodeURIComponent(KEY)}`;
const LINE = "max_open_prs = 10";

test.skipIf(!existsSync(cliPath))(
  "a suggested pull request limit is enabled in the dashboard without a worker restart",
  async () => {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    // Refuses every request to a code host.
    const proxy = await startRecordingProxy();
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-dashboard-enable-feature-",
      dashboard: { port, tailscaleAutodetect: false },
      // Midnight on January 1st: gives the worker something to serve, but never due.
      automations: [
        { id: "e2e-audit", cron: "0 0 1 1 *", prompt: "Audit the fixture.", repo: "fixture" },
      ],
      env: proxyEnvironment(proxy.url),
    });
    const send = async (path: string, init?: RequestInit) => {
      const response = await fetch(`${baseUrl}${path}`, init);
      return { status: response.status, body: (await response.json()) as unknown };
    };
    const enable = (body: unknown, headers: Record<string, string> = {}) =>
      send(`${PATH}/enable`, {
        method: "POST",
        headers: { ...dashboardWriteHeaders(baseUrl), ...headers },
        body: JSON.stringify(body),
      });
    try {
      await worker.prepare();
      const configPath = join(worker.workspaceDir, "workspace.toml");
      writeFileSync(
        configPath,
        `${readFileSync(configPath, "utf8")}\n# The website\n[[repos]]\nname = "web" # public\nremote = "https://github.com/acme/web.git"\n\n[repos.env]\nGITHUB_TOKEN = "e2e-not-a-token"\n`,
      );
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, { describe: () => worker.tail() });

      const db = new Database(worker.dbPath);
      db.run("PRAGMA busy_timeout = 5000");
      const now = Date.now();
      for (let number = 1; number <= 10; number++) {
        db.query(
          `INSERT INTO agent_prs (provider, instance_url, project_path, change_number, web_url,
             repo, pr_number, state, created_at, updated_at)
           VALUES ('github', 'https://github.com', 'acme/web', ?1, ?2, 'acme/web', ?1, 'open', ?3, ?3)`,
        ).run(number, `https://github.com/acme/web/pull/${number}`, now);
      }
      db.close();

      expect(await send("/api/advisor"), worker.tail()).toMatchObject({
        status: 200,
        body: {
          findings: [],
          opportunities: [
            {
              key: KEY,
              status: "open",
              action: { kind: "config_change", lines: [LINE], repos: ["web"] },
            },
          ],
        },
      });
      const before = readFileSync(configPath, "utf8");
      const advise = await worker.runCli(["worker", "advise"]);
      expect(advise.stdout, advise.stderr).toContain(
        `Set in workspace.toml, under [[repos]] "web":\n     ${LINE}`,
      );

      const preview = await send(`${PATH}/change`);
      expect(preview, worker.tail()).toMatchObject({ status: 200, body: { repos: ["web"] } });
      const { diff, baseHash } = preview.body as { diff: string; baseHash: string };
      expect(diff.split("\n").filter((line) => /^[+-](?![+-])/.test(line))).toEqual([`+${LINE}`]);

      const created = await worker.runCli([
        "worker",
        "access",
        "token",
        "create",
        "--label",
        "e2e actor",
        "--level",
        "act",
        "--json",
      ]);
      const { token } = singleJson<{ token: string }>(created);
      const actor = { Authorization: `Bearer ${token}` };
      expect(await enable({ baseHash }, actor)).toMatchObject({
        status: 403,
        body: { requiredLevel: "admin" },
      });
      expect((await send(`${PATH}/change`, { headers: actor })).status).toBe(403);
      expect((await enable({ baseHash, toml: "" })).status).toBe(400);
      expect((await enable({ baseHash: "0".repeat(64) })).status).toBe(409);
      expect(readFileSync(configPath, "utf8")).toBe(before);

      expect(await enable({ baseHash }), worker.tail()).toMatchObject({
        status: 200,
        body: { key: KEY, reload: "applied" },
      });
      const remote = 'remote = "https://github.com/acme/web.git"\n';
      expect(readFileSync(configPath, "utf8")).toBe(before.replace(remote, `${remote}${LINE}\n`));
      expect(await send("/api/advisor?all=true")).toMatchObject({
        body: { opportunities: [{ key: KEY, status: "resolved" }] },
      });
    } finally {
      await worker.dispose();
      await proxy.close();
    }
  },
  180_000,
);
