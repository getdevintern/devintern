/**
 * Orchestrator plans with pull requests and scripted supervisor and reviewer
 * turns: the fixture of `github-plans.ts` with `supervisor-script.ts` installed,
 * a refusing proxy, and readers over `worker plans show --json`.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { withGitHubPlanFixture } from "./github-plans";
import type { GitHubPlanFixture } from "./github-plans";
import type { PlanDoc } from "./plans";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import { installSupervisorAgent, UNSANDBOXED_ASSISTANT_TOML } from "./supervisor-script";
import type { SupervisorScript } from "./supervisor-script";
import { unixSocketSkipReason } from "./unix-socket";
import { cliPath } from "./worker";
import type { WorkerFixture } from "./worker";
import { cliReadJson, pollCli } from "./worker-cli-state";

const cliMissing = !existsSync(cliPath);
// Supervisor and reviewer turns reach their plan tools over the MCP bridge's Unix socket.
const noSockets = await unixSocketSkipReason();
if (noSockets && !cliMissing) {
  console.warn(`Skipping the supervised pull request plan tests: ${noSockets}`);
}
const socketNote = noSockets ? ` [skipped: ${noSockets}]` : "";

export type ShownPlan = Omit<PlanDoc, "events" | "tasks"> & {
  events: Array<{ kind: string; actor: string; detail: Record<string, unknown> }>;
  tasks: Array<PlanDoc["tasks"][number] & { taskKey?: string; decisions?: unknown }>;
};

export const eventsOf = (plan: ShownPlan, kind: string) =>
  plan.events.filter((event) => event.kind === kind);

/** Poll `worker plans show --json` until `done`. */
export function waitForShownPlan(
  worker: WorkerFixture,
  planId: string,
  what: string,
  done: (plan: ShownPlan) => boolean,
): Promise<ShownPlan> {
  return pollCli(
    worker,
    what,
    async () => {
      const plan = (await cliReadJson(worker, ["plans", "show", planId])) as ShownPlan;
      return done(plan) ? plan : undefined;
    },
    120_000,
  );
}

/**
 * A test on a prepared, not yet started worker whose agent follows `script` and
 * whose `gh pr diff` prints `diff`. Afterwards the GitHub fake and the proxy
 * must have seen no unexpected request.
 */
export function supervisedPrTest(
  name: string,
  options: { script: SupervisorScript; diff: string; workspaceToml?: string },
  fn: (fixture: GitHubPlanFixture) => Promise<void>,
): void {
  const run = async () => {
    const proxy = await startRecordingProxy();
    try {
      const tables = [UNSANDBOXED_ASSISTANT_TOML, options.workspaceToml ?? ""].join("\n\n");
      await withGitHubPlanFixture({ workspaceTomlTables: tables }, async (fixture) => {
        const { worker, github } = fixture;
        Object.assign(worker.env, proxyEnvironment(proxy.url));
        installSupervisorAgent(worker, options.script);
        fixture.serveDiff(options.diff);
        await fn(fixture);
        expect(github.unexpectedRequests).toEqual([]);
        expect(proxy.requests()).toEqual([]);
      });
    } finally {
      await proxy.close();
    }
  };
  test.skipIf(cliMissing || noSockets !== undefined)(`${name}${socketNote}`, run, 240_000);
}
