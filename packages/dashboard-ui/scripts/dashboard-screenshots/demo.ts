/**
 * The seeded demo dashboard a step run captures: built from the task worktree,
 * served against a throwaway workspace inside bubblewrap, and recorded to files
 * the agent can read without reaching the server.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { SNAPSHOT_DATA_DIR, snapshotFile } from "../../src/lib/demo-snapshot";
import type { StepResources } from "./resources";

const BUILD_TIMEOUT_MS = 300_000;
const SEED_TIMEOUT_MS = 120_000;
const HEALTH_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Endpoints `snapshot.ts` leaves out, because the published demo answers them
 * from fixtures or not at all. Recorded here so that demo stays as it is.
 */
const EXTRA_URLS = [
  "/api/notifications?limit=200",
  "/api/notifications/unread-count",
  "/api/notifications/mutes",
  "/api/plans",
];

export interface DemoRequest {
  /** Task worktree the dashboard is built from. */
  workingDir: string;
  /** Directory of this step run, for the server log and the recorded data. */
  stepDir: string;
}

export interface Demo {
  baseUrl: string;
  /** Recorded API responses; `/api/x` is `<dataDir>/api/x.json`. */
  dataDir: string;
}

function freePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = server.port;
  server.stop(true);
  if (!port) throw new Error("no free loopback port");
  return port;
}

async function waitForHealth(baseUrl: string, exited: () => boolean): Promise<void> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline && !exited()) {
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await Bun.sleep(250);
  }
  throw new Error(
    exited()
      ? "the demo dashboard exited before it was ready"
      : `the demo dashboard was not ready within ${HEALTH_TIMEOUT_MS} ms`,
  );
}

/** Ids of the plans in a `GET /api/plans` body. */
function planIds(body: unknown): string[] {
  const plans = (body as { plans?: unknown } | null)?.plans;
  if (!Array.isArray(plans)) return [];
  return plans
    .map((plan: unknown) => (plan as { id?: unknown } | null)?.id)
    .filter((id): id is string => typeof id === "string");
}

/**
 * Record the Inbox and Plans responses next to a `snapshot.ts` recording. An
 * endpoint the worktree's server does not answer is skipped: it only means the
 * agent has less to look up.
 *
 * @param baseUrl - Running demo server
 * @param dataDir - Directory `snapshot.ts` recorded into
 */
export async function recordInboxAndPlans(baseUrl: string, dataDir: string): Promise<void> {
  const record = async (url: string): Promise<unknown> => {
    try {
      const response = await fetch(new URL(url, baseUrl), {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const file = snapshotFile(url);
      if (!response.ok || !file) return null;
      const body: unknown = await response.json();
      const path = join(dataDir, file.slice(SNAPSHOT_DATA_DIR.length + 1));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(body));
      return body;
    } catch {
      return null;
    }
  };
  for (const url of EXTRA_URLS) {
    const body = await record(url);
    if (url !== "/api/plans") continue;
    for (const id of planIds(body)) await record(`/api/plans/${encodeURIComponent(id)}`);
  }
}

/** Build, seed, serve and record the demo. `resources` owns the server and its workspace. */
export async function startDemo(request: DemoRequest, resources: StepResources): Promise<Demo> {
  const { workingDir, stepDir } = request;
  if (!Bun.which("bwrap")) throw new Error("bubblewrap (bwrap) is required for the demo sandbox");
  const uiDir = join(workingDir, "packages/dashboard-ui");
  if (!existsSync(join(uiDir, "scripts/demo/serve.ts"))) {
    throw new Error("packages/dashboard-ui/scripts/demo is missing from this checkout");
  }
  if (!existsSync(join(workingDir, "node_modules"))) {
    await resources.run(["bun", "install", "--frozen-lockfile"], workingDir, BUILD_TIMEOUT_MS);
  }
  await resources.run(["bun", "run", "build"], uiDir, BUILD_TIMEOUT_MS);

  const workspace = resources.tempDir("devintern-shots-data-");
  // The workspace appears at /srv/devintern, so ~/.devintern is never touched.
  const sandbox = [
    ..."bwrap --die-with-parent --dev-bind / / --tmpfs /srv --bind".split(" "),
    workspace,
    "/srv/devintern",
    ..."--setenv DEVINTERN_WORKSPACE_DIR /srv/devintern".split(" "),
    ..."--setenv HOME /home/worker".split(" "),
    ..."--setenv DASHBOARD_TAILSCALE_AUTODETECT 0".split(" "),
  ];
  await resources.run(
    [...sandbox, "bun", "run", "scripts/demo/seed.ts", "/srv/devintern"],
    uiDir,
    SEED_TIMEOUT_MS,
  );
  const port = freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = resources.spawn(
    [...sandbox, "bun", "run", "scripts/demo/serve.ts", "/srv/devintern", String(port)],
    { cwd: uiDir, log: join(stepDir, "server.log") },
  );
  await waitForHealth(baseUrl, () => server.exitCode !== null || server.signalCode !== null);

  const dataDir = join(stepDir, "demo-data");
  await resources.run(
    ["bun", "run", "scripts/demo/snapshot.ts", baseUrl, dataDir],
    uiDir,
    SEED_TIMEOUT_MS,
  );
  await recordInboxAndPlans(baseUrl, dataDir);
  return { baseUrl, dataDir };
}
