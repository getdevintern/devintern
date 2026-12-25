/**
 * Protocol between a long-running worker and the CLI subprocesses it spawns.
 *
 * Fleet/polling/review/automation runs execute `devintern` as a child. When
 * that child hits a usage limit it must not look like a generic failure
 * (exit 1 + failure comment) — the parent owns failover and needs a distinct
 * signal plus the parsed reset window.
 *
 * Exit 75 is EX_TEMPFAIL (sysexits): "temporary failure, try again later".
 * Exit 77 is EX_NOPERM and tells the parent to defer a task until the worker's
 * automation access is restored.
 */

import { readFileSync, writeFileSync } from "fs";

import { ProviderBlockedError, resetHintToMs, UsageLimitError } from "@devintern/agent-harness";
import type { UsageLimitPeriod, UsageLimitSource } from "@devintern/agent-harness";

/** sysexits EX_TEMPFAIL — the worker retries on the next harness. */
export const USAGE_LIMIT_EXIT_CODE = 75;

/** sysexits EX_NOPERM — parent workers defer the task until access is restored. */
export const AUTOMATION_ACCESS_EXIT_CODE = 77;

/**
 * sysexits EX_CONFIG — the selected harness could not start (sandbox denial,
 * mise shim install failure, missing binary). The parent marks that entry
 * unavailable for the process and tries the next one; when none remain the
 * task is deferred instead of consuming an attempt.
 *
 * Distinct from 0 (success), 1 (task failure), 75 (usage limit), and 77
 * (automation access denied).
 */
export const HARNESS_UNAVAILABLE_EXIT_CODE = 78;

/**
 * App-specific exit code: the AI provider refused the network the agent's
 * request came from. The parent skips that harness for a few minutes, tries
 * the next one, and defers the job when none remain. No attempt is used.
 */
export const PROVIDER_BLOCKED_EXIT_CODE = 79;

/**
 * App-specific exit code (not sysexits) emitted only by worker children when
 * the retry gate skipped the task because a previous attempt was reported
 * incomplete and the ticket has not changed since.
 *
 * Distinct from 0 (success), 1 (failure), 75 (usage limit), and 77 (automation
 * access denied): a skip is neither a completed run nor a failed one, so the
 * parent must log it as skipped instead of completed.
 */
export const TASK_SKIP_EXIT_CODE = 3;

/**
 * App-specific exit code (not sysexits): the PR job never started because
 * another live job holds its review worktree (two open PRs from one head
 * branch in one repository run in parallel). Parents map it to `"deferred"`
 * so the job retries on a later pass without consuming a failure attempt.
 */
export const WORKTREE_BUSY_EXIT_CODE = 4;

/**
 * Raised by a PR job when its review worktree is leased by another live job.
 * The CLI entrypoint exits with {@link WORKTREE_BUSY_EXIT_CODE} instead of
 * recording a failed run or reporting the error.
 */
export class WorktreeBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorktreeBusyError";
  }
}

/**
 * App-specific exit code (not sysexits): `address-review --expected-head`
 * refused because the PR/MR head moved (or the change is no longer open)
 * since the caller saw it. No agent ran and nothing was pushed. The CI-failure
 * watcher maps it to `"superseded"`, so the stale repair does not use up the
 * PR's retry budget; the next poll evaluates the new head.
 *
 * Distinct from 0 (success), 1 (failure), 2 (deferred), 3 (task skip),
 * 4 (worktree busy), 75 (usage limit), 77 (automation access), 78
 * (harness unavailable), and 79 (provider refused the network).
 */
export const PR_HEAD_MOVED_EXIT_CODE = 5;

/** Exit code of a PR command that reported its result as `deferred` (retry on a later pass). */
const DEFERRED_RESULT_EXIT_CODE = 2;

const PROTOCOL_EXIT_CODES: ReadonlySet<number> = new Set([
  DEFERRED_RESULT_EXIT_CODE,
  TASK_SKIP_EXIT_CODE,
  WORKTREE_BUSY_EXIT_CODE,
  PR_HEAD_MOVED_EXIT_CODE,
  USAGE_LIMIT_EXIT_CODE,
  AUTOMATION_ACCESS_EXIT_CODE,
  HARNESS_UNAVAILABLE_EXIT_CODE,
  PROVIDER_BLOCKED_EXIT_CODE,
]);

/**
 * Whether a child exited on purpose with a code that tells its parent what to
 * do next (defer, skip, try another harness). Such a child did not die, and
 * its job may still go on in another child.
 */
export function isProtocolExitCode(code: number | null | undefined): boolean {
  return code !== null && code !== undefined && PROTOCOL_EXIT_CODES.has(code);
}

/**
 * Raised when a PR job's `--expected-head` no longer matches the PR head.
 * The CLI entrypoint exits with {@link PR_HEAD_MOVED_EXIT_CODE}.
 */
export class PrHeadMovedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrHeadMovedError";
  }
}

/** Set to `"1"` on CLI subprocesses the worker will fail over for. */
export const WORKER_CHILD_ENV = "DEVINTERN_WORKER_CHILD";

/** Absolute path the child writes a JSON usage-limit hint into. */
export const USAGE_LIMIT_FILE_ENV = "DEVINTERN_USAGE_LIMIT_FILE";

/**
 * First fallback cooldown when the reset hint cannot be parsed. The worker
 * doubles it for each further limit on the same harness without a reset time
 * (see `WorkerFailover`), up to {@link RATE_LIMIT_FALLBACK_MAX_MS}.
 */
export const RATE_LIMIT_FALLBACK_MS = 60 * 60 * 1000;

/** Ceiling for the escalating no-reset-time fallback. */
export const RATE_LIMIT_FALLBACK_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * Minimum cooldown for a limit that names its quota period but no reset time.
 * A monthly or weekly quota will not come back within the hour, so probing it
 * hourly only launches tasks that fail.
 */
export const RATE_LIMIT_PERIOD_FLOOR_MS: Record<UsageLimitPeriod, number> = {
  daily: 4 * 60 * 60 * 1000,
  weekly: 24 * 60 * 60 * 1000,
  monthly: 24 * 60 * 60 * 1000,
};

export interface UsageLimitHint {
  /**
   * Epoch ms when the limited harness's window ends, when the agent output
   * said so. Absent means the reset time is unknown and the parent worker
   * picks the fallback cooldown.
   */
  untilMs?: number;
  /** Human-readable reset hint from the agent output, when present. */
  resetsAt?: string;
  /** Quota period the limit message named, if any. */
  period?: UsageLimitPeriod;
  /** How the limit was detected. Absent is treated as `text`. */
  source?: UsageLimitSource;
}

const USAGE_LIMIT_PERIODS: readonly string[] = ["daily", "weekly", "monthly"];

function parseSource(value: unknown): UsageLimitSource | undefined {
  return value === "text" || value === "event" ? value : undefined;
}

function parsePeriod(value: unknown): UsageLimitPeriod | undefined {
  return typeof value === "string" && USAGE_LIMIT_PERIODS.includes(value)
    ? (value as UsageLimitPeriod)
    : undefined;
}

/** True when this process was spawned by the worker for failover. */
export function isWorkerChild(): boolean {
  return process.env[WORKER_CHILD_ENV] === "1";
}

/**
 * Persist the parsed reset window so the parent can fail over without
 * re-scanning the child's inherited stdio.
 *
 * @param error - Usage-limit error raised by the agent spawn
 * @param stepHarness - Harness a pipeline step chose for itself, when that one
 *   is limited. Kept apart from the limit of the harness the child is pinned
 *   to, which the parent would otherwise charge ({@link readStepUsageLimits}).
 */
export function writeUsageLimitHint(error: UsageLimitError, stepHarness?: string): void {
  const path = process.env[USAGE_LIMIT_FILE_ENV];
  if (!path) {
    return;
  }
  // Leave `untilMs` null when the output had no parsable reset time: the
  // parent owns the fallback so it can escalate across repeated limits.
  const untilMs = resetHintToMs(error.resetHint, Date.now());
  const hint = {
    resetsAt: error.resetHint ?? null,
    untilMs,
    period: error.period ?? null,
    source: error.source,
  };
  const written = readHintFile(path);
  const steps = asRecord(written?.steps);
  const stepsOk = written?.stepsOk;
  writeFileSync(
    path,
    JSON.stringify(
      stepHarness
        ? { ...written, steps: { ...steps, [stepHarness]: hint } }
        : { ...hint, ...(steps ? { steps } : {}), ...(stepsOk ? { stepsOk } : {}) },
    ),
  );
}

/**
 * Tell the parent that a pipeline step completed on `stepHarness`, a harness
 * other than the one the child is pinned to. A limit the step reported earlier
 * is dropped: the harness works again.
 */
export function writeStepHarnessSuccess(stepHarness: string): void {
  const path = process.env[USAGE_LIMIT_FILE_ENV];
  if (!path) return;
  const written = readHintFile(path);
  const { [stepHarness]: _recovered, ...steps } = asRecord(written?.steps) ?? {};
  const stepsOk = [...new Set([...parseNames(written?.stepsOk), stepHarness])];
  writeFileSync(path, JSON.stringify({ ...written, steps, stepsOk }));
}

function parseNames(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((name) => typeof name === "string") : [];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The hint file's JSON object, or undefined when it is missing or malformed. */
function readHintFile(path: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

function parseHint(record: Record<string, unknown>): UsageLimitHint {
  const source = parseSource(record.source);
  const resetsAt = typeof record.resetsAt === "string" ? record.resetsAt : undefined;
  const period = parsePeriod(record.period);
  const parsedUntil = typeof record.untilMs === "number" ? record.untilMs : NaN;
  const untilMs =
    Number.isFinite(parsedUntil) && parsedUntil > Date.now()
      ? parsedUntil
      : (resetHintToMs(resetsAt, Date.now()) ?? undefined);
  return {
    ...(untilMs !== undefined ? { untilMs } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(period ? { period } : {}),
    ...(source ? { source } : {}),
  };
}

/**
 * Limits of harnesses that only a pipeline step of the child ran on, by
 * harness name. The run itself went on without them.
 *
 * @param path - Hint file path (from {@link USAGE_LIMIT_FILE_ENV})
 */
export function readStepUsageLimits(path: string | undefined): Record<string, UsageLimitHint> {
  const steps = path ? asRecord(readHintFile(path)?.steps) : undefined;
  return Object.fromEntries(
    Object.entries(steps ?? {}).map(([harness, hint]) => [
      harness,
      parseHint(asRecord(hint) ?? {}),
    ]),
  );
}

/**
 * Harnesses other than the child's own that completed a pipeline step. One that
 * is also in {@link readStepUsageLimits} hit its limit after that.
 *
 * @param path - Hint file path (from {@link USAGE_LIMIT_FILE_ENV})
 */
export function readStepHarnessSuccesses(path: string | undefined): string[] {
  return path ? parseNames(readHintFile(path)?.stepsOk) : [];
}

/**
 * Read a hint file written by {@link writeUsageLimitHint}.
 *
 * Missing, empty, or malformed files yield a hint with no `untilMs`, so the
 * parent applies its fallback cooldown and a crashed child still trips
 * failover instead of spinning.
 *
 * @param path - Hint file path (from {@link USAGE_LIMIT_FILE_ENV})
 */
export function readUsageLimitHint(path: string | undefined): UsageLimitHint {
  const record = path ? readHintFile(path) : undefined;
  return record ? parseHint(record) : {};
}

/**
 * The hint a child left behind without exiting {@link USAGE_LIMIT_EXIT_CODE}:
 * its agent hit the limit after finishing its output, so the run went on.
 *
 * @param path - Hint file path (from {@link USAGE_LIMIT_FILE_ENV})
 * @returns The hint, or undefined when the child reported no limit
 */
export function readReportedUsageLimit(path: string | undefined): UsageLimitHint | undefined {
  if (!path) return undefined;
  try {
    if (!readFileSync(path, "utf8").trim()) return undefined;
  } catch {
    return undefined;
  }
  // Only about step harnesses, not the one the child ran on. Every write that
  // leaves a step entry behind also writes `steps`.
  const record = readHintFile(path);
  if (record?.steps !== undefined && record.untilMs === undefined) return undefined;
  return readUsageLimitHint(path);
}

/**
 * When a limited harness's quota returns, from a child's hint file.
 *
 * Used by callers that run a harness outside the failover chain (a pinned
 * job): they still need the child's real reset time so a retry is not
 * relaunched into the same limit.
 *
 * @param hint - Hint read from the child's usage-limit file
 * @param now - Current epoch ms
 */
export function usageLimitRetryAt(hint: UsageLimitHint, now: number): number {
  if (hint.untilMs && hint.untilMs > now) return hint.untilMs;
  const parsed = resetHintToMs(hint.resetsAt, now);
  if (parsed !== null && parsed > now) return parsed;
  return now + (hint.period ? RATE_LIMIT_PERIOD_FLOOR_MS[hint.period] : RATE_LIMIT_FALLBACK_MS);
}

/**
 * If this is a worker child and `error` is a usage limit, write the hint
 * and exit 75. Returns false so callers can continue with one-shot handling.
 *
 * @param error - Caught error from an agent run
 * @returns Always false when it does not exit
 */
export function exitIfWorkerUsageLimit(error: unknown): boolean {
  if (!(error instanceof UsageLimitError)) {
    return false;
  }
  if (!isWorkerChild()) {
    return false;
  }
  console.warn(`\n⏳ ${error.message}. Signaling worker to fail over.`);
  writeUsageLimitHint(error);
  process.exit(USAGE_LIMIT_EXIT_CODE);
}

/**
 * If this is a worker child and `error` is a provider network block, exit 79.
 * Returns false so callers can continue with one-shot handling.
 *
 * @param error - Caught error from an agent run
 * @returns Always false when it does not exit
 */
export function exitIfWorkerProviderBlocked(error: unknown): boolean {
  if (!(error instanceof ProviderBlockedError) || !isWorkerChild()) return false;
  console.warn(`\n🚧 ${error.message}. Signaling worker to fail over or retry later.`);
  process.exit(PROVIDER_BLOCKED_EXIT_CODE);
}
