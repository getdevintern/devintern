/**
 * Normalized agent event streaming ({@link AgentRunOptions.streamEvents}).
 *
 * The CLI's stdout arrives in arbitrary chunks. {@link createAgentEventStream}
 * decodes them as UTF-8 (multi-byte characters may straddle chunks), splits
 * complete lines, parses each line as JSON and hands it to the harness's
 * line parser, which emits {@link AgentStreamEvent}s. Non-JSON lines and
 * unknown event types are ignored and logged in verbose mode.
 */

import { StringDecoder } from "string_decoder";
import type {
  AgentHarness,
  AgentRunOptions,
  AgentStreamEvent,
  AgentStreamParserSink,
} from "./types.js";

/** Feeds a run's stdout into the harness parser. */
export interface AgentEventStream {
  /** Process one stdout chunk; complete lines are parsed immediately. */
  write(chunk: Buffer | string): void;
  /**
   * Flush a trailing partial line, then make sure the run ended with a
   * `done` or `error` event: a CLI that exits without a terminal event
   * produces an `error` naming the exit code.
   */
  finish(exitCode: number, stderr?: string): void;
}

function isVerbose(options: AgentRunOptions): boolean {
  return options.verbose === true || process.env.DEVINTERN_VERBOSE === "1";
}

function lastLine(text: string | undefined): string | undefined {
  const lines = (text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1);
}

/**
 * Create the event stream for one run.
 *
 * @param harness - Harness whose {@link AgentHarness.createStreamParser} reads the lines.
 * @param options - Run options; events go to `options.onEvent`.
 * @throws {Error} when the harness has no stream parser (callers assert support first).
 */
export function createAgentEventStream(
  harness: AgentHarness,
  options: AgentRunOptions,
): AgentEventStream {
  if (!harness.createStreamParser) {
    throw new Error(`${harness.displayName} has no stream event parser`);
  }
  const verbose = isVerbose(options);
  let terminal = false;
  const sink: AgentStreamParserSink = {
    emit(event: AgentStreamEvent): void {
      if (terminal) {
        return;
      }
      if (event.type === "done" || event.type === "error") {
        terminal = true;
      }
      try {
        options.onEvent?.(event);
      } catch (error) {
        process.stderr.write(
          `[agent] onEvent handler failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    },
    log(message: string): void {
      if (verbose) {
        process.stderr.write(`[agent] ${harness.name} stream: ${message}\n`);
      }
    },
  };
  const parser = harness.createStreamParser(sink);
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const handleLine = (raw: string): void => {
    const line = raw.trim();
    if (!line) {
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      sink.log(`ignored non-JSON line: ${line.slice(0, 200)}`);
      return;
    }
    parser.line(value);
  };

  const drain = (): void => {
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      handleLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  };

  return {
    write(chunk: Buffer | string): void {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      drain();
    },
    finish(exitCode: number, stderr?: string): void {
      buffer += decoder.end();
      drain();
      handleLine(buffer);
      buffer = "";
      parser.end?.();
      if (!terminal) {
        const detail = lastLine(stderr);
        sink.emit({
          type: "error",
          message:
            `${harness.displayName} exited with code ${exitCode} before finishing` +
            (detail ? `: ${detail}` : ""),
        });
      }
    },
  };
}
