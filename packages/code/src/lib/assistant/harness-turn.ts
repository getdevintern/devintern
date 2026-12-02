/**
 * Runs one assistant turn as a harness CLI process with streamed events.
 *
 * Like worker runs, the process is spawned through `spawnAgent` with the
 * agent sandbox `getSandbox` selects (`AGENT_SANDBOX` / per-harness auto
 * selection), so the sandbox is the boundary: the turn runs in the harness's
 * default mode. The process handle is kept so a stop or a dashboard shutdown
 * can kill it, which the shared runners (`runAgentNode`) do not allow.
 */

import {
  createAgentEventStream,
  detectUsageLimit,
  getHarnessCliCommand,
  reapTree,
  resolveExecutablePathWithRetry,
  spawnAgent,
  UsageLimitError,
} from "@devintern/agent-harness";
import type {
  AgentEffort,
  AgentHarness,
  AgentRunOptions,
  AgentStreamEvent,
  ResolvedSandbox,
  SandboxPolicy,
} from "@devintern/agent-harness";

import { createHarnessLogSink } from "../observability/harness-logs";
import { getSandbox } from "../agent/sandbox";
import {
  buildHeadlessAgentInvocation,
  HEADLESS_AGENT_STDIO,
  harnessSpawnEnv,
} from "../agent/spawn";

/** Everything one turn needs. */
export interface AssistantTurnSpec {
  harness: AgentHarness;
  prompt: string;
  /** The chat's stable working directory (needed for `--resume`). */
  cwd: string;
  resumeSessionId?: string;
  model?: string;
  effort?: AgentEffort;
  /** Sandbox grants on top of the default agent policy. */
  policy: Partial<SandboxPolicy>;
  /** Receives every normalized event as it arrives. */
  onEvent: (event: AgentStreamEvent) => void;
}

/** A started turn. */
export interface RunningAssistantTurn {
  /**
   * Settles when the process has exited. Resolves after the event stream has
   * delivered its final `done` or `error` event, or after {@link kill}.
   * Rejects without a final event on a usage limit (`UsageLimitError`), a
   * timeout or a spawn failure.
   */
  done: Promise<void>;
  /** Kill the process tree (stop, dashboard shutdown). */
  kill: () => void;
}

/** Starts a turn; tests inject a fake that replays scripted events. */
export type AssistantTurnLauncher = (spec: AssistantTurnSpec) => Promise<RunningAssistantTurn>;

const KILL_GRACE_MS = 5_000;
const DEFAULT_TIMEOUT_MINUTES = 30;

function timeoutMs(): number {
  const minutes = Number.parseInt(process.env.AGENT_HARNESS_TIMEOUT_MINUTES ?? "", 10);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_TIMEOUT_MINUTES) * 60_000;
}

/** Sandbox name for the status endpoint: the provider a turn would use, or `none`. */
export async function assistantSandboxName(harnessName: string): Promise<string> {
  let sandbox: ResolvedSandbox | null;
  try {
    sandbox = await getSandbox(harnessName);
  } catch {
    sandbox = null;
  }
  return sandbox?.provider.name ?? "none";
}

/** Real launcher: spawn the harness CLI under the agent sandbox. */
export const launchHarnessTurn: AssistantTurnLauncher = async (spec) => {
  const { harness } = spec;
  const options: AgentRunOptions = {
    mode: "default",
    skipPermissions: true,
    streamEvents: true,
    onEvent: spec.onEvent,
    workingDir: spec.cwd,
    silent: true,
    ...(spec.resumeSessionId ? { resumeSessionId: spec.resumeSessionId } : {}),
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.effort ? { effort: spec.effort } : {}),
  };
  const resolvedPath = await resolveExecutablePathWithRetry(getHarnessCliCommand(harness), {
    cwd: spec.cwd,
    displayName: harness.displayName,
  });
  const invocation = await buildHeadlessAgentInvocation(
    harness,
    resolvedPath,
    spec.prompt,
    options,
  );
  const events = createAgentEventStream(harness, options);
  let spawned: Awaited<ReturnType<typeof spawnAgent>>;
  try {
    spawned = await spawnAgent({
      resolvedPath,
      args: invocation.args,
      spawnOptions: {
        cwd: spec.cwd,
        stdio: HEADLESS_AGENT_STDIO,
        env: harnessSpawnEnv(invocation.env),
      },
      sandbox: await getSandbox(harness.name),
      policy: { ...spec.policy, workingDir: spec.cwd },
      sink: createHarnessLogSink({
        harness,
        label: "assistant",
        cwd: spec.cwd,
        command: [resolvedPath, ...invocation.args],
      }),
    });
  } catch (error) {
    invocation.cleanup?.();
    throw error;
  }
  const { child, cleanup } = spawned;
  let killed = false;
  const kill = (): void => {
    if (killed) return;
    killed = true;
    reapTree(child, "SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) reapTree(child, "SIGKILL");
    }, KILL_GRACE_MS).unref();
  };

  const done = new Promise<void>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let usageLimit: ReturnType<typeof detectUsageLimit> | undefined;
    const checkUsageLimit = (): void => {
      if (usageLimit?.limited) return;
      const detected = detectUsageLimit(stdout, stderr);
      if (detected.limited) {
        usageLimit = detected;
        reapTree(child, "SIGTERM");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs());
    timer.unref();
    child.stdout?.on("data", (data: Buffer) => {
      stdout += data.toString();
      if (!killed) events.write(data);
      checkUsageLimit();
    });
    child.stderr?.on("data", (data: Buffer) => {
      stderr += data.toString();
      checkUsageLimit();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`Failed to run ${harness.displayName}: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      invocation.cleanup?.();
      cleanup().catch(() => {});
      if (timedOut) {
        reject(new Error(`${harness.displayName} timed out after ${timeoutMs() / 60_000} minutes`));
      } else if (usageLimit?.limited) {
        reject(new UsageLimitError(usageLimit.resetsAt, usageLimit.period));
      } else {
        if (!killed) events.finish(code ?? 1, stderr);
        resolve();
      }
    });
  });
  return { done, kill };
};
