import type { AgentRunResult } from "@devintern/agent-harness";

/** How many trailing non-empty stdout lines to surface when stderr is empty. */
const STDOUT_TAIL_LINES = 5;
/** Upper bound on the stdout tail so a chatty agent cannot flood the error. */
const STDOUT_TAIL_MAX_CHARS = 400;
/** How many distinct trailing stderr lines to surface for unrecognised failures. */
const STDERR_TAIL_LINES = 5;
/** Upper bound on the stderr tail. */
const STDERR_TAIL_MAX_CHARS = 800;

type FailureOutput = Pick<AgentRunResult, "stdout" | "stderr"> & {
  exitCode?: number;
  maxTurnsReached?: boolean;
};

/** A recognised "the harness is not signed in" failure. */
export interface AuthFailure {
  /** Short cause, e.g. `its token could not be refreshed`. */
  reason: string;
}

/** Harness-specific sign-in commands, keyed by harness name. */
const LOGIN_COMMANDS: Record<string, string> = {
  codex: "codex login",
  "claude-code": "claude /login",
  gemini: "gemini (then choose a sign-in method)",
  cursor: "cursor-agent login",
};

interface AuthPattern {
  pattern: RegExp;
  reason: string;
  /** Narrow, distinctive CLI strings that some agents print to stdout. */
  stdout: boolean;
}

/**
 * Stdout carries model output, which may legitimately mention "401" or
 * "unauthorized", so only the narrow patterns flagged `stdout` are matched
 * against it; the rest (including the generic 401 fallback) need stderr.
 */
const AUTH_PATTERNS: AuthPattern[] = [
  {
    pattern: /refresh token|sign in again|log out and sign in/i,
    reason: "its token could not be refreshed",
    stdout: false,
  },
  {
    pattern: /could not parse your authentication token/i,
    reason: "its token is invalid",
    stdout: false,
  },
  { pattern: /not logged in|please run \/login/i, reason: "no login was found", stdout: true },
  {
    pattern: /invalid api key|incorrect api key|invalid x-api-key/i,
    reason: "its API key is invalid",
    stdout: true,
  },
  {
    pattern: /\b401\b|unauthori[sz]ed|authentication[_ ]error/i,
    reason: "the request was unauthorized",
    stdout: false,
  },
];

/**
 * Recognise a sign-in failure in a failed run. Returns undefined for a run
 * that exited 0 (e.g. max-turns), whose output may mention "unauthorized".
 */
export function classifyAuthFailure(
  result: Pick<AgentRunResult, "stdout" | "stderr"> & { exitCode?: number },
): AuthFailure | undefined {
  if (result.exitCode === 0) return undefined;
  for (const { pattern, reason, stdout } of AUTH_PATTERNS) {
    if (pattern.test(result.stderr) || (stdout && pattern.test(result.stdout))) return { reason };
  }
  return undefined;
}

/** Context that lets the message name the harness and the fix. */
export interface FailureContext {
  harness?: { name: string; displayName?: string };
  /** Other configured harness names the user could switch to. */
  alternatives?: readonly string[];
  /** True when devpm itself runs inside an agent's command sandbox. */
  sandboxed?: boolean;
}

/** One-line "not signed in" message with the fix. */
export function describeAuthFailure(failure: AuthFailure, context: FailureContext = {}): string {
  const name = context.harness?.name;
  const label = context.harness?.displayName ?? name ?? "The agent harness";
  // Claude Code's sandbox hides its own sign-in from the commands it runs, so
  // logging in cannot help; the calling agent can write the ticket itself.
  if (context.sandboxed && name === "claude-code") {
    return (
      `${label} is not signed in (${failure.reason}): the agent sandbox hides the sign-in from commands, ` +
      'so logging in will not help. Write the ticket yourself and create it without an agent: devpm --title "<title>" --description "<markdown>".'
    );
  }
  const login = name ? LOGIN_COMMANDS[name] : undefined;
  const fix = login ? `Run \`${login}\`, or pass` : "Sign in to it, or pass";
  const others = context.alternatives?.length
    ? ` (configured: ${context.alternatives.join(", ")})`
    : "";
  return `${label} is not signed in (${failure.reason}). ${fix} --harness <other>${others}.`;
}

/**
 * Short diagnostic for a failed agent run, shown as the `agent-failed`
 * EngineError detail. A recognised sign-in failure becomes one sentence with
 * the fix. Otherwise it prefers a capped, de-duplicated stderr tail; some
 * agents (e.g. Claude Code when not logged in) write the cause to stdout with
 * empty stderr, so fall back to a capped tail of stdout before the generic
 * message. The full stream stays in the dump file.
 */
export function describeAgentFailure(result: FailureOutput, context: FailureContext = {}): string {
  const auth = classifyAuthFailure(result);
  if (auth) return describeAuthFailure(auth, context);
  const stderr = tail(result.stderr, STDERR_TAIL_LINES, STDERR_TAIL_MAX_CHARS);
  if (stderr) return stderr;
  if (result.maxTurnsReached === true) return "Agent hit max-turns limit";
  return tail(result.stdout, STDOUT_TAIL_LINES, STDOUT_TAIL_MAX_CHARS) || "Unknown agent error";
}

/** Last `count` distinct non-empty lines (later repeats win), capped at `maxChars`. */
function tail(text: string, count: number, maxChars: number): string {
  const seen = new Set<string>();
  const kept: string[] = [];
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  for (let i = lines.length - 1; i >= 0 && kept.length < count; i--) {
    const line = lines[i]!;
    if (seen.has(line)) continue;
    seen.add(line);
    kept.unshift(line);
  }
  const joined = kept.join("\n");
  return joined.length > maxChars ? `…${joined.slice(-maxChars)}` : joined;
}
