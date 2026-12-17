/**
 * Terminal run status handed from a CLI child to the worker that spawned it.
 *
 * The child records its run in the queue database, but the parent only sees
 * the exit code, and a clean exit (0) covers both a successful run and one the
 * agent reported as blocked (recorded `escalated`). Changing the exit code
 * would feed failover and retry logic meant for transient failures, so the
 * child instead writes its recorded status to a file named by
 * {@link RUN_OUTCOME_FILE_ENV}, and the parent reads it after a clean exit
 * purely to report the run accurately.
 */
import { readFileSync, writeFileSync } from "fs";

import type { PrFailureCode } from "../code-host/shared";
import type { RunStatus } from "../state/run-recorder";

/** Absolute path the child writes its terminal run status into. */
export const RUN_OUTCOME_FILE_ENV = "DEVINTERN_RUN_OUTCOME_FILE";

/** Bound on the reason read back from the hint file. */
const MAX_REASON_LENGTH = 500;
/** Bound on the PR URL read back from the hint file. */
const MAX_PR_URL_LENGTH = 2_000;

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "deferred",
  "escalated",
  "abandoned",
]);

/** Terminal status the child recorded for its run. */
export interface RunOutcomeHint {
  status: Exclude<RunStatus, "in_progress">;
  reason?: string;
  /** Web URL of the pull/merge request the run opened or updated. */
  prUrl?: string;
  /** Structured cause when a requested PR could not be created. */
  prFailureCode?: PrFailureCode;
}

const PR_FAILURE_CODES: ReadonlySet<string> = new Set(["github_not_configured"]);

/** A single http(s) URL of sane length, else undefined. */
function parsePrUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_PR_URL_LENGTH || /\s/.test(value)) {
    return undefined;
  }
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Best-effort: write the recorded status when the parent asked for it. */
export function writeRunOutcomeHint(
  hint: RunOutcomeHint,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const path = env[RUN_OUTCOME_FILE_ENV];
  if (!path) return;
  try {
    writeFileSync(path, JSON.stringify(hint), "utf8");
  } catch {
    /* best-effort: reporting must never fail a run */
  }
}

/** Read and validate a hint file; undefined when absent or malformed. */
export function readRunOutcomeHint(path: string | undefined): RunOutcomeHint | undefined {
  if (!path) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const {
    status,
    reason,
    prUrl: rawPrUrl,
    prFailureCode: rawPrFailureCode,
  } = parsed as {
    status?: unknown;
    reason?: unknown;
    prUrl?: unknown;
    prFailureCode?: unknown;
  };
  const prUrl = parsePrUrl(rawPrUrl);
  if (typeof status !== "string" || !TERMINAL_STATUSES.has(status)) return undefined;
  const prFailureCode =
    typeof rawPrFailureCode === "string" && PR_FAILURE_CODES.has(rawPrFailureCode)
      ? (rawPrFailureCode as PrFailureCode)
      : undefined;
  return {
    status: status as RunOutcomeHint["status"],
    ...(typeof reason === "string" && reason.trim()
      ? { reason: reason.trim().slice(0, MAX_REASON_LENGTH) }
      : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(prFailureCode ? { prFailureCode } : {}),
  };
}

/**
 * Worker log line for a settled automation or tracker task run. A clean exit whose recorded
 * run escalated uses the worker's escalation wording (🛑, as auto-merge
 * rejections do), and one recorded as failed (for example, pushed but the PR
 * could not be created) says so, instead of claiming completion.
 *
 * @param label - Log prefix such as `automation:release`
 * @param ok - Whether the child exited cleanly
 * @param outcome - Terminal status the child recorded, when known
 * @param subject - Noun for the run (`""`, `"manual run "`, or `"ENG-1 "`)
 */
export function runCompletionMessage(
  label: string,
  ok: boolean,
  outcome: RunOutcomeHint | undefined,
  subject = "",
): string {
  if (!ok) return `⚠️  [${label}] ${subject}did not complete cleanly`;
  if (outcome?.status === "escalated") {
    return `🛑 [${label}] ${subject}escalated: ${outcome.reason ?? "handed back to a human"}`;
  }
  if (outcome?.status === "failed") {
    return `❌ [${label}] ${subject}failed: ${outcome.reason ?? "run did not deliver"}`;
  }
  return `✅ [${label}] ${subject}completed`;
}
