/**
 * How much a reported usage limit is trusted.
 *
 * A limit detected from agent output (`text`) can be a quote, so the first one
 * on a harness only sidelines it briefly. The next run on that harness is the
 * check: if it hits a limit too, the stated reset time is used; if it
 * succeeds, the suspicion is dropped. A limit from a structured signal
 * (`event`) is trusted at once.
 */

import type { UsageLimitSource } from "@devintern/agent-harness";

/** How long a first, unconfirmed text limit sidelines a harness. */
export const UNCONFIRMED_LIMIT_MS = 10 * 60 * 1000;

/** What is remembered about a harness's last usage limit, until a run succeeds on it. */
export type UsageLimitState =
  | { source: "event" }
  | {
      source: "text";
      /** False after one text limit; true once a later run hit a limit too. */
      confirmed: boolean;
      /** End of the short window the first text limit opened (epoch ms). */
      unconfirmedUntilMs: number;
    };

/** A reported limit, resolved as far as its hint allows. */
interface ReportedLimit {
  /** Absent in hints from older children, which only ever matched text. */
  source: UsageLimitSource | undefined;
  now: number;
  /** When the limit message says the window ends, or null when it does not say. */
  statedUntilMs: number | null;
  /** Cooldown for a trusted limit without a stated reset time. Called only when used. */
  fallbackMs: () => number;
}

/** The window a reported limit opens, and the state to remember for the next one. */
export function decideLimitWindow(
  state: UsageLimitState | undefined,
  report: ReportedLimit,
): { untilMs: number; state: UsageLimitState } {
  const trustedUntil = (): number => report.statedUntilMs ?? report.now + report.fallbackMs();
  if (report.source === "event") return { untilMs: trustedUntil(), state: { source: "event" } };
  if (state?.source !== "text") {
    const untilMs = Math.min(report.statedUntilMs ?? Infinity, report.now + UNCONFIRMED_LIMIT_MS);
    return { untilMs, state: { source: "text", confirmed: false, unconfirmedUntilMs: untilMs } };
  }
  // A run that started before the short window opened, or the same limit
  // reported twice, is not the recheck.
  if (!state.confirmed && report.now < state.unconfirmedUntilMs) {
    return { untilMs: state.unconfirmedUntilMs, state };
  }
  return { untilMs: trustedUntil(), state: { ...state, confirmed: true } };
}

/** Whether an open window ending at `untilMs` is the short one of an unconfirmed limit. */
export function isUnconfirmedWindow(state: UsageLimitState | undefined, untilMs: number): boolean {
  return state?.source === "text" && !state.confirmed && untilMs <= state.unconfirmedUntilMs;
}

/** Parse a persisted state; undefined for anything unrecognized. */
export function parseUsageLimitState(raw: string): UsageLimitState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || !("source" in value)) return undefined;
  if (value.source === "event") return { source: "event" };
  if (
    value.source === "text" &&
    "confirmed" in value &&
    typeof value.confirmed === "boolean" &&
    "unconfirmedUntilMs" in value &&
    typeof value.unconfirmedUntilMs === "number"
  ) {
    return {
      source: "text",
      confirmed: value.confirmed,
      unconfirmedUntilMs: value.unconfirmedUntilMs,
    };
  }
  return undefined;
}
