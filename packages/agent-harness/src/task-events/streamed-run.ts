/**
 * Typed events of a run whose stdout is already an event stream
 * ({@link AgentRunOptions.streamEvents}), for usage-limit classification.
 *
 * Task runs get theirs from `spawnAgent`, which turns the output back into
 * plain text. A streamed run keeps its raw output for its own event parser, so
 * this reads a copy of it through the same decoders.
 */

import { StringDecoder } from "string_decoder";
import { asObject, asString } from "../json-fields.js";
import type {
  AgentLimitEvent,
  AgentTaskEvents,
  SessionLogObserver,
  TaskEventContext,
  TaskEventDecoder,
} from "../limit-types.js";
import type { AgentHarness, AgentStreamEvent, AgentStreamLineParser } from "../types.js";
import { StdoutRouter, tail } from "./decode-child.js";

type StreamedHarness = Pick<AgentHarness, "taskEvents" | "createStreamParser">;

/** Collects the typed events of one streamed run from its raw output. */
export interface StreamedRunEvents {
  stdout(chunk: Buffer): void;
  stderr(chunk: Buffer): void;
  /** Call once the process has closed. Undefined when the CLI emitted no events. */
  finish(): AgentTaskEvents | undefined;
}

/**
 * Decoder of a CLI whose typed events are in its session log. The stream names
 * the session; how the turn ended is read from the log, which has the error
 * code and the quota windows, or from the stream when the log says nothing.
 */
class SessionStreamDecoder implements TaskEventDecoder {
  private readonly streamed: AgentLimitEvent[] = [];
  private readonly parser: AgentStreamLineParser | undefined;

  constructor(
    harness: StreamedHarness,
    private readonly observer: SessionLogObserver | undefined,
  ) {
    this.parser = harness.createStreamParser?.({
      emit: (event) => this.onStreamEvent(event),
      log: () => {},
    });
  }

  event(value: unknown): boolean {
    if (!this.parser || !asString(asObject(value)?.type)) return false;
    this.parser.line(value);
    return true;
  }

  private onStreamEvent(event: AgentStreamEvent): void {
    if (event.type === "session") this.observer?.session?.(event.sessionId);
    else if (event.type === "done") this.streamed.push({ type: "turn-succeeded" });
    else if (event.type === "error") {
      this.streamed.push({ type: "turn-failed", message: event.message });
    }
  }

  /** Does not end the parser: it would report a recovered error notice as the turn's failure. */
  end(): void {}

  limitEvents(): readonly AgentLimitEvent[] {
    const logged = this.observer?.read()?.events ?? [];
    return logged.length > 0 ? logged : this.streamed;
  }

  quota(): undefined {}

  usage(): undefined {}
}

/**
 * Collect the typed events of a streamed run. Create it before the process
 * starts: a resumed session's log also holds earlier turns.
 *
 * @param harness - Harness whose event output is read
 * @param context - Arguments, directory and environment the CLI runs with
 */
export function collectStreamedRunEvents(
  harness: StreamedHarness,
  context: TaskEventContext,
): StreamedRunEvents {
  const support = harness.taskEvents;
  const decoder =
    support?.source === "stdout"
      ? support.createDecoder({ stdout() {}, stderr() {} }, context)
      : new SessionStreamDecoder(harness, support?.createObserver(context));
  const router = new StdoutRouter(decoder, () => {});
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let rawStderr = "";
  return {
    stdout: (chunk) => router.push(stdoutDecoder.write(chunk)),
    stderr: (chunk) => {
      rawStderr = tail(rawStderr, stderrDecoder.write(chunk));
    },
    finish: () => {
      router.push(stdoutDecoder.end());
      router.flush();
      decoder.end();
      rawStderr = tail(rawStderr, stderrDecoder.end());
      if (router.eventCount === 0) return undefined;
      return { events: decoder.limitEvents(), rawStdout: router.raw, rawStderr };
    },
  };
}
