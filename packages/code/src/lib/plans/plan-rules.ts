/**
 * The plan supervisor's deterministic rules layer: what to do about one task
 * event without asking an agent. Pure: facts in, a decision out. The
 * supervisor applies the decision (see `plan-supervisor.ts`).
 *
 * | Event                         | Decision                                              |
 * | ----------------------------- | ----------------------------------------------------- |
 * | temporary failure             | retry after a backoff, up to `max_auto_retries` times |
 * | usage limit                   | retry once the limit window ends (no retry budget)    |
 * | real failure, blocked, partial| hand the task to a supervisor turn                    |
 * | failed or cancelled task      | block its dependents and raise a question             |
 * | partial with a pull request   | the same, only if the dependency check blocks them    |
 */

import { isBlockedOutcomeReason } from "../agent/implementation-outcome";
import type { OrchestratorSettings } from "../workspace/config-types";

/** First backoff after a temporary failure; each further retry doubles it. */
export const RETRY_BACKOFF_BASE_MS = 60_000;
/** Longest backoff between automatic retries. */
export const RETRY_BACKOFF_MAX_MS = 15 * 60_000;

/** Why a task needs a judgment call instead of a rule. */
export type JudgmentKind = "failure" | "blocked" | "partial" | "verify_rejected" | "escalated";

/** How a failure message reads. */
export type FailureClass = "temporary" | "usage_limit" | "real";

const USAGE_LIMIT = /usage limit|rate limit|quota|limit (?:will )?resets?/i;
const TEMPORARY = [
  /worker restarted while this task was running/i,
  /deferred \d+ times in a row/i,
  /failed to (?:start|spawn)|could not (?:start|spawn)|harness (?:could not|failed to) start/i,
  /ECONN(?:RESET|REFUSED|ABORTED)|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up/i,
  /fetch failed|network (?:error|is unreachable|timeout)|temporary failure|timed out/i,
  /\b5\d\d (?:internal server error|bad gateway|service unavailable|gateway timeout)/i,
  /\b(?:http|status|code|error)\s*:?\s*5\d\d\b/i,
  /bad gateway|service unavailable|gateway timeout|overloaded/i,
];

/** The recorded facts of a task's latest run that the rules read. */
export interface RunFacts {
  status?: string;
  outcomeClass?: string;
  outcomeReason?: string;
  failureStage?: string;
  failureCause?: string;
}

/** Classify a failed task by its message and run. */
export function classifyFailure(message: string | undefined, run?: RunFacts): FailureClass {
  const text = [message, run?.failureCause, run?.outcomeReason].filter(Boolean).join("\n");
  if (!text) return "real";
  // A blocked or partial report is the agent's own judgment, never a glitch.
  if (isBlockedOutcomeReason(run?.outcomeReason) || /^partial\b/i.test(run?.outcomeReason ?? "")) {
    return "real";
  }
  if (USAGE_LIMIT.test(text)) return "usage_limit";
  return TEMPORARY.some((pattern) => pattern.test(text)) ? "temporary" : "real";
}

/** Which kind of judgment a settled task's run calls for, or null when none. */
export function judgmentKind(run: RunFacts | undefined, failed: boolean): JudgmentKind | null {
  const reason = run?.outcomeReason ?? "";
  if (isBlockedOutcomeReason(reason)) return "blocked";
  if (/^partial\b/i.test(reason)) return "partial";
  if (run?.failureStage === "verify") return "verify_rejected";
  if (run?.outcomeClass === "review_hold" || run?.status === "escalated") return "escalated";
  return failed ? "failure" : null;
}

/** Backoff before automatic retry number `attempt` (0-based). */
export function retryBackoffMs(attempt: number): number {
  return Math.min(RETRY_BACKOFF_BASE_MS * 2 ** attempt, RETRY_BACKOFF_MAX_MS);
}

/** One task event as the rules see it. */
export interface TaskEventFacts {
  kind: string;
  /** Failure message, limit reset, … as recorded with the event. */
  message?: string;
  /** Epoch ms a deferral or usage-limit wait ends. */
  until?: number;
}

/** The rules' view of a recorded task event. */
export function taskEventFacts(event: {
  kind: string;
  detail: Record<string, unknown>;
}): TaskEventFacts {
  const { message, until } = event.detail;
  return {
    kind: event.kind,
    ...(typeof message === "string" ? { message } : {}),
    ...(typeof until === "number" ? { until } : {}),
  };
}

/** What the rules know about the task the event is about. */
export interface TaskFacts {
  localId: string;
  title: string;
  /** Localids of the plan tasks that still wait (directly or not) on this one. */
  openDependents: string[];
  /** Harness the task is pinned to, when it is. */
  harness?: string;
  /** Automatic retries already scheduled for it (usage-limit waits excluded). */
  autoRetries: number;
  run?: RunFacts;
  /**
   * Set when a `partial` task opened a pull request: what the worker's dependency
   * check says about its dependents. `blocked` is why it can never start them.
   */
  delivered?: { blocked?: string };
}

/** Environment of a decision. */
export interface RuleEnv {
  settings: Pick<OrchestratorSettings, "maxAutoRetries">;
  now: number;
  /** Epoch ms until which `harness` (or the whole chain) is usage-limited. */
  limitedUntil: (harness?: string) => number | null;
}

/** Why a task's dependents cannot start. */
export type BlockCause =
  | { cause: "failed" | "cancelled" }
  /** The task delivered a pull request its dependents cannot build on. */
  | { cause: "unusable"; reason: string };

/** What the supervisor should do about one event. */
export interface RuleDecision {
  /** Retry the task no earlier than `notBefore`. */
  retry?: { notBefore: number; reason: string; usageLimit: boolean };
  /** Ask for a supervisor turn. */
  trigger?: { kind: JudgmentKind; detail: string };
  /** Block the task's dependents in the plan and ask what to do. */
  blockDependents?: BlockCause;
  /** A line for the plan's timeline, when the event is worth one. */
  note?: { kind: string; reason: string; detail?: Record<string, unknown> };
}

const NO_DECISION: RuleDecision = {};

function describeFailure(message: string | undefined, run: RunFacts | undefined): string {
  return [message, run?.outcomeReason].filter(Boolean).join(" — ") || "no failure message recorded";
}

function decideFailure(event: TaskEventFacts, task: TaskFacts, env: RuleEnv): RuleDecision {
  const failure = classifyFailure(event.message, task.run);
  const described = describeFailure(event.message, task.run);
  if (failure === "usage_limit" || failure === "temporary") {
    const limit = failure === "usage_limit" ? env.limitedUntil(task.harness) : null;
    const waitingOnLimit = limit !== null && limit > env.now;
    // A limit is waited out, not counted: retrying into it only fails again.
    // Only a limit the harness actually reports counts; a message that merely
    // mentions a rate limit or quota is retried as a temporary failure, so
    // `max_auto_retries` still caps it.
    if (waitingOnLimit) {
      const notBefore = Math.max(limit, env.now + RETRY_BACKOFF_BASE_MS);
      return {
        retry: {
          notBefore,
          usageLimit: true,
          reason: `usage limit: waiting for the limit window to end (${new Date(notBefore).toISOString()})`,
        },
      };
    }
    if (task.autoRetries < env.settings.maxAutoRetries) {
      const delay = retryBackoffMs(task.autoRetries);
      return {
        retry: {
          notBefore: env.now + delay,
          usageLimit: false,
          reason:
            `temporary failure (${described}); retry ${task.autoRetries + 1} of ` +
            `${env.settings.maxAutoRetries} in ${Math.round(delay / 1000)}s`,
        },
      };
    }
    return {
      trigger: {
        kind: "failure",
        detail: `Temporary failure that kept happening after ${env.settings.maxAutoRetries} automatic retries: ${described}`,
      },
      blockDependents: { cause: "failed" },
    };
  }
  const kind = judgmentKind(task.run, true) ?? "failure";
  return {
    trigger: { kind, detail: described },
    blockDependents: { cause: "failed" },
  };
}

/**
 * Whether a finished task that needs a judgment call leaves its dependents
 * stuck. A partial result with a pull request does so only when the dependency
 * check says so: otherwise the worker starts them, or waits for the merge.
 */
function blockAfterSuccess(kind: JudgmentKind, task: TaskFacts): BlockCause | undefined {
  if (kind === "partial" && task.delivered) {
    const { blocked } = task.delivered;
    return blocked === undefined ? undefined : { cause: "unusable", reason: blocked };
  }
  return kind === "blocked" || kind === "partial" ? { cause: "failed" } : undefined;
}

/**
 * Decide what to do about one task event.
 *
 * @param event - The event (`task_started`, `task_failed`, …)
 * @param task - Facts about the event's task
 * @param env - Settings, clock and usage-limit state
 */
export function decideForEvent(event: TaskEventFacts, task: TaskFacts, env: RuleEnv): RuleDecision {
  switch (event.kind) {
    case "task_failed":
      return decideFailure(event, task, env);
    case "task_succeeded": {
      const kind = judgmentKind(task.run, false);
      if (!kind) return NO_DECISION;
      const blockDependents = blockAfterSuccess(kind, task);
      return {
        trigger: { kind, detail: describeFailure(event.message, task.run) },
        ...(blockDependents ? { blockDependents } : {}),
      };
    }
    case "task_cancelled":
      return task.openDependents.length > 0
        ? { blockDependents: { cause: "cancelled" } }
        : NO_DECISION;
    case "task_deferred":
    case "task_usage_limited": {
      const until = event.until ?? env.limitedUntil(task.harness) ?? undefined;
      return {
        note: {
          kind: "waiting",
          reason:
            until !== undefined && until > env.now
              ? `waiting for the harness until ${new Date(until).toISOString()}`
              : "deferred by the worker; it will be tried again",
          ...(until !== undefined ? { detail: { until } } : {}),
        },
      };
    }
    case "task_blocked":
      return {
        note: { kind: "dependency_blocked", reason: event.message ?? "blocked by a dependency" },
      };
    case "task_interrupted":
      return { note: { kind: "interrupted", reason: "interrupted by a worker restart; resumed" } };
    default:
      return NO_DECISION;
  }
}
