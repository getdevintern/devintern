/**
 * Apply a `workspace_config` proposal: write the new `workspace.toml` only if
 * the file is still the version the proposal was made against, then report
 * whether the running worker applied or rejected it.
 */

import { acquireWorkspaceInitLock } from "../init/worker-init-fs";
import { writeFileAtomic } from "../utils/atomic-file";
import { LockManager } from "../lock-manager";
import type { PidLiveness } from "../lock-manager";
import type { ProposalResult, WorkspaceConfigProposalPayload } from "../state/proposals";
import { readAppliedConfigRecord } from "../workspace/config-reload";
import { workspaceConfigPath } from "../workspace/paths";
import { STARTUP_ONLY_SETTINGS } from "../workspace/worker-reload";
import { storedConfigProposalError } from "./propose";
import { readWorkspaceText } from "./workspace-text";

/** How long to wait for the worker's reload record after writing. */
export const DEFAULT_RELOAD_WAIT_MS = 10_000;

/** Result of one apply step; a failed step changed nothing. */
export type ApplyStepResult =
  | { ok: true; result: ProposalResult }
  | { ok: false; error: string; conflict?: boolean };

export interface ConfigApplyOptions {
  /** Upper bound on waiting for the reload record. */
  reloadWaitMs?: number;
  /** Poll interval while waiting. */
  pollMs?: number;
  /** Worker liveness (tests); defaults to the workspace worker lock. */
  workerRunning?: () => PidLiveness;
  sleep?: (ms: number) => Promise<void>;
}

export type ReloadOutcome =
  | { reload: "applied" }
  | { reload: "rejected"; reason: string }
  | { reload: "restart_required"; reason: string }
  | { reload: "no_worker" }
  | { reload: "timeout" };

/** Wait until the worker records the written version as applied or rejected. */
async function waitForReload(
  workspaceDir: string,
  hash: string,
  options: ConfigApplyOptions,
): Promise<ReloadOutcome> {
  const running =
    options.workerRunning?.() ??
    LockManager.readLockStatus(workspaceDir, ".worker.lock")?.running ??
    false;
  if (running === false) return { reload: "no_worker" };
  const deadline = Date.now() + (options.reloadWaitMs ?? DEFAULT_RELOAD_WAIT_MS);
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  for (;;) {
    const record = readAppliedConfigRecord(workspaceDir);
    if (record?.contentHash === hash) return { reload: "applied" };
    if (record?.rejection?.contentHash === hash) {
      return { reload: "rejected", reason: record.rejection.reason };
    }
    if (Date.now() >= deadline) return { reload: "timeout" };
    await sleep(options.pollMs ?? 250);
  }
}

function reloadSummary(outcome: ReloadOutcome): string {
  switch (outcome.reload) {
    case "applied":
      return "workspace.toml written; the running worker applied it.";
    case "rejected":
      return `workspace.toml written, but the running worker rejected it and keeps its previous config: ${outcome.reason}`;
    case "restart_required":
      return (
        "workspace.toml written. The change includes startup-only settings, so the running " +
        "worker keeps its previous config until it restarts. By default the worker will " +
        "restart itself when idle once running jobs finish; if " +
        "`[worker] restart_on_config_change = false`, run " +
        `\`devintern worker restart --when-idle\`. (${outcome.reason})`
      );
    case "no_worker":
      return "workspace.toml written; no worker is running to apply it (it takes effect when the worker starts).";
    case "timeout":
      return "workspace.toml written; the running worker has not reported a reload yet (check `devintern worker overview`).";
  }
}

/**
 * A rejection caused only by startup-only settings the change was known to
 * touch: the file is fine, the worker needs a restart to use it.
 */
function withRestartRequired(
  outcome: ReloadOutcome,
  restartRequired: readonly string[],
): ReloadOutcome {
  if (outcome.reload !== "rejected") return outcome;
  const startupOnly =
    restartRequired.includes(outcome.reason) ||
    STARTUP_ONLY_SETTINGS.some((setting) => setting.message === outcome.reason);
  return startupOnly ? { reload: "restart_required", reason: outcome.reason } : outcome;
}

/**
 * What the running worker made of the `workspace.toml` just written.
 *
 * @param restartRequired - Startup-only settings the change is known to touch
 */
export async function configWriteResult(
  workspaceDir: string,
  options: ConfigApplyOptions = {},
  restartRequired: readonly string[] = [],
): Promise<{ summary: string; hash: string; outcome: ReloadOutcome }> {
  const hash = readWorkspaceText(workspaceConfigPath(workspaceDir))?.hash ?? "";
  const reload = await waitForReload(workspaceDir, hash, options);
  const outcome = withRestartRequired(reload, restartRequired);
  return { summary: reloadSummary(outcome), hash, outcome };
}

/**
 * Check `baseHash` and write, holding the workspace write lock that
 * `devintern worker init` takes, so a concurrent writer cannot change the file
 * between the check and the rename.
 */
function writeIfUnchanged(
  workspaceDir: string,
  payload: WorkspaceConfigProposalPayload,
): ApplyStepResult | { ok: true; written: true } {
  const configPath = workspaceConfigPath(workspaceDir);
  const lock = acquireWorkspaceInitLock(workspaceDir);
  if (!lock.ok) return { ok: false, error: lock.error };
  try {
    const current = readWorkspaceText(configPath);
    if (!current) return { ok: false, error: `Cannot read ${configPath}.` };
    if (current.text === payload.text) {
      // An earlier apply wrote it and was interrupted before recording that.
      return {
        ok: true,
        result: {
          summary: "workspace.toml already holds this proposal; nothing was written.",
          detail: { configPath, hash: current.hash, reload: "already_written" },
        },
      };
    }
    if (current.hash !== payload.baseHash) {
      return {
        ok: false,
        conflict: true,
        error:
          "Conflict: workspace.toml changed since this proposal was made " +
          `(expected ${payload.baseHash.slice(0, 12)}, found ${current.hash.slice(0, 12)}). ` +
          "Discard it and ask for a new proposal against the current file.",
      };
    }
    const invalid = storedConfigProposalError(workspaceDir, payload, current.text);
    if (invalid) return { ok: false, error: invalid };
    writeFileAtomic(configPath, payload.text);
    return { ok: true, written: true };
  } finally {
    lock.release();
  }
}

/**
 * Write the proposed config atomically (temp file + rename, keeping the
 * file's permissions) when the file still matches `baseHash`.
 *
 * @param workspaceDir - Workspace home
 * @param payload - The stored config proposal
 */
export async function applyWorkspaceConfigProposal(
  workspaceDir: string,
  payload: WorkspaceConfigProposalPayload,
  options: ConfigApplyOptions = {},
): Promise<ApplyStepResult> {
  const configPath = workspaceConfigPath(workspaceDir);
  const step = writeIfUnchanged(workspaceDir, payload);
  if (!("written" in step)) return step;
  const { summary, hash, outcome } = await configWriteResult(
    workspaceDir,
    options,
    payload.restartRequired,
  );
  return { ok: true, result: { summary, detail: { configPath, hash, ...outcome } } };
}
