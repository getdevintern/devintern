/**
 * What the plan's reviews share (conformance and paired interface reviews):
 * what a batch is given, the files a reviewer reads, and the one read-only turn
 * each review runs.
 */

import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

import type { AgentHarness, UsageLimitError } from "@devintern/agent-harness";

import type { AssistantWorkspaceView } from "../assistant/selection";
import type { InjectedTaskStore } from "../state/injected-tasks";
import type { PlanTrigger } from "../state/plan-supervision";
import type { Plan, PlanStore } from "../state/plans";
import type { DiffFetcher, HeadFetcher } from "./conformance";
import { SupervisorToolbox } from "./supervisor-toolbox";
import { inheritedAssistantFields, runSupervisorTurn } from "./supervisor-turn";
import type { SupervisorBridgeStarter, SupervisorTurnLauncher } from "./supervisor-turn";

/** Actor recorded on review events. */
export const CONFORMANCE_ACTOR = "conformance";

/** Everything a batch of reviews needs. */
export interface ReviewRun {
  workspaceDir: string;
  plan: Plan;
  triggers: readonly PlanTrigger[];
  harness: AgentHarness;
  /** The review follows the supervisor's own harness setting (not the assistant's model/effort). */
  ownHarness: boolean;
  assistant: AssistantWorkspaceView;
  fetchDiff: DiffFetcher;
  /** Reads a pull request's head commit, which paired reviews are deduplicated by. */
  fetchHead: HeadFetcher;
  launcher?: SupervisorTurnLauncher;
  startBridge?: SupervisorBridgeStarter;
  signal: AbortSignal;
  now: () => number;
  /** The harness hit its usage limit: record it; the unfinished reviews stay pending. */
  onUsageLimit: (error: UsageLimitError) => void;
  log: (message: string) => void;
}

/** The stores the reviews of a batch share. */
export interface ReviewStores {
  plans: PlanStore;
  queue: InjectedTaskStore;
  dbPath: string;
}

/** One finished review, as far as the batch is concerned. */
export type ReviewEnd = "done" | "stop";

/**
 * Put a file (a diff, a long report) in the turn's directory. An earlier turn could write there, so
 * whatever sits at the path (a symlink, say) is removed, never written through.
 */
export function writeTurnFile(turnDir: string, name: string, content: string): string {
  mkdirSync(turnDir, { recursive: true, mode: 0o700 });
  const path = join(turnDir, name);
  rmSync(path, { recursive: true, force: true });
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  return path;
}

/** How a review's turn ended. `stop`: usage limit or shutdown, so the review did not happen. */
export type ReviewTurnEnd =
  | { kind: "stop" }
  | { kind: "failed"; error: string }
  | { kind: "answered"; text: string };

/**
 * Run one reviewer turn with tools that change nothing, then remove the files
 * the prompt pointed to.
 */
export async function runReviewTurn(
  run: ReviewRun,
  prompt: string,
  files: readonly string[],
): Promise<ReviewTurnEnd> {
  const planId = run.plan.id;
  const result = await runSupervisorTurn({
    workspaceDir: run.workspaceDir,
    planId,
    harness: run.harness,
    prompt,
    toolbox: new SupervisorToolbox({ workspaceDir: run.workspaceDir, planId, readOnly: true }),
    checkoutPaths: run.assistant.checkoutPaths,
    ...inheritedAssistantFields(run.assistant.settings, run.ownHarness),
    ...(run.launcher ? { launcher: run.launcher } : {}),
    ...(run.startBridge ? { startBridge: run.startBridge } : {}),
    signal: run.signal,
  });
  for (const file of files) rmSync(file, { force: true });
  if (!result.ok && "usageLimit" in result) {
    run.onUsageLimit(result.usageLimit);
    return { kind: "stop" };
  }
  // The worker is stopping: the review did not finish and stays pending.
  if (run.signal.aborted) return { kind: "stop" };
  return result.ok
    ? { kind: "answered", text: result.text }
    : { kind: "failed", error: result.error };
}
