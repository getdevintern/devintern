/**
 * Runs one assistant turn as a harness CLI process with streamed events.
 *
 * Like worker runs, the process is spawned through `spawnAgent` with the
 * agent sandbox `getSandbox` selects (`AGENT_SANDBOX` / per-harness auto
 * selection). The turn runs without permission prompts, so the sandbox is the
 * only boundary: a turn starts only under a provider that wraps the whole
 * process and enforces the policy's writable paths (see
 * {@link checkAssistantSandbox}), unless the user opted in with
 * `[assistant] allow_unsandboxed = true`. The process handle is kept so a stop
 * or a dashboard shutdown can kill it, which the shared runners
 * (`runAgentNode`) do not allow.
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
  /** `[assistant] allow_unsandboxed`: run even when no confining sandbox resolves. */
  allowUnsandboxed: boolean;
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

/**
 * Providers that wrap the whole harness process, so the policy's writable
 * paths bind every tool the agent has: nono grants exactly the policy paths,
 * and Docker Sandboxes mount only the working directory. `native` confines
 * only Bash (Claude Code's own Edit/Write tools are not covered), and
 * `container` trusts the surrounding container, where `~/.devintern` stays
 * writable.
 */
const CONFINING_PROVIDERS: ReadonlySet<string> = new Set(["nono", "docker"]);

/** Whether a turn may run under a resolved sandbox. */
export interface AssistantSandboxCheck {
  /** Provider name, or `none`. */
  name: string;
  /** The provider confines the whole process to the turn's policy. */
  confined: boolean;
  /** Set when turns are refused under this sandbox. */
  refusal?: string;
}

/** Decide whether an assistant turn may run under `sandbox`. */
export function checkAssistantSandbox(
  sandbox: ResolvedSandbox | null,
  allowUnsandboxed: boolean,
): AssistantSandboxCheck {
  const name = sandbox?.provider.name ?? "none";
  const confined = CONFINING_PROVIDERS.has(name);
  if (confined || allowUnsandboxed) return { name, confined };
  const current =
    name === "none"
      ? "no agent sandbox is configured"
      : `the ${name} sandbox does not confine the whole agent`;
  return {
    name,
    confined,
    refusal:
      `The assistant runs without permission prompts, so it needs the nono or docker agent sandbox, ` +
      `and ${current}. Set AGENT_SANDBOX=nono (or docker), or set ` +
      "`[assistant] allow_unsandboxed = true` in workspace.toml to run it unconfined.",
  };
}

/** Sandbox check for the status endpoint; a resolution error counts as no sandbox. */
export async function assistantSandboxStatus(
  harnessName: string,
  allowUnsandboxed: boolean,
): Promise<AssistantSandboxCheck> {
  let sandbox: ResolvedSandbox | null;
  try {
    sandbox = await getSandbox(harnessName);
  } catch {
    sandbox = null;
  }
  return checkAssistantSandbox(sandbox, allowUnsandboxed);
}

/** Process-level collaborators of the real launcher; tests stub them. */
export interface HarnessTurnDeps {
  getSandbox: (harnessName: string) => Promise<ResolvedSandbox | null>;
  spawnAgent: typeof spawnAgent;
}

/** Real launcher: spawn the harness CLI under the agent sandbox. */
export function createHarnessTurnLauncher(
  deps: HarnessTurnDeps = { getSandbox, spawnAgent },
): AssistantTurnLauncher {
  return (spec) => launchTurn(spec, deps);
}

async function launchTurn(
  spec: AssistantTurnSpec,
  deps: HarnessTurnDeps,
): Promise<RunningAssistantTurn> {
  const { harness } = spec;
  const sandbox = await deps.getSandbox(harness.name);
  const check = checkAssistantSandbox(sandbox, spec.allowUnsandboxed);
  if (check.refusal) throw new Error(check.refusal);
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
    spawned = await deps.spawnAgent({
      resolvedPath,
      args: invocation.args,
      spawnOptions: {
        cwd: spec.cwd,
        stdio: HEADLESS_AGENT_STDIO,
        env: harnessSpawnEnv(invocation.env),
      },
      sandbox,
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
}

/** Real launcher with the production sandbox resolution and spawn. */
export const launchHarnessTurn: AssistantTurnLauncher = createHarnessTurnLauncher();
