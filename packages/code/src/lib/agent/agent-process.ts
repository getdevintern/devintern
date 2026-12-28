import {
  classifyHarnessLimit,
  createUsageLimitIdleWatch,
  finalLines,
  spawnAgent,
  stopTree,
  withoutSandboxReport,
} from "@devintern/agent-harness";
import { shouldEchoAgentOutput } from "../observability/child-output";
import type {
  AgentHarness,
  AgentQuotaSnapshot,
  AgentTaskEvents,
  SpawnAgentOptions,
  UsageLimitResult,
  UsageLimitTimers,
} from "@devintern/agent-harness";
import { withAgentGitHubToken } from "../code-host/github/auth";
import { trackAgentUsage } from "./agent-usage";
import type { AgentCall } from "./agent-usage";
import type { StderrAfter } from "./completed-before-limit";
import { heldUsageLimit, holdLimitedHarness } from "./harness-limit-hold";
import { trackHarnessQuota } from "../worker/quota-report";

type UsageLimit = UsageLimitResult;

/**
 * How an agent process ended, before any caller-specific classification
 * (max turns, startup failure, incomplete work) is applied.
 *
 * Checks run in a fixed order: a timeout wins over a usage limit, and a usage
 * limit wins over the exit code. Whether there is a limit is decided once the
 * process has exited (`classifyUsageLimitAtExit`), and output the caller
 * recognizes as complete before the limit is returned as a clean exit
 * ({@link RunAgentProcessOptions.completedOutput}).
 *
 * `quota` is the account quota the CLI reported during the run, for harnesses
 * whose event output carries it.
 */
export type AgentProcessExit =
  | { kind: "spawn_error"; error: NodeJS.ErrnoException }
  | { kind: "timed_out"; timeoutMinutes: number; stdout: string; stderr: string }
  | {
      kind: "usage_limited";
      usage: UsageLimit;
      stdout: string;
      stderr: string;
      quota?: AgentQuotaSnapshot;
    }
  | {
      kind: "exited";
      code: number | null;
      stdout: string;
      stderr: string;
      quota?: AgentQuotaSnapshot;
      /** Typed events, when the run produced any. */
      events?: AgentTaskEvents;
    };

interface RunAgentProcessOptions {
  harness: Pick<
    AgentHarness,
    "name" | "displayName" | "hangsAfterUsageLimit" | "classifyLimit" | "taskEvents"
  >;
  /** What the process is for, recorded with its token usage. */
  call: AgentCall;
  /** Kill the process tree after this many minutes. */
  timeoutMinutes: number;
  /** What the timeout message says timed out. Default `process`. */
  activity?: string;
  /**
   * Mirror the agent's stdout/stderr to this process's streams as it arrives.
   * Skipped in worker-forwarded children when the transcript goes to a harness log.
   */
  echo?: boolean;
  /**
   * Asked when the output shows a usage limit: the stage's finished output, or
   * undefined when it is not complete. Finished output is returned as a clean
   * exit, and the harness is held as limited. `stderrAfter` tells the stage
   * what the agent printed on stderr after a point in its stdout.
   */
  completedOutput?: (
    stdout: string,
    stderr: string,
    stderrAfter: StderrAfter,
  ) => string | undefined;
  /**
   * Whether stdout is the stage's complete result. A zero exit with a complete
   * result is not a usage limit, whatever the output quotes. Default: a closed
   * summary block or a closing JSON answer.
   */
  completeResult?: (stdout: string) => boolean;
  /** Timers of the watch for harnesses that hang after a limit (tests). */
  idleTimers?: UsageLimitTimers;
}

/** `AGENT_HARNESS_TIMEOUT_MINUTES`, default 60. */
export function agentTimeoutMinutes(): number {
  return parseInt(process.env.AGENT_HARNESS_TIMEOUT_MINUTES || "60", 10);
}

/**
 * Spawn an agent and watch it until it exits.
 *
 * Owns the lifecycle every agent run shares: capture stdout/stderr, classify an
 * account usage limit once the process has exited (a harness that hangs after
 * one is stopped when it goes silent), kill it on the timeout, and release the
 * sandbox when it closes. A stopped run (timeout or silent limit) settles once
 * its process group is empty: SIGTERM, then SIGKILL after 10 s for what is left
 * ({@link stopTree}). Never rejects for a process outcome; callers map the returned
 * {@link AgentProcessExit} to their own errors or results.
 *
 * @param spawnOptions - Passed to `spawnAgent`, with a stored GitHub
 *   connection's token added to the env (see {@link withAgentGitHubToken})
 * @param options - Timeout, echo, and the harness name used in messages
 */
export async function runAgentProcess(
  spawnOptions: SpawnAgentOptions,
  options: RunAgentProcessOptions,
): Promise<AgentProcessExit> {
  const { harness, timeoutMinutes, activity = "process" } = options;
  const echo = (options.echo ?? false) && shouldEchoAgentOutput(spawnOptions.sink !== undefined);
  // A session that finished on this harness's last quota left it limited.
  const held = heldUsageLimit(harness);
  if (held) return { kind: "usage_limited", usage: held, stdout: "", stderr: "" };
  const {
    child,
    cleanup: sandboxCleanup,
    run,
  } = await spawnAgent(await withAgentGitHubToken({ ...spawnOptions, taskEvents: harness }));

  trackAgentUsage(harness, { child, run }, options.call);

  return new Promise<AgentProcessExit>((resolve) => {
    let settled = false;
    const settle = (exit: AgentProcessExit): void => {
      if (settled) return;
      settled = true;
      resolve(exit);
    };
    const stopQuotaWatch = trackHarnessQuota(harness, run);

    let stdout = "";
    let stderr = "";
    // How much stderr had arrived by each stdout chunk, to order the two streams.
    const arrivals: Array<{ stdoutLength: number; stderrLength: number }> = [];
    const stderrAfter: StderrAfter = (offset) =>
      withoutSandboxReport(stderr).slice(
        arrivals.find((at) => at.stdoutLength >= offset)?.stderrLength ?? stderr.length,
      );
    let timedOut = false;
    let stopping: Promise<void> | undefined;
    const stop = (): Promise<void> => (stopping = stopTree(child));
    const idleWatch = createUsageLimitIdleWatch(harness, () => void stop(), options.idleTimers);

    const timeout = setTimeout(
      () => {
        timedOut = true;
        console.error(
          `\n⏰ ${harness.displayName} ${activity} timed out after ${timeoutMinutes} minutes, killing...`,
        );
        // Cleanup also covers a run whose output streams never close.
        void stop().then(() => sandboxCleanup().catch(() => {}));
      },
      timeoutMinutes * 60 * 1000,
    );

    child.stdout?.on("data", (data: Buffer) => {
      const text = data.toString();
      stdout += text;
      arrivals.push({ stdoutLength: stdout.length, stderrLength: stderr.length });
      idleWatch.onOutput("stdout", stdout);
      if (echo) process.stdout.write(text);
    });

    child.stderr?.on("data", (data: Buffer) => {
      const text = data.toString();
      stderr += text;
      idleWatch.onOutput("stderr", stderr);
      if (echo) process.stderr.write(text);
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout);
      idleWatch.dispose();
      stopQuotaWatch();
      // A spawn failure may never emit `close`.
      sandboxCleanup().catch(() => {});
      settle({ kind: "spawn_error", error });
    });

    const onClosed = (code: number | null): void => {
      sandboxCleanup().catch(() => {});
      stopQuotaWatch();
      const snapshot = run?.quota();
      if (timedOut) {
        settle({ kind: "timed_out", timeoutMinutes, stdout, stderr });
        return;
      }
      const events = run?.events();
      const quota = snapshot ? { quota: snapshot } : {};
      const output = { stdout, stderr, ...(events ? { events } : {}) };
      // Typed events say how the run ended. Text can show a limit whatever the
      // exit code, so a finished result is looked for before the exit decides.
      const final = classifyHarnessLimit(harness, {
        ...output,
        exitCode: events ? code : null,
      });
      // A result finished before the message is kept, whatever the exit code.
      // Only the end of stderr is offered: a message further up is a quote.
      const completed = final.limited
        ? options.completedOutput?.(stdout, finalLines(stderr), stderrAfter)
        : undefined;
      if (completed === undefined) {
        const usage = classifyHarnessLimit(harness, {
          ...output,
          exitCode: code,
          isComplete: options.completeResult,
        });
        if (usage.limited) {
          settle({ kind: "usage_limited", usage, stdout, stderr, ...quota });
          return;
        }
      } else {
        holdLimitedHarness(harness, final);
        console.log(
          `\n⏳ ${harness.displayName} hit a usage limit after finishing its output; ` +
            "keeping the output and starting no more agent work on it",
        );
        settle({ kind: "exited", code: 0, stdout: completed, stderr: "", ...quota });
        return;
      }
      settle({ kind: "exited", code, stdout, stderr, ...quota, ...(events ? { events } : {}) });
    };

    child.on("close", (code: number | null) => {
      clearTimeout(timeout);
      idleWatch.dispose();
      // A stopped run can close while a child of the agent is still running.
      if (stopping) void stopping.then(() => onClosed(code));
      else onClosed(code);
    });
  });
}
