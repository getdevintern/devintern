/**
 * Runs one assistant turn as a harness CLI process with streamed events.
 *
 * Like worker runs, the process is spawned through `spawnAgent` with an agent
 * sandbox, chosen by {@link resolveAssistantSandbox}: under
 * `AGENT_SANDBOX=auto` nono is preferred whenever it is available, otherwise
 * the configured provider is used. A turn never prompts, so the sandbox is the
 * boundary (see {@link checkAssistantSandbox}): nono and native Codex
 * confine the whole process; native Claude Code confines Bash, and the turn
 * adds permission rules that keep its file tools in the chat directory. With
 * no sandbox or `container`, turns are refused unless the user opted in with
 * `[assistant] allow_unsandboxed = true`. Docker is always refused: its microVM
 * cannot reach the dashboard's devintern MCP bridge. The process handle is kept so a stop
 * or a dashboard shutdown can kill it, which the shared runners
 * (`runAgentNode`) do not allow.
 */

import {
  classifyHarnessLimit,
  collectStreamedRunEvents,
  createAgentEventStream,
  createUsageLimitIdleWatch,
  stopTree,
  resolveExecutablePathWithRetry,
  spawnAgent,
  UsageLimitError,
} from "@devintern/agent-harness";
import type {
  AgentEffort,
  AgentHarness,
  AgentRunOptions,
  AgentStreamEvent,
  McpServerConfig,
  ResolvedSandbox,
  SandboxPolicy,
  StreamedRunEvents,
} from "@devintern/agent-harness";

import { createHarnessLogSink } from "../observability/harness-logs";
import { configuredSandboxName, getSandbox } from "../agent/sandbox";
import {
  buildHeadlessAgentInvocation,
  HEADLESS_AGENT_STDIO,
  harnessSpawnEnv,
} from "../agent/spawn";
import { pageChatSpawnEnv } from "./page-chat-env";
import { turnCliCommand } from "./selection";
import { withAgentGitHubToken } from "../code-host/github/auth";

/** Everything one turn needs. */
export interface AssistantTurnSpec {
  harness: AgentHarness;
  prompt: string;
  /** Workspace home, whose worker settings decide the CLI path (see {@link turnCliCommand}). */
  workspaceDir: string;
  /** The chat's stable working directory (needed for `--resume`). */
  cwd: string;
  resumeSessionId?: string;
  model?: string;
  effort?: AgentEffort;
  /** Sandbox grants on top of the default agent policy. */
  policy: Partial<SandboxPolicy>;
  /**
   * MCP servers for this turn only (the `devintern` server). Their tools are
   * allowed without a prompt; with native Claude Code the turn's `dontAsk`
   * permission rules would otherwise deny them.
   */
  mcpServers?: Readonly<Record<string, McpServerConfig>>;
  /** `[assistant] allow_unsandboxed`: run even when no confining sandbox resolves. */
  allowUnsandboxed: boolean;
  /**
   * A page chat, which `act` callers may use: it runs only under a sandbox
   * that enforces the policy's `denyReadPaths` (see {@link checkAssistantSandbox}).
   */
  pageChat?: boolean;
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
 * How far a turn's sandbox confines the agent:
 * - `process`: the whole harness process (nono, docker, native Codex's
 *   `--sandbox workspace-write`), so every tool is bound by the policy.
 * - `shell+file-rules`: native Claude Code, whose sandbox covers Bash only;
 *   the turn adds permission rules for the built-in file tools.
 * - `none`: no sandbox, or `container`, which trusts the surrounding
 *   container where `~/.devintern` stays writable.
 */
export type AssistantConfinement = "process" | "shell+file-rules" | "none";

/** Whether a turn may run under a resolved sandbox. */
export interface AssistantSandboxCheck {
  /** Provider name, or `none`. */
  name: string;
  confined: AssistantConfinement;
  /** Set when turns are refused under this sandbox. */
  refusal?: string;
}

const SANDBOX_DOCS = "https://devintern.com/docs/code/sandboxing";

/**
 * Docker runs the agent in an `sbx` microVM that mounts only the working dir:
 * the dashboard's MCP bridge (the host devintern executable and its unix
 * socket) does not exist in the guest, so the agent could neither read config
 * nor propose changes. Refused even with `allow_unsandboxed`, which does not
 * change where the agent runs.
 */
const DOCKER_REFUSAL =
  "The assistant cannot run in the docker sandbox: its devintern tools run in the dashboard " +
  "and are not reachable from the Docker sandbox VM. " +
  `Install nono (${SANDBOX_DOCS}#providers) and set AGENT_SANDBOX=auto or nono, or use the native sandbox.`;

/** Confinement a resolved sandbox gives a turn of `harnessName`. */
export function assistantConfinement(
  sandbox: ResolvedSandbox | null,
  harnessName: string,
): AssistantConfinement {
  switch (sandbox?.provider.name) {
    case "nono":
    case "docker":
      return "process";
    case "native":
      return harnessName === "claude-code" ? "shell+file-rules" : "process";
    default:
      return "none";
  }
}

/**
 * Page chats are open to `act` callers (by default everyone who can reach the
 * dashboard), so they need a sandbox that keeps the agent away from the
 * admin-only parts of the workspace home. Only nono (Landlock, whole process)
 * and native Claude Code (Bash `denyRead` plus Read deny rules) enforce the
 * policy's `denyReadPaths`; native Codex ignores them, and `allow_unsandboxed`
 * (an admin's opt-in for their own workspace chats) does not extend here.
 *
 * Page chats also run only on Claude Code: `pageChatDeniedPaths` (turn-policy.ts) hides
 * the other sessions' transcripts under `~/.claude/projects`, but Codex keeps
 * every session's prompts and tool output (workspace chats that read
 * workspace.toml, worker runs) in `~/.codex/sessions` and `history.jsonl`,
 * which its own sandbox grant keeps readable.
 */
function pageChatRefusal(name: string, harnessName: string): string | undefined {
  if (harnessName !== "claude-code") {
    return (
      "Chats about a run, PR or automation run only on Claude Code: other agents keep the " +
      "transcripts of every session, including workspace chats that read the workspace's " +
      `secrets, where the chat could read them. Set \`[assistant] harness = "claude-code"\`.`
    );
  }
  if (name === "nono" || name === "native") return undefined;
  const current =
    name === "none"
      ? "no agent sandbox is in use"
      : `the ${name} sandbox does not restrict what the agent reads`;
  return (
    "Chats about a run, PR or automation need a sandbox that keeps the agent out of the " +
    `workspace's secrets, and ${current}. Install nono (${SANDBOX_DOCS}#providers), or use ` +
    "the native sandbox. `allow_unsandboxed` does not apply to these chats."
  );
}

/** Decide whether an assistant turn of `harnessName` may run under `sandbox`. */
export function checkAssistantSandbox(
  sandbox: ResolvedSandbox | null,
  harnessName: string,
  allowUnsandboxed: boolean,
  pageChat = false,
): AssistantSandboxCheck {
  const name = sandbox?.provider.name ?? "none";
  const confined = assistantConfinement(sandbox, harnessName);
  if (name === "docker") return { name, confined, refusal: DOCKER_REFUSAL };
  if (pageChat) {
    const refusal = pageChatRefusal(name, harnessName);
    return refusal ? { name, confined, refusal } : { name, confined };
  }
  if (confined !== "none" || allowUnsandboxed) return { name, confined };
  const current =
    name === "none"
      ? "no agent sandbox is in use"
      : `the ${name} sandbox does not confine the agent`;
  return {
    name,
    confined,
    refusal:
      `The assistant runs without permission prompts, so it needs an agent sandbox, and ${current}. ` +
      `Install nono (${SANDBOX_DOCS}#providers), fix bubblewrap so the native sandbox works ` +
      `(${SANDBOX_DOCS}#native-sandbox-on-ubuntu-2310-and-later), or set ` +
      "`[assistant] allow_unsandboxed = true` in workspace.toml to run it unconfined.",
  };
}

/** Resolves a sandbox for a harness, optionally forcing a provider. */
type SandboxResolver = (
  harnessName: string,
  sandboxName?: string,
) => Promise<ResolvedSandbox | null>;

/**
 * The sandbox an assistant turn runs in. Under `AGENT_SANDBOX=auto` nono is
 * tried first, because it confines the whole process while `auto` often picks
 * `native` for worker runs; when nono is unavailable this falls back to the
 * configured selection.
 */
export async function resolveAssistantSandbox(
  harnessName: string,
  resolve: SandboxResolver = getSandbox,
  configured: string = configuredSandboxName(),
): Promise<ResolvedSandbox | null> {
  if (configured === "auto") {
    try {
      const nono = await resolve(harnessName, "nono");
      if (nono) return nono;
    } catch {
      // nono is not usable here: use what auto picks.
    }
  }
  return resolve(harnessName);
}

/** Sandbox check for the status endpoint; a resolution error counts as no sandbox. */
export async function assistantSandboxStatus(
  harnessName: string,
  allowUnsandboxed: boolean,
): Promise<AssistantSandboxCheck> {
  let sandbox: ResolvedSandbox | null;
  try {
    sandbox = await resolveAssistantSandbox(harnessName);
  } catch {
    sandbox = null;
  }
  return checkAssistantSandbox(sandbox, harnessName, allowUnsandboxed);
}

/** Process-level collaborators of the real launcher; tests stub them. */
export interface HarnessTurnDeps {
  getSandbox: SandboxResolver;
  spawnAgent: typeof spawnAgent;
  /** Effective `AGENT_SANDBOX` (defaults to the process setting). */
  configuredSandbox?: () => string;
  /** Turn timeout (defaults to `AGENT_HARNESS_TIMEOUT_MINUTES`, 30 minutes). */
  timeoutMs?: () => number;
}

/**
 * Args that make Claude Code deny, not prompt for or bypass, a tool call no
 * permission rule allows. Used instead of `--dangerously-skip-permissions`
 * when the native sandbox's file rules are the file-tool boundary.
 */
const DENY_UNLISTED_TOOLS_ARGS = ["--permission-mode", "dontAsk"];

/**
 * Claude Code args that allow every tool of the injected MCP servers
 * (`mcp__<server>` matches all of a server's tools), so `dontAsk` does not
 * deny them. Exported for tests.
 */
export function allowMcpServerToolsArgs(
  servers: Readonly<Record<string, McpServerConfig>> | undefined,
): string[] {
  const names = Object.keys(servers ?? {});
  return names.length > 0 ? ["--allowedTools", names.map((name) => `mcp__${name}`).join(",")] : [];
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
  const sandbox = await resolveAssistantSandbox(
    harness.name,
    deps.getSandbox,
    deps.configuredSandbox?.() ?? configuredSandboxName(),
  );
  const check = checkAssistantSandbox(
    sandbox,
    harness.name,
    spec.allowUnsandboxed,
    spec.pageChat === true,
  );
  if (check.refusal) throw new Error(check.refusal);
  // Native Claude Code: skipping permissions would bypass the file rules.
  const fileRules = check.confined === "shell+file-rules";
  const options: AgentRunOptions = {
    mode: "default",
    skipPermissions: !fileRules,
    streamEvents: true,
    onEvent: spec.onEvent,
    workingDir: spec.cwd,
    silent: true,
    ...(spec.resumeSessionId ? { resumeSessionId: spec.resumeSessionId } : {}),
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.effort ? { effort: spec.effort } : {}),
    ...(spec.mcpServers ? { mcpServers: spec.mcpServers } : {}),
  };
  const resolvedPath = await resolveExecutablePathWithRetry(
    turnCliCommand(harness, spec.workspaceDir),
    {
      cwd: spec.cwd,
      displayName: harness.displayName,
    },
  );
  const built = await buildHeadlessAgentInvocation(harness, resolvedPath, spec.prompt, options);
  const invocation = fileRules
    ? {
        ...built,
        args: [
          ...DENY_UNLISTED_TOOLS_ARGS,
          ...allowMcpServerToolsArgs(spec.mcpServers),
          ...built.args,
        ],
      }
    : built;
  let answered = false;
  // A failed turn's error waits until the exit is judged: a usage limit is
  // reported by the rejection instead.
  let heldError: AgentStreamEvent | undefined;
  const events = createAgentEventStream(harness, {
    ...options,
    onEvent: (event) => {
      if (event.type === "error") {
        heldError = event;
        return;
      }
      if (event.type === "done") answered = true;
      spec.onEvent(event);
    },
  });
  // A page chat (open to `act`) must not inherit the workspace secrets the
  // worker merged into process.env.
  const env = spec.pageChat ? pageChatSpawnEnv(invocation.env) : harnessSpawnEnv(invocation.env);
  const limitEvents = collectStreamedRunEvents(harness, {
    args: invocation.args,
    cwd: spec.cwd,
    env: env ?? process.env,
    now: Date.now,
  });
  let spawned: Awaited<ReturnType<typeof spawnAgent>>;
  try {
    spawned = await deps.spawnAgent(
      await withAgentGitHubToken({
        resolvedPath,
        args: invocation.args,
        spawnOptions: {
          cwd: spec.cwd,
          stdio: HEADLESS_AGENT_STDIO,
          env,
        },
        sandbox,
        policy: { ...spec.policy, workingDir: spec.cwd },
        sink: createHarnessLogSink({
          harness,
          label: "assistant",
          streamJson: harness.name === "claude-code",
          cwd: spec.cwd,
          command: [resolvedPath, ...invocation.args],
        }),
      }),
    );
  } catch (error) {
    invocation.cleanup?.();
    throw error;
  }
  return watchTurnProcess({
    child: spawned.child,
    harness,
    events,
    limitEvents,
    releaseError: () => {
      if (heldError) spec.onEvent(heldError);
    },
    answered: () => answered,
    timeoutMs: (deps.timeoutMs ?? timeoutMs)(),
    cleanup: () => {
      invocation.cleanup?.();
      spawned.cleanup().catch(() => {});
    },
  });
}

/** A spawned turn process and what {@link watchTurnProcess} needs to settle it. */
interface TurnProcess {
  child: Awaited<ReturnType<typeof spawnAgent>>["child"];
  harness: AgentHarness;
  events: ReturnType<typeof createAgentEventStream>;
  /** Typed events that decide whether the turn hit a usage limit. */
  limitEvents: StreamedRunEvents;
  /** Delivers the turn's `error` event, held back until it is known not to be a usage limit. */
  releaseError: () => void;
  /** Whether the event stream has delivered the turn's result (`done`). */
  answered: () => boolean;
  timeoutMs: number;
  /**
   * Removes per-run files; called once, after `close` or a spawn failure, and
   * for a stopped turn only once the whole process group is gone.
   */
  cleanup: () => void;
}

function describeTimeout(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000} minute${ms === 60_000 ? "" : "s"}`;
  const seconds = Math.ceil(ms / 1000);
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/** Stream the process's events and settle `done` when it exits (see {@link RunningAssistantTurn}). */
function watchTurnProcess(turn: TurnProcess): RunningAssistantTurn {
  const { child, harness, events } = turn;
  let killed = false;
  let stopping: Promise<void> | undefined;
  const stop = (): void => {
    stopping = stopTree(child, KILL_GRACE_MS);
  };
  const kill = (): void => {
    if (killed) return;
    killed = true;
    stop();
  };
  let cleaned = false;
  const cleanupOnce = (): void => {
    if (cleaned) return;
    cleaned = true;
    turn.cleanup();
  };

  const done = new Promise<void>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const idleWatch = createUsageLimitIdleWatch(harness, stop);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, turn.timeoutMs);
    timer.unref();
    child.stdout?.on("data", (data: Buffer) => {
      stdout += data.toString();
      if (!killed) events.write(data);
      turn.limitEvents.stdout(data);
      idleWatch.onOutput("stdout", stdout);
    });
    child.stderr?.on("data", (data: Buffer) => {
      stderr += data.toString();
      turn.limitEvents.stderr(data);
      idleWatch.onOutput("stderr", stderr);
    });
    let spawnFailed = false;
    child.on("error", (error) => {
      // A spawn failure may never emit `close`.
      spawnFailed = true;
      clearTimeout(timer);
      idleWatch.dispose();
      cleanupOnce();
      reject(new Error(`Failed to run ${harness.displayName}: ${error.message}`));
    });
    const settle = (code: number | null): void => {
      if (spawnFailed) return;
      if (timedOut) {
        turn.releaseError();
        reject(
          new Error(`${harness.displayName} timed out after ${describeTimeout(turn.timeoutMs)}`),
        );
        return;
      }
      // A turn that was stopped is not judged: its output is cut off.
      const usage = killed
        ? { limited: false as const }
        : classifyHarnessLimit(harness, {
            exitCode: code,
            stdout,
            stderr,
            events: turn.limitEvents.finish(),
            isComplete: () => turn.answered(),
          });
      if (usage.limited) {
        reject(new UsageLimitError(usage.resetsAt, usage.period, usage.source));
      } else {
        if (!killed) events.finish(code ?? 1, stderr);
        turn.releaseError();
        resolve();
      }
    };
    child.on("close", (code) => {
      clearTimeout(timer);
      idleWatch.dispose();
      const finish = (): void => {
        cleanupOnce();
        // Bun emits `close` before `error` when the spawn itself fails: let a
        // pending `error` settle the turn with the real cause.
        setImmediate(() => settle(code));
      };
      // A stopped turn can close while a child of the agent is still running.
      if (stopping) void stopping.then(finish);
      else finish();
    });
  });
  return { done, kill };
}

/** Real launcher with the production sandbox resolution and spawn. */
export const launchHarnessTurn: AssistantTurnLauncher = createHarnessTurnLauncher();
