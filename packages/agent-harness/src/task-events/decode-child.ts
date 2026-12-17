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
  AgentTaskEvents,
  TaskEventContext,
  TaskEventDecoder,
  TaskEventSupport,
} from "../limit-types.js";
import type { AgentHarness } from "../types.js";

/** Harnesses to run with plain-text output: a comma-separated list of names, or `all`. */
export const PLAIN_OUTPUT_ENV = "AGENT_HARNESS_PLAIN_OUTPUT";

/** How much of the CLI's own output is kept for limit classification. */
const RAW_TAIL_CHARS = 64 * 1024;

function tail(text: string, chunk: string): string {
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
class StdoutRouter {
  private buffer = "";
  private passingLine = false;
  eventCount = 0;
  raw = "";

  constructor(
    private readonly decoder: TaskEventDecoder,
    private readonly write: (text: string) => void,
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
    if (value !== undefined && this.decoder.event(value)) this.eventCount++;
    else this.passThrough(line);
  }

  private passThrough(text: string): void {
    this.raw = tail(this.raw, text);
    this.write(text);
  }
}

/**
 * Replace a freshly spawned child's output streams with decoded ones. Must run
 * before anything else listens to them.
 */
export function decodeChildOutput(
  child: ChildProcess,
  support: TaskEventSupport,
  context: TaskEventContext,
): DecodedRun {
  const out = textStream();
  const err = textStream();
  const decoder = support.createDecoder({ stdout: out.write, stderr: err.write }, context);
  const router = new StdoutRouter(decoder, out.write);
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
    events: () =>
      router.eventCount > 0
        ? { events: decoder.limitEvents(), rawStdout: router.raw, rawStderr }
        : undefined,
    quota: () => decoder.quota(),
  };
}
