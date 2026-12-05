/**
 * Process-local state for the onboarding funnel: one random `setup_id` per
 * `devintern init` / `devintern worker init` run, and the last funnel step it
 * reached. The id is random (never derived from a path, repo, or account), so
 * PostHog funnels can group one run's events without joining on anything
 * personal. Pure state: the events themselves are sent by `analytics.ts`.
 *
 * Step names are a stable contract with the dashboards built on them; see
 * "Onboarding funnel events" in packages/code/AGENTS.md before changing one.
 */

import { randomUUID } from "node:crypto";

/**
 * Funnel step names, in funnel order. Progress steps move the "last reached"
 * marker; the closing ones (`completed`, `failed`, `declined`, `abandoned`)
 * do not, so an abandonment still reports where the person stopped.
 */
export const FUNNEL_PROGRESS_STEPS = [
  "init_started",
  "host_checked",
  "tracker_chosen",
  "credentials_checked",
  "query_checked",
  "sign_in",
  "service_install",
  "first_task_started",
  "first_pr_opened",
  "second_task_run",
] as const;

export type FunnelProgressStep = (typeof FUNNEL_PROGRESS_STEPS)[number];
export type FunnelStep = FunnelProgressStep | "completed" | "failed" | "declined" | "abandoned";

/** What a step found: `started` marks a step that has a separate result event. */
export type FunnelResult = "passed" | "failed" | "skipped" | "started";

/** Which kind of first task a setup started. */
export type FirstTaskKind = "try" | "sample" | "worker";

interface SetupFunnelState {
  id: string;
  startedAt: number;
  lastStep: FunnelProgressStep;
  reached: Set<FunnelProgressStep>;
}

let state: SetupFunnelState | null = null;
let pullRequestOpened = false;

/**
 * Open the funnel for this process.
 *
 * @param options.fresh - Start a new setup even when one is open (`init`);
 *   otherwise an open one is kept so `init` → `worker init` share one id.
 * @returns True when this call opened the funnel, so the caller closes it.
 */
export function beginSetupFunnel(options: { fresh?: boolean } = {}): boolean {
  if (state && !options.fresh) return false;
  state = {
    id: randomUUID(),
    startedAt: Date.now(),
    lastStep: "init_started",
    reached: new Set(["init_started"]),
  };
  return true;
}

export function endSetupFunnel(): void {
  state = null;
}

/** Note that the setup reached `step`; no-op when no setup is open. */
export function noteFunnelStep(step: FunnelProgressStep): void {
  if (!state) return;
  state.lastStep = step;
  state.reached.add(step);
}

/** Whether the open setup has already reached `step`. */
export function hasReachedFunnelStep(step: FunnelProgressStep): boolean {
  return state?.reached.has(step) ?? false;
}

/** The last progress step reached, or undefined with no setup open. */
export function lastFunnelStep(): FunnelProgressStep | undefined {
  return state?.lastStep;
}

/** Milliseconds since the open setup began. */
export function funnelElapsedMs(): number | undefined {
  return state ? Date.now() - state.startedAt : undefined;
}

/** `setup_id` and `funnel_step` for an event marking `step`; empty with no setup open. */
export function funnelProps(step: FunnelStep): { setup_id?: string; funnel_step?: FunnelStep } {
  return state ? { setup_id: state.id, funnel_step: step } : {};
}

/**
 * Record that this process opened a pull request. Read by the task outcome
 * events so the funnel can see "first PR opened" without any PR identity.
 */
export function markPullRequestOpened(): void {
  pullRequestOpened = true;
}

export function wasPullRequestOpened(): boolean {
  return pullRequestOpened;
}

/** Reset every piece of funnel state (tests). */
export function resetSetupFunnelForTests(): void {
  state = null;
  pullRequestOpened = false;
}
