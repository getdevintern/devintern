/**
 * T3 Code CLI conversation for thread result reports.
 *
 * Only the two subcommands needed are called, always with an argv array (never
 * a shell), a bounded timeout, and an environment stripped of inherited
 * `T3CODE_*` variables except the captured `T3CODE_HOME`. `show` is checked
 * first: a thread waiting on a question would otherwise treat the report as
 * the answer to that question.
 */

import { spawn } from "node:child_process";

import { stripTaskThreadEnv, T3_THREAD_ENV } from "./task-thread-target";
import type { TaskThreadTarget } from "./task-thread-target";

/** Default per-call timeout for `t3 thread show` and `t3 thread send`. */
export const T3_CLI_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_CHARS = 1_000_000;
const MAX_DETAIL_CHARS = 300;

/** Outcome of reading the target thread before sending. */
export type T3ThreadShowResult =
  | { kind: "ok"; pendingRequestCount: number; archived: boolean }
  | { kind: "error"; message: string }
  | { kind: "permanent"; message: string };

/** Outcome of sending the report message. */
export type T3ThreadSendResult =
  | { kind: "ok" }
  | { kind: "error"; message: string }
  /** The CLI timed out after it may already have accepted the message. */
  | { kind: "uncertain"; message: string }
  | { kind: "permanent"; message: string };

/** Options shared by the two CLI calls. */
export interface T3ThreadCallOptions {
  timeoutMs?: number;
  /** Base environment (defaults to `process.env`); T3CODE_* is stripped. */
  env?: NodeJS.ProcessEnv;
}

interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: NodeJS.ErrnoException;
}

function clipOutput(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function cliDetail(result: CliResult): string {
  const parts = [result.stderr, result.stdout]
    .map((text) => text.trim().split("\n").filter(Boolean).join("; "))
    .filter(Boolean);
  return parts.length > 0 ? clipOutput(parts.join(" | "), MAX_DETAIL_CHARS) : "";
}

/** Environment for a CLI call: worker env minus T3 thread vars, plus captured home. */
function cliEnv(target: TaskThreadTarget, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  stripTaskThreadEnv(env);
  if (target.home) env[T3_THREAD_ENV.home] = target.home;
  return env;
}

function runCli(
  argv: readonly string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv; input?: string },
): Promise<CliResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0]!, argv.slice(1), {
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: error as NodeJS.ErrnoException,
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: CliResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut: true,
      });
    }, options.timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const room = MAX_OUTPUT_CHARS - stdout.length;
      if (room > 0) stdout += String(chunk).slice(0, room);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const room = MAX_OUTPUT_CHARS - stderr.length;
      if (room > 0) stderr += String(chunk).slice(0, room);
    });
    child.on("error", (error) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut: false,
        spawnError: error as NodeJS.ErrnoException,
      });
    });
    child.on("close", (code) => {
      finish({ exitCode: code, stdout, stderr, timedOut: false });
    });
    child.stdin?.on("error", () => {
      // The process may exit before reading stdin; `close` carries the outcome.
    });
    child.stdin?.end(options.input);
  });
}

function spawnFailure(result: CliResult, command: string): T3ThreadShowResult & T3ThreadSendResult {
  const error = result.spawnError;
  if (error?.code === "ENOENT") {
    return { kind: "permanent", message: `T3 Code CLI not found (${command})` };
  }
  return {
    kind: "error",
    message: `Could not start T3 Code CLI ${command}: ${error?.message ?? "unknown error"}`,
  };
}

function failureFor(result: CliResult, label: string): T3ThreadShowResult | undefined {
  if (result.spawnError) return spawnFailure(result, label);
  if (result.timedOut) return { kind: "error", message: `${label} timed out` };
  if (result.exitCode !== 0) {
    const detail = cliDetail(result);
    return {
      kind: "error",
      message: `${label} exited ${result.exitCode ?? "abnormally"}${detail ? `: ${detail}` : ""}`,
    };
  }
  return undefined;
}

/**
 * Ask T3 Code whether the thread is ready for a message.
 *
 * @param target - Captured thread target (CLI path required)
 * @param options - Timeout and base environment
 */
export async function showT3Thread(
  target: TaskThreadTarget,
  options: T3ThreadCallOptions = {},
): Promise<T3ThreadShowResult> {
  if (!target.cliPath) {
    return { kind: "permanent", message: "T3 Code CLI path was not captured" };
  }
  const timeoutMs = options.timeoutMs ?? T3_CLI_TIMEOUT_MS;
  const result = await runCli([target.cliPath, "thread", "show", target.threadId, "--json"], {
    timeoutMs,
    env: cliEnv(target, options.env ?? process.env),
  });
  const failure = failureFor(result, "t3 thread show");
  if (failure) return failure;
  let document: unknown;
  try {
    document = JSON.parse(result.stdout.trim());
  } catch {
    return { kind: "error", message: "t3 thread show returned invalid JSON" };
  }
  const thread =
    typeof document === "object" && document !== null && "thread" in document
      ? (document as { thread?: unknown }).thread
      : undefined;
  if (typeof thread !== "object" || thread === null) {
    return { kind: "permanent", message: `T3 Code thread ${target.threadId} was not found` };
  }
  const record = thread as { pendingRequestCount?: unknown; archived?: unknown };
  const pending =
    typeof record.pendingRequestCount === "number" && Number.isFinite(record.pendingRequestCount)
      ? Math.max(0, record.pendingRequestCount)
      : 0;
  return { kind: "ok", pendingRequestCount: pending, archived: record.archived === true };
}

/**
 * Send one message to a T3 Code thread (`t3 thread send <thread> -`, stdin).
 *
 * @param target - Captured thread target (CLI path required)
 * @param message - Message body, written to stdin
 * @param options - Timeout and base environment
 */
export async function sendT3Thread(
  target: TaskThreadTarget,
  message: string,
  options: T3ThreadCallOptions = {},
): Promise<T3ThreadSendResult> {
  if (!target.cliPath) {
    return { kind: "permanent", message: "T3 Code CLI path was not captured" };
  }
  const timeoutMs = options.timeoutMs ?? T3_CLI_TIMEOUT_MS;
  const result = await runCli([target.cliPath, "thread", "send", target.threadId, "-"], {
    timeoutMs,
    env: cliEnv(target, options.env ?? process.env),
    input: message,
  });
  if (result.spawnError) return spawnFailure(result, "t3 thread send");
  if (result.timedOut) return { kind: "uncertain", message: "t3 thread send timed out" };
  if (result.exitCode !== 0) {
    const detail = cliDetail(result);
    return {
      kind: "error",
      message: `t3 thread send exited ${result.exitCode ?? "abnormally"}${detail ? `: ${detail}` : ""}`,
    };
  }
  return { kind: "ok" };
}
