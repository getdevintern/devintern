/**
 * Capture of the host thread that delegated an ad-hoc task, so the worker can
 * report the settled result back to it. T3 Code is the first host; the record
 * keeps a host discriminator and only the facts needed to reach its CLI, so
 * another host can be added without changing the task queue.
 *
 * The environment names live here (the smallest host-specific surface);
 * `t3-thread.ts` owns the CLI conversation.
 */

/** Hosts whose agent shells carry a thread identity. */
export type TaskThreadHost = "t3";

/** Where a task's result should be reported when it settles. */
export interface TaskThreadTarget {
  host: TaskThreadHost;
  /** Thread id, validated by {@link isValidTaskThreadId}. */
  threadId: string;
  /** Path to the host CLI captured at enqueue time (`T3CODE_CLI_PATH`). */
  cliPath?: string;
  /** Non-default host data directory captured at enqueue time (`T3CODE_HOME`). */
  home?: string;
}

/** T3 Code's environment contract for agent shells. */
export const T3_THREAD_ENV = {
  threadId: "T3CODE_THREAD_ID",
  cliPath: "T3CODE_CLI_PATH",
  home: "T3CODE_HOME",
} as const;

/** Every T3 Code variable; a worker drops these so unrelated children stay clean. */
export const T3CODE_ENV_PREFIX = "T3CODE_";

/** What the capture caller knows: an explicit id (MCP) and opt-outs. */
export interface TaskThreadCaptureOptions {
  /** Explicit thread id (`delegate_task` `thread_id`); wins over the environment. */
  threadId?: string;
  /** `false` opts out (MCP `notify_thread: false`). */
  notifyThread?: boolean;
  /** `true` opts out (`worker add --no-notify-thread`). */
  noNotifyThread?: boolean;
}

/** Result of reading a task's thread capture. Invalid ids warn, never fail enqueue. */
export interface TaskThreadCaptureResult {
  target?: TaskThreadTarget;
  warning?: string;
}

/**
 * A T3 Code thread id is a non-empty token safe to pass as an argv value and
 * to store in SQL: no whitespace, control characters, or leading dash.
 */
export function isValidTaskThreadId(value: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._:@+-]{0,199}$/.test(value);
}

/** Trimmed non-empty value without control characters, else undefined. */
function cleanValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return undefined;
  return trimmed;
}

function invalidIdWarning(source: string): string {
  return (
    `⚠️  Ignoring invalid T3 Code thread id from ${source}; ` +
    "this task will not report its result back to T3 Code."
  );
}

/**
 * Record the delegating thread from an explicit option or `T3CODE_THREAD_ID`.
 *
 * @param env - Environment of the enqueuing process (`worker add`, MCP server)
 * @param options - Explicit id and opt-out flags
 */
export function captureTaskThreadTarget(
  env: NodeJS.ProcessEnv,
  options: TaskThreadCaptureOptions = {},
): TaskThreadCaptureResult {
  if (options.notifyThread === false || options.noNotifyThread === true) return {};
  const explicit = options.threadId !== undefined;
  const raw = explicit ? options.threadId : env[T3_THREAD_ENV.threadId];
  if (raw === undefined || !raw.trim()) return {};
  const threadId = raw.trim();
  if (!isValidTaskThreadId(threadId)) {
    return {
      warning: invalidIdWarning(explicit ? "thread_id" : T3_THREAD_ENV.threadId),
    };
  }
  const cliPath = cleanValue(env[T3_THREAD_ENV.cliPath]);
  const home = cleanValue(env[T3_THREAD_ENV.home]);
  return {
    target: {
      host: "t3",
      threadId,
      ...(cliPath ? { cliPath } : {}),
      ...(home ? { home } : {}),
    },
  };
}

/**
 * Remove every T3 Code variable from an environment map in place.
 *
 * A worker started from a shell inside a T3 Code thread inherits that thread's
 * id; keeping it would let unrelated dashboard and agent work attribute itself
 * to that thread. Call on the worker's own process environment at startup and
 * on task child environments.
 */
export function stripTaskThreadEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) {
    if (key.startsWith(T3CODE_ENV_PREFIX)) delete env[key];
  }
}

/** Decode stored target columns; an unknown host or empty id reads as absent. */
export function decodeTaskThreadTarget(fields: {
  host?: string | null;
  threadId?: string | null;
  cliPath?: string | null;
  home?: string | null;
}): TaskThreadTarget | undefined {
  if (fields.host !== "t3") return undefined;
  const threadId = cleanValue(fields.threadId ?? undefined);
  if (!threadId || !isValidTaskThreadId(threadId)) return undefined;
  const cliPath = cleanValue(fields.cliPath ?? undefined);
  const home = cleanValue(fields.home ?? undefined);
  return {
    host: "t3",
    threadId,
    ...(cliPath ? { cliPath } : {}),
    ...(home ? { home } : {}),
  };
}
