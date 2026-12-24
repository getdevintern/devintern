import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";

/** Longest wait for the result pipe after exit: a leftover process can hold it open. */
const RESULT_DRAIN_MS = 2_000;

/**
 * Track the fd 3 result pipe of a spawned child. Call right after `spawn`, then
 * await the returned function once the child closed and before parsing the
 * result: Bun emits `close` without waiting for extra stdio pipes.
 */
export function trackResultPipe(child: ChildProcess): () => Promise<void> {
  const pipe = child.stdio[3] as Readable | null | undefined;
  if (!pipe) return () => Promise.resolve();
  const closed = new Promise<void>((resolve) => {
    pipe.once("close", () => resolve());
  });
  return async () => {
    const giveUp = setTimeout(() => pipe.destroy(), RESULT_DRAIN_MS);
    await closed;
    clearTimeout(giveUp);
  };
}
