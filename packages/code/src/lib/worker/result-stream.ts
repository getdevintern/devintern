/**
 * A child's `close` event can fire before the parent has read everything from
 * an extra stdio pipe (seen with Bun and the fd-3 result record), so parsing
 * the record on `close` alone can lose it.
 */
import type { EventEmitter } from "events";

/** How long a closed child's result stream may take to end. */
const RESULT_STREAM_GRACE_MS = 1_500;

type Emitter = Pick<EventEmitter, "on">;

/**
 * Observe a child's `close`, then continue once its result stream has ended
 * too. Call right after spawn, so a stream that ends first is not missed.
 *
 * @param child - The spawned process.
 * @param stream - Its result pipe; absent when there is none to wait for.
 * @param onClose - Runs on `close` itself, for state that must be fixed at
 *   exit. The function it returns runs once the stream has ended, failed or
 *   closed, or after `graceMs` (a surviving grandchild can hold the pipe open).
 * @param graceMs - Bound on the wait for the stream.
 */
export function onChildClose(
  child: Emitter,
  stream: Emitter | null | undefined,
  onClose: (code: number | null, signal: NodeJS.Signals | null) => () => void,
  graceMs: number = RESULT_STREAM_GRACE_MS,
): void {
  let streamDone = !stream;
  let pending: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = (): void => {
    const next = pending;
    pending = undefined;
    if (timer) clearTimeout(timer);
    next?.();
  };
  const done = (): void => {
    streamDone = true;
    run();
  };
  for (const event of ["end", "close", "error"]) stream?.on(event, done);
  child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
    pending = onClose(code, signal);
    if (streamDone) run();
    else timer = setTimeout(run, graceMs);
  });
}
