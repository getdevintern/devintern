/**
 * One running assistant reply: the in-memory buffer of emitted SSE frames
 * (replayed to a reconnecting client), the live subscribers, and the
 * message builder whose result is saved when the turn ends.
 */

import type { AgentHarness } from "@devintern/agent-harness";

import type { RunningAssistantTurn } from "./harness-turn";
import {
  AgentEventAdapter,
  DONE_FRAME,
  encodeChunk,
  UI_MESSAGE_STREAM_HEADERS,
  UIMessageBuilder,
} from "./ui-stream";
import type { ToolPartMapper } from "./ui-stream";
import type { MappedProposalPart } from "./proposal-parts";
import type { UIMessageChunk } from "./ui-message";

type Subscriber = (frame: string | null) => void;

/**
 * SSE comment sent while the agent is silent. Bun.serve closes a connection
 * idle for 10 seconds, and an agent can think for longer than that.
 */
const KEEPALIVE_FRAME = ": keepalive\n\n";
const KEEPALIVE_MS = 5_000;

/** State of one reply while it runs. */
export class ActiveTurn {
  readonly adapter: AgentEventAdapter<MappedProposalPart>;
  readonly builder: UIMessageBuilder;
  /** Process handle once the harness has started. */
  running: RunningAssistantTurn | null = null;
  /** Set by a stop or shutdown; later events are ignored. */
  stopped = false;
  private readonly frames: string[] = [];
  private readonly subscribers = new Set<Subscriber>();
  private ended = false;

  constructor(
    readonly id: string,
    readonly chatId: string,
    readonly messageId: string,
    readonly harness: AgentHarness,
    mapper?: ToolPartMapper<MappedProposalPart>,
  ) {
    this.adapter = new AgentEventAdapter(mapper);
    this.builder = new UIMessageBuilder(messageId);
  }

  /** Whether the reply has ended (its frames end with `[DONE]`). */
  get isEnded(): boolean {
    return this.ended;
  }

  /** Emit chunks to the buffer, the message builder and every live subscriber. */
  emit(chunks: readonly UIMessageChunk[]): void {
    if (this.ended) return;
    for (const chunk of chunks) {
      this.builder.add(chunk);
      const frame = encodeChunk(chunk);
      this.frames.push(frame);
      for (const subscriber of this.subscribers) subscriber(frame);
    }
  }

  /** End the stream: send `[DONE]`, close subscribers, drop the buffer. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const subscriber of this.subscribers) {
      subscriber(DONE_FRAME);
      subscriber(null);
    }
    this.subscribers.clear();
    this.frames.length = 0;
  }

  /**
   * SSE response that replays every frame emitted so far, then follows live
   * frames until the turn ends. A client that disconnects only unsubscribes;
   * the turn keeps running.
   */
  response(): Response {
    const encoder = new TextEncoder();
    let subscriber: Subscriber | null = null;
    let keepalive: ReturnType<typeof setInterval> | undefined;
    const detach = (): void => {
      clearInterval(keepalive);
      if (subscriber) this.subscribers.delete(subscriber);
    };
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const frame of this.frames) controller.enqueue(encoder.encode(frame));
        if (this.ended) {
          controller.enqueue(encoder.encode(DONE_FRAME));
          controller.close();
          return;
        }
        subscriber = (frame) => {
          try {
            if (frame === null) {
              clearInterval(keepalive);
              controller.close();
            } else {
              controller.enqueue(encoder.encode(frame));
            }
          } catch {
            // The client went away between frames.
            detach();
          }
        };
        this.subscribers.add(subscriber);
        keepalive = setInterval(() => subscriber?.(KEEPALIVE_FRAME), KEEPALIVE_MS);
        keepalive.unref?.();
      },
      cancel: detach,
    });
    return new Response(body, { headers: UI_MESSAGE_STREAM_HEADERS });
  }
}

/** A complete stream for a refused turn: an error part, no harness started. */
export function refusalResponse(messageId: string, errorText: string): Response {
  const adapter = new AgentEventAdapter();
  const frames = [...adapter.start(messageId), ...adapter.fail(errorText)].map(encodeChunk);
  return new Response(frames.join("") + DONE_FRAME, { headers: UI_MESSAGE_STREAM_HEADERS });
}
