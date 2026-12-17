/**
 * `afterEach`/`afterAll` registration for hooks that stop a worker or dispose a
 * fixture.
 *
 * Bun gives a hook 5 seconds by default, and a test's own timeout does not
 * apply to it. Stopping a worker can legitimately take much longer on a loaded
 * machine, so these hooks get a budget derived from the worker's stop budget.
 */

import { afterAll, afterEach } from "bun:test";
import { WORKER_STOP_WORST_CASE_MS } from "./worker";

/**
 * How long one cleanup hook may take: two worst-case worker stops in sequence,
 * plus room for fakes, `ps` and removing temporary directories.
 */
export const CLEANUP_HOOK_DEADLINE_MS = 2 * WORKER_STOP_WORST_CASE_MS + 15_000;

/** Bun's own hook timeout sits past the deadline, so ours reports first. */
const BUN_TIMEOUT_MARGIN_MS = 10_000;

type Cleanup = () => unknown;

function bounded(cleanup: Cleanup, deadlineMs: number): () => Promise<void> {
  // [0] message, [1] this function, [2] the exported helper, [3] the test file.
  const site = new Error().stack?.split("\n")[3]?.trim() ?? "unknown location";
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `Cleanup hook did not finish within ${deadlineMs}ms (registered ${site}). ` +
              "A worker, server or fixture is not shutting down; check for processes it left behind.",
          ),
        );
      }, deadlineMs);
    });
    try {
      await Promise.race([cleanup(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
}

/** `afterEach` for cleanup that stops a worker or disposes a fixture. */
export function afterEachCleanup(cleanup: Cleanup, deadlineMs = CLEANUP_HOOK_DEADLINE_MS): void {
  afterEach(bounded(cleanup, deadlineMs), deadlineMs + BUN_TIMEOUT_MARGIN_MS);
}

/** `afterAll` for cleanup that stops a worker or disposes a fixture. */
export function afterAllCleanup(cleanup: Cleanup, deadlineMs = CLEANUP_HOOK_DEADLINE_MS): void {
  afterAll(bounded(cleanup, deadlineMs), deadlineMs + BUN_TIMEOUT_MARGIN_MS);
}
