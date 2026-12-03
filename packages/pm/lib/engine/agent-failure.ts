import type { AgentRunResult } from "@devintern/agent-harness";

/** How many trailing non-empty stdout lines to surface when stderr is empty. */
const STDOUT_TAIL_LINES = 5;
/** Upper bound on the stdout tail so a chatty agent cannot flood the error. */
const STDOUT_TAIL_MAX_CHARS = 400;

/**
 * Short diagnostic for a failed agent run, shown as the `agent-failed`
 * EngineError detail. Prefers stderr; some agents (e.g. Claude Code when not
 * logged in: `Not logged in · Please run /login`) write the cause to stdout
 * with empty stderr, so fall back to a capped tail of stdout before the
 * generic message.
 */
export function describeAgentFailure(
  result: Pick<AgentRunResult, "stdout" | "stderr" | "maxTurnsReached">,
): string {
  const stderr = result.stderr.trim();
  if (stderr) return stderr;
  if (result.maxTurnsReached === true) return "Agent hit max-turns limit";
  return stdoutTail(result.stdout) || "Unknown agent error";
}

function stdoutTail(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const tail = lines.slice(-STDOUT_TAIL_LINES).join("\n");
  return tail.length > STDOUT_TAIL_MAX_CHARS ? `…${tail.slice(-STDOUT_TAIL_MAX_CHARS)}` : tail;
}
