/**
 * Runs an agent with its harness's event output while everything that reads the
 * process keeps seeing plain text: the child's `stdout` and `stderr` are
 * replaced by streams that carry the text rebuilt from the events. Applied by
 * `spawnAgent`, so output sinks, echo and result parsers need no changes.
 */

import type { ChildProcess } from "child_process";
import { Readable } from "stream";
import { StringDecoder } from "string_decoder";
import type {
  AgentQuotaSnapshot,
  AgentRunUsage,
  AgentTaskEvents,
  TaskEventContext,
  SessionLogResult,
  SessionLogTaskEventSupport,
  StdoutTaskEventSupport,
  TaskEventDecoder,
  TaskEventSupport,
} from "../limit-types.js";
import type { AgentHarness } from "../types.js";

/** Harnesses to run with plain-text output: a comma-separated list of names, or `all`. */
export const PLAIN_OUTPUT_ENV = "AGENT_HARNESS_PLAIN_OUTPUT";

/** How much of the CLI's own output is kept for limit classification. */
const RAW_TAIL_CHARS = 64 * 1024;

/** Append a chunk, keeping the end that limit classification reads. */
export function tail(text: string, chunk: string): string {
  return (text + chunk).slice(-RAW_TAIL_CHARS);
}

/** The harness's event support, unless the environment turns it off. */
export function taskEventSupport(
  harness: Pick<AgentHarness, "name" | "taskEvents">,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): TaskEventSupport | undefined {
  const plain = (env[PLAIN_OUTPUT_ENV] ?? "").split(",").map((entry) => entry.trim().toLowerCase());
  if (plain.includes("all") || plain.includes(harness.name)) return undefined;
  return harness.taskEvents;
}

/** Live view of a decoded run. */
export interface DecodedRun {
  /** The typed events, or undefined while the CLI has emitted none. */
  events(): AgentTaskEvents | undefined;
  quota(): AgentQuotaSnapshot | undefined;
  /**
   * Model and token counts the CLI has reported. Final once the child closed;
   * before that, whatever is known so far (for a run cut short).
   */
  usage(): AgentRunUsage | undefined;
  /**
   * Follow quota updates while the CLI emits them. The listener is called for
   * each new snapshot, and once immediately when one already exists.
   *
   * @returns Unsubscribe function.
   */
  onQuota(listener: (quota: AgentQuotaSnapshot) => void): () => void;
}

function textStream(): { stream: Readable; write(text: string): void } {
  const stream = new Readable({ read() {} });
  return {
    stream,
    // Emitted directly, not pushed: listeners must have the text before the
    // child's `close`, which a buffered push would not guarantee.
    write: (text) => {
      if (text) stream.emit("data", Buffer.from(text));
    },
  };
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** Splits stdout into event lines (decoded) and anything else (passed through). */
export class StdoutRouter {
  private buffer = "";
  private passingLine = false;
  eventCount = 0;
  raw = "";

  constructor(
    private readonly decoder: TaskEventDecoder,
    private readonly write: (text: string) => void,
    private readonly onEvent?: () => void,
  ) {}

  push(text: string): void {
    let rest = text;
    while (rest) {
      const newline = rest.indexOf("\n");
      const piece = newline === -1 ? rest : rest.slice(0, newline + 1);
      rest = rest.slice(piece.length);
      // Only a line that opens with `{` can be an event; the rest streams as it comes.
      if (this.passingLine || (this.buffer === "" && !piece.startsWith("{"))) {
        this.passThrough(piece);
        this.passingLine = newline === -1;
      } else {
        this.buffer += piece;
        if (newline !== -1) this.flush();
      }
    }
  }

  flush(): void {
    const line = this.buffer;
    this.buffer = "";
    if (!line) return;
    const value = parseJson(line);
    if (value !== undefined && this.decoder.event(value)) {
      this.eventCount++;
      this.onEvent?.();
    } else this.passThrough(line);
  }

  private passThrough(text: string): void {
    this.raw = tail(this.raw, text);
    this.write(text);
  }
}

/**
 * Collect the typed events of a freshly spawned child. Must run before anything
 * else listens to its output streams.
 */
export function followTaskEvents(
  child: ChildProcess,
  support: TaskEventSupport,
  context: TaskEventContext,
): DecodedRun {
  return support.source === "stdout"
    ? decodeChildOutput(child, support, context)
    : observeSessionLog(child, support, context);
}

/** Leaves the child's output alone and reads the CLI's session log once it has closed. */
function observeSessionLog(
  child: ChildProcess,
  support: SessionLogTaskEventSupport,
  context: TaskEventContext,
): DecodedRun {
  const observer = support.createObserver(context);
  const decoder = new StringDecoder("utf8");
  child.stderr?.on("data", (data: Buffer) => observer.stderr(decoder.write(data)));
  let closed = false;
  const quotaListeners = new Set<(quota: AgentQuotaSnapshot) => void>();
  let result: SessionLogResult | undefined;
  let quotaNotified = false;
  const notifyQuota = (): void => {
    if (quotaNotified || !result?.quota) return;
    quotaNotified = true;
    for (const listener of quotaListeners) listener(result.quota);
  };
  const read = (): SessionLogResult | undefined => {
    if (closed) {
      result ??= observer.read();
      notifyQuota();
    }
    return result;
  };
  child.prependOnceListener("close", () => {
    closed = true;
    read();
  });
  return {
    events: () => {
      const found = read();
      // A log without a turn result decides nothing: the run is classified from
      // its transcript, like one without a log. Its quota still counts.
      return found && found.events.length > 0
        ? { events: found.events, rawStdout: "", rawStderr: "" }
        : undefined;
    },
    quota: () => read()?.quota,
    usage: () => (closed ? read() : observer.read())?.usage,
    onQuota: (listener) => {
      quotaListeners.add(listener);
      const quota = read()?.quota;
      if (quota) listener(quota);
      return () => {
        quotaListeners.delete(listener);
      };
    },
  };
}

/** Replaces the child's output streams with plain text decoded from its events. */
function decodeChildOutput(
  child: ChildProcess,
  support: StdoutTaskEventSupport,
  context: TaskEventContext,
): DecodedRun {
  const out = textStream();
  const err = textStream();
  const decoder = support.createDecoder({ stdout: out.write, stderr: err.write }, context);
  const quotaListeners = new Set<(quota: AgentQuotaSnapshot) => void>();
  let lastQuotaJson: string | undefined;
  const notifyQuota = (): void => {
    const quota = decoder.quota();
    if (!quota) return;
    const json = JSON.stringify(quota);
    if (json === lastQuotaJson) return;
    lastQuotaJson = json;
    for (const listener of quotaListeners) listener(quota);
  };
  const router = new StdoutRouter(decoder, out.write, notifyQuota);
  let rawStderr = "";

  const rawOut = child.stdout;
  const rawErr = child.stderr;
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");

  let outEnded = false;
  const endStdout = (): void => {
    if (outEnded) return;
    outEnded = true;
    router.push(stdoutDecoder.end());
    router.flush();
    decoder.end();
    notifyQuota();
  };
  const writeStderr = (text: string): void => {
    rawStderr = tail(rawStderr, text);
    err.write(text);
  };

  rawOut?.on("data", (data: Buffer) => router.push(stdoutDecoder.write(data)));
  rawOut?.once("end", endStdout);
  rawOut?.once("close", endStdout);
  rawErr?.on("data", (data: Buffer) => writeStderr(stderrDecoder.write(data)));
  rawErr?.once("end", () => writeStderr(stderrDecoder.end()));
  child.prependOnceListener("close", endStdout);

  Object.defineProperty(child, "stdout", { value: out.stream, configurable: true });
  Object.defineProperty(child, "stderr", { value: err.stream, configurable: true });

  return {
    events: () => {
      if (router.eventCount === 0) return undefined;
      const signedOut = decoder.signedOut?.();
      return {
        events: decoder.limitEvents(),
        rawStdout: router.raw,
        rawStderr,
        ...(signedOut === undefined ? {} : { signedOut }),
      };
    },
    quota: () => decoder.quota(),
    usage: () => decoder.usage(),
    onQuota: (listener) => {
      quotaListeners.add(listener);
      const quota = decoder.quota();
      if (quota) listener(quota);
      return () => {
        quotaListeners.delete(listener);
      };
    },
  };
}
