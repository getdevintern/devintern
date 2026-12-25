/**
 * Evidence that an agent's `git push` ran the pre-push hook and the hook
 * passed, taken from git's own trace of the commands the agent ran. What the
 * agent prints is no evidence: most harnesses report only a final message, so
 * a `git push --no-verify` it leaves out would go unnoticed.
 */

import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { z } from "zod";

/** Variables that make a hook manager's hook succeed without running its checks. */
const HOOK_SKIP_VARIABLES = ["HUSKY", "LEFTHOOK", "LEFTHOOK_EXCLUDE", "SKIP"];

/** The fields read from git's trace2 events (`Documentation/technical/api-trace2`). */
const traceEventSchema = z.object({
  event: z.string(),
  /** Identifies one git process. */
  sid: z.string(),
  argv: z.array(z.string()).optional(),
  worktree: z.string().optional(),
  name: z.string().optional(),
  param: z.string().optional(),
  child_id: z.number().optional(),
  hook_name: z.string().optional(),
  code: z.number().optional(),
});
type TraceEvent = z.infer<typeof traceEventSchema>;

/** Skips the bulk of the trace (regions, data, timers) before parsing it. */
const RELEVANT_EVENT = /"event":"(?:start|def_repo|cmd_name|def_param|child_start|child_exit)"/;

/** What the trace says about one git process. */
interface GitProcess {
  isPush: boolean;
  dryRun: boolean;
  worktree?: string;
  skipsChecks: boolean;
  /** Exit code of each pre-push hook by child id; `undefined` until it exits. */
  hooks: Map<number, number | undefined>;
}

function applyEvent(process: GitProcess, event: TraceEvent): void {
  switch (event.event) {
    case "start":
      process.dryRun = event.argv?.some((arg) => arg === "-n" || arg.startsWith("--dry")) ?? false;
      break;
    case "def_repo":
      process.worktree ??= event.worktree;
      break;
    case "cmd_name":
      process.isPush = event.name === "push";
      break;
    case "def_param":
      if (event.param && HOOK_SKIP_VARIABLES.includes(event.param)) process.skipsChecks = true;
      break;
    case "child_start":
      if (event.hook_name === "pre-push" && event.child_id !== undefined) {
        process.hooks.set(event.child_id, undefined);
      }
      break;
    case "child_exit":
      if (event.child_id !== undefined && process.hooks.has(event.child_id)) {
        process.hooks.set(event.child_id, event.code);
      }
      break;
  }
}

function readGitProcesses(trace: string): GitProcess[] {
  const processes = new Map<string, GitProcess>();
  for (const line of trace.split("\n")) {
    if (!RELEVANT_EVENT.test(line)) continue;
    const event = traceEventSchema.parse(JSON.parse(line));
    let process = processes.get(event.sid);
    if (!process) {
      process = { isPush: false, dryRun: false, skipsChecks: false, hooks: new Map() };
      processes.set(event.sid, process);
    }
    applyEvent(process, event);
  }
  return [...processes.values()];
}

/**
 * Whether every push from `worktree` went through the pre-push hook and at
 * least one real push passed it. The trace does not name the pushed commit, so
 * a single push without the hook spoils the evidence: it may be the one that
 * published HEAD. A push whose hook failed is harmless, since git aborts it.
 * Pushes from other repositories (a hook's own test fixtures) do not count.
 *
 * @param trace - Contents of a `GIT_TRACE2_EVENT` file
 * @param worktree - Top level of the worktree, as git reports it
 */
export function tracedPushPassedHook(trace: string, worktree: string): boolean {
  const pushes = readGitProcesses(trace).filter(
    (process) => process.isPush && process.worktree === worktree,
  );
  if (pushes.some((push) => push.hooks.size === 0 || push.skipsChecks)) return false;
  return pushes.some(
    (push) => !push.dryRun && [...push.hooks.values()].every((code) => code === 0),
  );
}

/** A trace of the git commands one agent runs. */
export interface PushHookTrace {
  /** Environment that makes the agent's git commands write the trace. */
  env: Record<string, string>;
  /** {@link tracedPushPassedHook} for this trace; `false` when it is missing or unreadable. */
  passed(worktree: string): boolean;
  dispose(): void;
}

/**
 * Start a trace in a private temp directory, which every sandbox but docker
 * lets the agent write. Without a usable trace nothing counts as proven.
 */
export function startPushHookTrace(): PushHookTrace | undefined {
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), "devintern-push-trace-"));
  } catch {
    return undefined;
  }
  const file = join(dir, "events.jsonl");
  return {
    env: {
      GIT_TRACE2_EVENT: file,
      GIT_TRACE2_EVENT_BRIEF: "1",
      GIT_TRACE2_ENV_VARS: HOOK_SKIP_VARIABLES.join(","),
    },
    passed(worktree) {
      try {
        return tracedPushPassedHook(readFileSync(file, "utf8"), worktree);
      } catch {
        return false;
      }
    },
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}
