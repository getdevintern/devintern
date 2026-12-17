/**
 * The run a dispatched PR feedback request started. The worker creates the
 * run when the job starts (it can wait for capacity or a usage limit), so the
 * card asks the runs API for the proposal's run until one exists and settles.
 */

import { useEffect, useState } from "react";

import type { RunRecord } from "./api";
import { parseRunsResponse } from "./parsers/runs";

const POLL_MS = 5_000;
/** Stop asking after this many tries (~10 minutes); the card keeps its message. */
const MAX_POLLS = 120;

/** `GET /api/runs` filtered to the runs started from `proposalId`. */
export function feedbackRunUrl(proposalId: string): string {
  return `/api/runs?${new URLSearchParams({ proposalId, limit: "1" })}`;
}

/** The run started from `proposalId`, or null while none exists yet (or once polling stops). */
export function useFeedbackRun(
  proposalId: string,
  enabled: boolean,
  knownRunId?: number,
): Pick<RunRecord, "id" | "status"> | null {
  const [run, setRun] = useState<Pick<RunRecord, "id" | "status"> | null>(
    knownRunId === undefined ? null : { id: knownRunId, status: "in_progress" },
  );
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let polls = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      polls += 1;
      let latest: Pick<RunRecord, "id" | "status"> | null = null;
      try {
        const response = await fetch(feedbackRunUrl(proposalId));
        const first = response.ok ? parseRunsResponse(await response.json()).runs[0] : undefined;
        if (first) latest = { id: first.id, status: first.status };
      } catch {
        // Offline or restarting: try again.
      }
      if (cancelled) return;
      if (latest) setRun(latest);
      const settled = latest !== null && latest.status !== "in_progress";
      if (!settled && polls < MAX_POLLS) timer = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [proposalId, enabled]);
  return run;
}
