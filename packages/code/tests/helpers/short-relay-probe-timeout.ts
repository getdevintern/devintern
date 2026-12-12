/**
 * Shorten the relay capability probe's abort, so a relay that never answers
 * reads as `unknown` without each test waiting out the real budget. The signal
 * still aborts the request; other `AbortSignal.timeout` callers are unaffected.
 */

import { spyOn } from "bun:test";

import { PROBE_TIMEOUT_MS } from "../../src/lib/relay/capability-probe";

/** Long enough for a loopback request to reach a mock relay first. */
const SHORT_PROBE_TIMEOUT_MS = 100;
// Captured once, so shortening twice never wraps the spy in itself.
const realTimeout = AbortSignal.timeout.bind(AbortSignal);

/** @returns The spy; restore it when the test is done. */
export function shortenRelayProbeTimeout() {
  return spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    realTimeout(ms === PROBE_TIMEOUT_MS ? SHORT_PROBE_TIMEOUT_MS : ms),
  );
}
