/** The result of an `address-review` agent run, and how a failed one is described. */
import { redactSecrets, stripAnsi } from "../observability/worker-logs";
import { tagOutcomeClass } from "../state/run-outcome";

/**
 * Outcome of one review/CI-fix agent run.
 *
 * `failureReason` carries the harness outcome that explains `success: false`.
 * The generic "agent failed" exception used to drop this detail, so a spawn
 * error such as `E2BIG: argument list too long` reached error tracking with no
 * actionable cause.
 */
export interface AgentRunResult {
  success: boolean;
  /** Combined stdout + stderr (stderr appended), for logs and failure reasons. */
  output: string;
  /**
   * The agent's stdout alone. Callers that parse the agent's final answer
   * must use this: stderr can carry a transcript echoing the prompt.
   */
  stdout?: string;
  maxTurnsReached?: boolean;
  /** Why the run failed; absent on success and on the max-turns path. */
  failureReason?: string;
}

/** Longest output excerpt appended to a failure message (keeps events readable). */
const AGENT_FAILURE_EXCERPT_MAX = 500;

/** Introduces the agent's last output line in a failure message. */
export const LAST_AGENT_OUTPUT_PREFIX = "Last agent output: ";

/** Return the last non-empty output line, stripped of ANSI and bounded in size. */
function lastMeaningfulOutputLine(output: string): string | undefined {
  // Split on raw line breaks first: `stripAnsi` deletes `\r`, so splitting after
  // it would merge `\r`-based progress updates (and the real error at the end)
  // into one line.
  const lines = output
    .split(/\r\n|\r|\n/)
    .map((line) => stripAnsi(line).trim())
    .filter(Boolean);
  const last = lines.at(-1);
  if (!last) return undefined;
  // Keep the tail: the actionable error is the end of a long progress line.
  return last.length > AGENT_FAILURE_EXCERPT_MAX
    ? `...${last.slice(-AGENT_FAILURE_EXCERPT_MAX)}`
    : last;
}

/**
 * Build the error message for a failed agent run.
 *
 * Always names the harness outcome (`exited with code 1`, a spawn failure, a
 * timeout) and appends the last meaningful output line, because a bare
 * "Agent failed to complete successfully" is not actionable in logs or error
 * tracking. The spawn-error output already contains the reason, so it is not
 * repeated.
 *
 * Both the reason and the excerpt are passed through `redactSecrets`, because
 * this message is thrown and reaches error tracking (see `captureError`),
 * where the generic Sentry `redactText` does not mask env-style credentials.
 *
 * @param result - A run result whose `success` is false.
 * @returns Human-readable, bounded, credential-free failure description.
 */
export function describeAgentFailure(result: AgentRunResult): string {
  const reason = redactSecrets(result.failureReason ?? "agent process did not report success");
  const message = `Agent failed to complete successfully: ${reason}`;
  const lastLine = lastMeaningfulOutputLine(redactSecrets(result.output));
  if (!lastLine || reason.toLowerCase().includes(lastLine.toLowerCase())) {
    return message;
  }
  return `${message}\n${LAST_AGENT_OUTPUT_PREFIX}${lastLine}`;
}

/** Validate the agent run outcome, throwing on max-turns or failure. */
export function assertAgentSucceeded(agentResult: AgentRunResult): void {
  if (agentResult.maxTurnsReached) {
    console.error("\n❌ Agent reached max turns limit without completing the task");
    throw tagOutcomeClass(
      new Error("Agent reached max turns limit. Increase CLAUDE_MAX_TURNS environment variable."),
      "agent",
    );
  }
  if (!agentResult.success) {
    const message = describeAgentFailure(agentResult);
    console.error(`\n❌ ${message}`);
    throw tagOutcomeClass(new Error(message), "agent");
  }
  console.log("\n✅ Agent completed successfully");
}
