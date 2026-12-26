/** Trying an automation: one run that publishes nothing (`dashboard-automation-trial.ts` in `packages/code`). */

import { useEffect, useState } from "react";

import { automationRunsUrl } from "./api";
import type { RunsResponse } from "./api";
import { ADVISOR_CHANGED_EVENT } from "./api-advisor";
import { apiRequest } from "./api-automation-packs";

export interface TrialRequest {
  /** Configured automation id, or bundled pack id. */
  id: string;
  repo?: string;
  /** Schedule chosen for a pack: kept with the run, for adding the pack from it. */
  schedule?: string;
}

export type TrialState =
  | { step: "idle" }
  /** Sent; the worker answers once the run has a free slot. */
  | { step: "starting" }
  /** `runId` follows as soon as the run is recorded. */
  | { step: "started"; runId?: number }
  | { step: "failed"; error: string };

const FIND_RUN_MS = 2_000;
const RUNS_READ = 20;

const announce = () => window.dispatchEvent(new CustomEvent(ADVISOR_CHANGED_EVENT));

async function recentTrials({ id, repo }: TrialRequest): Promise<number[] | null> {
  const result = await apiRequest<RunsResponse>(automationRunsUrl(id, RUNS_READ));
  if (!result.ok) return null;
  return result.body.runs
    .filter((run) => run.trial && (repo === undefined || run.repo === repo))
    .map((run) => run.id);
}

/** Start one trial and find the run it became. */
export function useTrial(): { trial: TrialState; start: (request: TrialRequest) => Promise<void> } {
  const [trial, setTrial] = useState<TrialState>({ step: "idle" });
  const [search, setSearch] = useState<{ request: TrialRequest; after: number } | null>(null);

  const start = async (request: TrialRequest) => {
    setTrial({ step: "starting" });
    // The answer names no run: it is the first trial newer than the ones there now.
    const before = await recentTrials(request);
    const { id, ...body } = request;
    const result = await apiRequest<unknown>(`/api/automations/${encodeURIComponent(id)}/trial`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!result.ok) {
      const error = result.unanswered
        ? `The worker did not answer (${result.error}). The trial may still start: look for it under Runs.`
        : result.error;
      setTrial({ step: "failed", error });
      return;
    }
    setTrial({ step: "started" });
    announce();
    if (before) setSearch({ request, after: Math.max(0, ...before) });
  };

  useEffect(() => {
    if (!search) return;
    let stopped = false;
    const look = async () => {
      const runId = (await recentTrials(search.request))?.find((id) => id > search.after);
      if (stopped || runId === undefined) return;
      setTrial({ step: "started", runId });
      setSearch(null);
      announce();
    };
    void look();
    const timer = window.setInterval(() => void look(), FIND_RUN_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [search]);

  return { trial, start };
}
