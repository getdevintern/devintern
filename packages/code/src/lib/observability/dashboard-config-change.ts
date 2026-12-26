/** What follows a change the dashboard made to `workspace.toml`, whatever the change was. */

import { existsSync } from "fs";

import { configWriteResult } from "../proposals/apply-config";
import type { ReloadOutcome } from "../proposals/apply-config";
import { writtenConfigPayload } from "../proposals/propose";
import { ProposalStore } from "../state/proposals";
import type { DashboardData } from "./dashboard-data";

/** Shorter than Bun's 10s idle timeout, so the answer always gets out. */
const RELOAD_WAIT_MS = 6_000;

/** Used instead of the parser's message, which can quote a line that holds a secret. */
export const INVALID_CONFIG_MESSAGE =
  "workspace.toml is missing or invalid; fix it first (`devintern worker doctor` names the problem)";

interface ConfigChange {
  automationId: string;
  before: string;
  after: string;
  rationale: string;
  /** Audit identity (`dashboard:<login>`). */
  actor: string;
}

/** Run a side step of a change; its failure must not report the change as failed. */
export function followUp(what: string, step: () => void): void {
  try {
    step();
  } catch (error) {
    console.warn(`⚠️  Could not ${what}: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Keep who changed `workspace.toml` and how, next to the config changes the
 * assistant proposed (`devintern worker proposals list`).
 */
function recordChange(
  dbPath: string,
  { before, after, rationale, actor }: ConfigChange,
  result: { summary: string; detail: Record<string, unknown> },
): void {
  const store = new ProposalStore(dbPath);
  try {
    const { id } = store.create({
      kind: "workspace_config",
      payload: writtenConfigPayload(before, after),
      rationale,
    });
    if (store.claim(id)) store.markApplied(id, result, Date.now(), actor);
  } finally {
    store.close();
  }
}

/**
 * Wait briefly for the running worker to pick up a change that is written, and
 * record it.
 *
 * @returns What became of the change; `reload` is `applied` once the worker uses it
 */
export async function reportConfigChange(
  { workspaceDir, queueDbPath }: Pick<DashboardData, "workspaceDir" | "queueDbPath">,
  change: ConfigChange,
): Promise<{ summary: string; reload: ReloadOutcome["reload"] }> {
  const { summary, hash, outcome } = await configWriteResult(workspaceDir, {
    reloadWaitMs: RELOAD_WAIT_MS,
  });
  if (existsSync(queueDbPath)) {
    const detail = { hash, automationId: change.automationId, ...outcome };
    followUp("record the configuration change", () =>
      recordChange(queueDbPath, change, { summary, detail }),
    );
  }
  return { summary, reload: outcome.reload };
}
