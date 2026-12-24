/**
 * Quota snapshots and the reserve policy that keeps new runs off a harness
 * that is close to its usage limit.
 *
 * A snapshot is the latest quota a harness CLI reported during a run
 * (`AgentQuotaSnapshot`, keyed by window name). It is persisted per harness so
 * routing and the dashboard survive restarts. A window is ignored once its
 * reset time has passed or the snapshot is older than the window itself: the
 * usage it recorded can no longer be trusted.
 */

import type { AgentQuotaSnapshot, AgentQuotaWindow } from "@devintern/agent-harness";

/** Default `[defaults].harness_quota_reserve_percent`; `0` disables the reserve. */
export const DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT = 10;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** A quota snapshot with the time it was observed, as persisted and evaluated. */
export interface PersistedQuotaSnapshot {
  observedAtMs: number;
  windows: Readonly<Record<string, AgentQuotaWindow>>;
}

/** A quota snapshot with or without its observation time. */
export type QuotaSnapshotInput =
  | AgentQuotaSnapshot
  | (AgentQuotaSnapshot & { observedAtMs?: number })
  | PersistedQuotaSnapshot;

/** One window after freshness and reserve checks. */
export interface QuotaWindowAssessment {
  /** Provider window key (`five_hour`, `seven_day`, ...). */
  window: string;
  /** Short label for display (`5h`, `7d`, ...). */
  label: string;
  utilization?: number;
  resetsAtMs?: number;
  status?: string;
  /** False when the snapshot is stale (past reset or older than the window). */
  fresh: boolean;
  /** True when this fresh window is inside the configured reserve (or rejected). */
  overReserve: boolean;
}

/** Result of evaluating a snapshot against the reserve at one instant. */
export interface QuotaAssessment {
  observedAtMs: number;
  reservePercent: number;
  windows: QuotaWindowAssessment[];
  /** Fresh windows only. */
  fresh: QuotaWindowAssessment[];
  blocked: boolean;
  blockedUntilMs?: number;
  /** The fresh over-reserve window with the most usage (for display). */
  offending?: QuotaWindowAssessment;
}

/** Quota fields shown by `get_usage_status`, `worker status`, and the dashboard. */
export interface HarnessQuotaStatus {
  observedAt: string;
  reservePercent: number;
  windows: Array<{
    window: string;
    label: string;
    utilization?: number;
    usedPercent?: number;
    resetsAt?: string;
    status?: string;
  }>;
  /** One-line summary, e.g. `92% of 5h window, resets 13:00`. */
  summary: string;
  reserveReached?: boolean;
  blockedUntil?: string;
}

const WINDOW_DURATIONS_MS: Readonly<Record<string, number>> = {
  five_hour: 5 * HOUR_MS,
  seven_day: 7 * DAY_MS,
  daily: DAY_MS,
  weekly: 7 * DAY_MS,
  monthly: 30 * DAY_MS,
  primary: 5 * HOUR_MS,
  secondary: 7 * DAY_MS,
};

const WINDOW_LABELS: Readonly<Record<string, string>> = {
  five_hour: "5h",
  seven_day: "7d",
  daily: "1d",
  weekly: "7d",
  monthly: "30d",
};

/** Length of the provider window, when its name says (or implies) one. */
export function quotaWindowDurationMs(window: string): number | undefined {
  const known = WINDOW_DURATIONS_MS[window];
  if (known !== undefined) return known;
  const hours = /^(\d+)_hour$/.exec(window)?.[1];
  if (hours !== undefined) return Number(hours) * HOUR_MS;
  const days = /^(\d+)_day$/.exec(window)?.[1];
  if (days !== undefined) return Number(days) * DAY_MS;
  return undefined;
}

/** Human label of a quota window (`five_hour` → `5h`). */
export function formatQuotaWindowLabel(window: string): string {
  const known = WINDOW_LABELS[window];
  if (known !== undefined) return known;
  const hours = /^(\d+)_hour$/.exec(window)?.[1];
  if (hours !== undefined) return `${hours}h`;
  const days = /^(\d+)_day$/.exec(window)?.[1];
  if (days !== undefined) return `${days}d`;
  return window.replace(/_/g, "-");
}

/** Clamp a configured reserve to 0–100; missing or invalid uses the default. */
export function normalizeQuotaReservePercent(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT;
  }
  return Math.min(100, Math.max(0, value));
}

function normalizeWindow(window: unknown): AgentQuotaWindow | undefined {
  if (typeof window !== "object" || window === null) return undefined;
  const { utilization, resetsAtMs, status } = window as Record<string, unknown>;
  const result: AgentQuotaWindow = {};
  if (typeof utilization === "number" && Number.isFinite(utilization) && utilization >= 0) {
    result.utilization = utilization;
  }
  if (typeof resetsAtMs === "number" && Number.isFinite(resetsAtMs) && resetsAtMs > 0) {
    result.resetsAtMs = resetsAtMs;
  }
  if (typeof status === "string" && status) result.status = status;
  return Object.keys(result).length > 0 ? result : undefined;
}

/** Sanitize a quota snapshot from a CLI or persistence boundary. */
export function parsePersistedQuotaSnapshot(value: unknown): PersistedQuotaSnapshot | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const observedAtMs = record.observedAtMs;
  if (typeof observedAtMs !== "number" || !Number.isFinite(observedAtMs) || observedAtMs < 0) {
    return undefined;
  }
  if (typeof record.windows !== "object" || record.windows === null) return undefined;
  const windows: Record<string, AgentQuotaWindow> = {};
  for (const [name, raw] of Object.entries(record.windows as Record<string, unknown>)) {
    const window = normalizeWindow(raw);
    if (window) windows[name] = window;
  }
  return { observedAtMs, windows };
}

/** Add an observation time to a snapshot and sanitize its windows. */
export function toPersistedQuotaSnapshot(
  input: QuotaSnapshotInput,
  observedAtMs: number,
): PersistedQuotaSnapshot {
  const inputRecord = input as { observedAtMs?: unknown; windows?: unknown };
  const observed =
    typeof inputRecord.observedAtMs === "number" && Number.isFinite(inputRecord.observedAtMs)
      ? inputRecord.observedAtMs
      : observedAtMs;
  const rawWindows =
    typeof inputRecord.windows === "object" && inputRecord.windows !== null
      ? (inputRecord.windows as Record<string, unknown>)
      : {};
  const windows: Record<string, AgentQuotaWindow> = {};
  for (const [name, raw] of Object.entries(rawWindows)) {
    const window = normalizeWindow(raw);
    if (window) windows[name] = window;
  }
  return { observedAtMs: observed, windows };
}

function isFreshWindow(
  record: PersistedQuotaSnapshot,
  name: string,
  window: AgentQuotaWindow,
  nowMs: number,
): boolean {
  const duration = quotaWindowDurationMs(name);
  if (duration === undefined && window.resetsAtMs === undefined) return false;
  if (window.resetsAtMs !== undefined && window.resetsAtMs <= nowMs) return false;
  if (duration !== undefined && nowMs - record.observedAtMs > duration) return false;
  return true;
}

function isOverReserve(window: AgentQuotaWindow, reservePercent: number): boolean {
  if (reservePercent <= 0) return false;
  // A rejected window means the provider refuses requests regardless of the
  // reported utilization.
  if (window.status === "rejected") return true;
  if (window.utilization !== undefined) {
    return window.utilization >= 1 - reservePercent / 100 - 1e-9;
  }
  // Older/simpler event shapes report only a status; a warning is the best
  // signal available in that case.
  return window.status === "allowed_warning";
}

function windowBlockedUntil(
  record: PersistedQuotaSnapshot,
  name: string,
  window: AgentQuotaWindow,
): number | undefined {
  if (window.resetsAtMs !== undefined) return window.resetsAtMs;
  const duration = quotaWindowDurationMs(name);
  return duration === undefined ? undefined : record.observedAtMs + duration;
}

/**
 * Evaluate one persisted snapshot against a reserve percentage.
 *
 * @param record - Latest reported quota for a harness
 * @param reservePercent - Stop starting runs within this percentage of a limit (`0` disables)
 * @param nowMs - Current epoch ms, for freshness and reset checks
 */
export function evaluateQuota(
  record: PersistedQuotaSnapshot | undefined,
  reservePercent: number,
  nowMs: number,
): QuotaAssessment | undefined {
  if (!record) return undefined;
  const reserve = normalizeQuotaReservePercent(reservePercent);
  const windows: QuotaWindowAssessment[] = [];
  let blockedUntilMs: number | undefined;
  let offending: QuotaWindowAssessment | undefined;
  for (const [name, window] of Object.entries(record.windows)) {
    const fresh = isFreshWindow(record, name, window, nowMs);
    const overReserve = fresh && isOverReserve(window, reserve);
    const assessment: QuotaWindowAssessment = {
      window: name,
      label: formatQuotaWindowLabel(name),
      ...(window.utilization === undefined ? {} : { utilization: window.utilization }),
      ...(window.resetsAtMs === undefined ? {} : { resetsAtMs: window.resetsAtMs }),
      ...(window.status === undefined ? {} : { status: window.status }),
      fresh,
      overReserve,
    };
    windows.push(assessment);
    if (!overReserve) continue;
    const until = windowBlockedUntil(record, name, window);
    if (until !== undefined && until > nowMs) {
      blockedUntilMs = blockedUntilMs === undefined ? until : Math.max(blockedUntilMs, until);
      if (offending === undefined || (assessment.utilization ?? 0) > (offending.utilization ?? 0)) {
        offending = assessment;
      }
    }
  }
  const blocked = offending !== undefined && blockedUntilMs !== undefined;
  return {
    observedAtMs: record.observedAtMs,
    reservePercent: reserve,
    windows,
    fresh: windows.filter((window) => window.fresh),
    blocked,
    ...(blocked && blockedUntilMs !== undefined ? { blockedUntilMs } : {}),
    ...(offending ? { offending } : {}),
  };
}

/** Epoch ms until which the snapshot holds a harness back, or null when usable/unknown. */
export function quotaBlockedUntilMs(
  record: PersistedQuotaSnapshot | undefined,
  reservePercent: number,
  nowMs: number,
): number | null {
  const assessment = evaluateQuota(record, reservePercent, nowMs);
  if (!assessment?.blocked || assessment.blockedUntilMs === undefined) return null;
  return assessment.blockedUntilMs > nowMs ? assessment.blockedUntilMs : null;
}

function formatClockTime(epochMs: number): string {
  const date = new Date(epochMs);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

/** `92% of 5h window, resets 13:00` for one assessed window. */
export function formatQuotaWindowSummary(window: QuotaWindowAssessment): string {
  const used =
    window.utilization === undefined
      ? `${window.status ?? "reported"} on ${window.label} window`
      : `${Math.round(window.utilization * 100)}% of ${window.label} window`;
  const resets =
    window.resetsAtMs === undefined ? "" : `, resets ${formatClockTime(window.resetsAtMs)}`;
  return `${used}${resets}`;
}

/** Highest-usage summary among fresh windows, or empty when none are known. */
export function formatQuotaAssessmentSummary(assessment: QuotaAssessment): string {
  const pick =
    assessment.offending ??
    [...assessment.fresh].sort((a, b) => (b.utilization ?? 0) - (a.utilization ?? 0))[0];
  return pick ? formatQuotaWindowSummary(pick) : "";
}

/** API shape of a fresh quota assessment, or undefined when no window is known. */
export function toHarnessQuotaStatus(assessment: QuotaAssessment): HarnessQuotaStatus | undefined {
  if (assessment.fresh.length === 0) return undefined;
  const summary = formatQuotaAssessmentSummary(assessment);
  if (!summary) return undefined;
  return {
    observedAt: new Date(assessment.observedAtMs).toISOString(),
    reservePercent: assessment.reservePercent,
    windows: assessment.fresh.map((window) => ({
      window: window.window,
      label: window.label,
      ...(window.utilization === undefined
        ? {}
        : {
            utilization: window.utilization,
            usedPercent: Math.round(window.utilization * 100),
          }),
      ...(window.resetsAtMs === undefined
        ? {}
        : { resetsAt: new Date(window.resetsAtMs).toISOString() }),
      ...(window.status === undefined ? {} : { status: window.status }),
    })),
    summary,
    ...(assessment.blocked && assessment.blockedUntilMs !== undefined
      ? {
          reserveReached: true,
          blockedUntil: new Date(assessment.blockedUntilMs).toISOString(),
        }
      : {}),
  };
}

/** Format the primary fresh window of a raw snapshot (log messages). */
export function describeQuotaSnapshot(
  record: PersistedQuotaSnapshot,
  reservePercent: number,
  nowMs: number,
): string {
  const assessment = evaluateQuota(record, reservePercent, nowMs);
  return assessment ? formatQuotaAssessmentSummary(assessment) : "";
}
