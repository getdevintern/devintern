/**
 * Decide how much of a deferred run a retry can take over: skip the
 * implementation session and resume delivery (commit, verify, auto-review,
 * publish) at the step a usage limit or provider network block interrupted, or,
 * when it interrupted the implementation session itself, continue that agent session.
 */

import { readFileSync, statSync } from "fs";
import { join } from "path";
import type { AgentHarness } from "@devintern/agent-harness";
import type { SessionResumeRequest } from "../agent/session-resume";
import { untrustedContentBlock } from "../prompts/untrusted-content";
import { sessionDirectory } from "../state/agent-session-record";
import { runContext } from "../cli/context";
import { getActiveRunContext, RunStore } from "../state/run-recorder";
import type { DeferredProgress, SessionPickupDecision } from "../state/session-pickup";
import { Utils } from "../utils";
import { hasUncommittedWork } from "../utils/git-stage";
import type { Comment } from "../../types/task-tracker";
import { WORKSPACE_REPO_ENV } from "../workspace/env";
import { readDeliveryCheckpoint } from "./delivery-checkpoint";
import type { DeliveryCheckpoint } from "./delivery-checkpoint";

/** Whether any comment was posted or edited after `since` (epoch ms). */
function hasCommentsSince(comments: readonly Comment[], since: number): boolean {
  return comments.some((comment) => {
    const created = Date.parse(comment.created);
    // Unparseable timestamps count as new, as in the retry gate.
    if (Number.isNaN(created)) return true;
    const updated = Date.parse(comment.updated);
    return Math.max(created, Number.isNaN(updated) ? created : updated) > since;
  });
}

/**
 * The deferred run's implementation summary: its summary file while it is
 * still the one that run (or a later one) wrote, else the report recorded on
 * its implementation stage.
 */
function priorSummary(
  taskDir: string,
  implementation: NonNullable<DeferredProgress["implementation"]>,
): string | undefined {
  const path = join(taskDir, "implementation-summary.md");
  try {
    if (statSync(path).mtimeMs >= implementation.runStartedAt) {
      const content = readFileSync(path, "utf8");
      if (content.trim()) return content;
    }
  } catch {
    // Missing (cleaned output directory): use the recorded report.
  }
  return implementation.briefing ?? implementation.report;
}

/** Ticket snapshot of the run now in progress. */
function currentTaskDescription(): string | undefined {
  const id = getActiveRunContext()?.id;
  if (id === undefined) return undefined;
  const store = new RunStore();
  try {
    return store.getRun(id)?.taskDescription;
  } catch {
    return undefined;
  } finally {
    store.close();
  }
}

/**
 * @param input.pickup - Session pickup decision, after branch preparation
 * @param input.taskDir - Per-task output directory holding the summary files
 * @param input.targetBranch - PR target the task branch is compared against
 * @param input.comments - Human ticket comments as fetched for this run
 * @param input.repliedAt - When the operator last replied to the task, if ever
 * @returns The step and report to resume delivery with, or undefined when the
 *   implementation session must run
 */
export async function resolveDeliveryResume(input: {
  pickup: SessionPickupDecision | undefined;
  taskDir: string;
  targetBranch: string;
  comments: readonly Comment[];
  repliedAt?: number;
}): Promise<{ step: string; summary: string; checkpoint?: DeliveryCheckpoint } | undefined> {
  const { pickup } = input;
  if (pickup?.kind !== "resume") return undefined;
  const implementation = pickup.session.deferred?.implementation;
  const options = runContext.options;
  if (!implementation || !options?.git || !options.autoCommit) return undefined;
  // The branch could not be checked out (another worktree holds it) and the
  // run cut a fresh one: the earlier implementation is not on it.
  if ((await Utils.getCurrentBranch(process.cwd())) !== pickup.session.branch) return undefined;

  if (
    implementation.taskDescription &&
    implementation.taskDescription !== currentTaskDescription()
  ) {
    console.log("\nℹ️  The task changed since the run was deferred; running implementation again");
    return undefined;
  }
  // Delivery alone, or skipped steps, would never show the reply to an agent.
  if (input.repliedAt !== undefined && input.repliedAt >= implementation.runStartedAt) {
    console.log("\nℹ️  You replied since the run was deferred; running implementation again");
    return undefined;
  }
  if (hasCommentsSince(input.comments, implementation.runStartedAt)) {
    console.log("\nℹ️  New comments since the run was deferred; running implementation again");
    return undefined;
  }
  const summary = priorSummary(input.taskDir, implementation);
  if (!summary) return undefined;
  const hasWork =
    hasUncommittedWork(process.cwd()).dirty ||
    (await Utils.hasCommitsAhead(pickup.session.branch, input.targetBranch, {
      cwd: process.cwd(),
      basePreference: process.env[WORKSPACE_REPO_ENV] ? "remote-first" : "local-first",
    }));
  if (!hasWork) return undefined;
  const checkpoint = readDeliveryCheckpoint(input.taskDir, implementation.runStartedAt);
  return { step: implementation.step, summary, ...(checkpoint ? { checkpoint } : {}) };
}

/** Branch, recent commits, and uncommitted paths, for a continuation prompt. */
async function describeGitState(branch: string): Promise<string> {
  const cwd = process.cwd();
  const [log, status] = await Promise.all([
    Utils.executeGitCommand(["log", "--oneline", "-n", "10"], { cwd }),
    Utils.executeGitCommand(["status", "--short"], { cwd }),
  ]);
  const changes = status.output.trimEnd().split("\n").filter(Boolean);
  const shown = changes.slice(0, 50);
  if (changes.length > shown.length) shown.push(`(+${changes.length - shown.length} more)`);
  return [
    `Branch: ${branch}`,
    "Latest commits:",
    log.output.trim() || "(none)",
    "Uncommitted changes:",
    shown.join("\n") || "(none)",
  ].join("\n");
}

/**
 * @param input.pickup - Session pickup decision, after branch preparation
 * @param input.harness - The harness this retry runs on
 * @param input.comments - Human ticket comments as fetched for this run
 * @param input.operatorReply - The operator's replies as a prompt section, or `""`
 * @returns The agent session to continue and its continuation prompt, or
 *   undefined when the retry must start a fresh session
 */
export async function resolveSessionResume(input: {
  pickup: SessionPickupDecision | undefined;
  harness: Pick<AgentHarness, "name" | "sessionResume">;
  comments: readonly Comment[];
  operatorReply?: string;
}): Promise<SessionResumeRequest | undefined> {
  const { pickup, harness } = input;
  if (pickup?.kind !== "resume" || !runContext.options?.git) return undefined;
  const sessions = pickup.session.deferred?.interruptedSessions ?? [];
  const index = sessions.findIndex((candidate) => candidate.harness === harness.name);
  const session = sessions[index];
  if (!session || !harness.sessionResume) return undefined;
  // Newest first: the ones before it ran on this branch after it was interrupted.
  const laterHarnesses = sessions.slice(0, index).map((later) => later.harness);
  if (session.cwd !== sessionDirectory(process.cwd())) return undefined;
  const branch = pickup.session.branch;
  if ((await Utils.getCurrentBranch(process.cwd())) !== branch) return undefined;
  // The session holds the task as it was; a changed one needs the full prompt.
  if (session.taskDescription && session.taskDescription !== currentTaskDescription()) {
    return undefined;
  }
  if (hasCommentsSince(input.comments, session.runStartedAt)) return undefined;

  const prompt = [
    "You were interrupted while working on this task because the AI provider became unavailable (a usage limit or a network block). Continue where you left off and finish it.",
    "Changes that were uncommitted when you were interrupted may since have been committed on this branch as a `wip(...)` commit; they are your work. Check the files before repeating a step.",
    ...(laterHarnesses.length > 0
      ? [
          `After you were interrupted, another agent (${laterHarnesses.join(", ")}) worked on this task and was interrupted too. It may have changed or committed files on this branch; review the current state before relying on what you remember.`,
        ]
      : []),
    "Current git state:",
    untrustedContentBlock(await describeGitState(branch), "git state"),
    ...(input.operatorReply ? [input.operatorReply] : []),
  ].join("\n\n");
  return { id: session.id, prompt };
}
