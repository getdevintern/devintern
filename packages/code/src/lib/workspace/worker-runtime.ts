/**
 * Worker runtime registry: the one place a fleet worker component subscribes
 * to live config reloads and to shutdown.
 *
 * Components built by the workspace worker read the live `config` (reloads
 * mutate it in place), register a cadence listener with
 * {@link WorkerReloadRegistry.onPollIntervalChange}, a reconcile step with
 * {@link WorkerReloadRegistry.onConfigApplied}, and release what they opened
 * with {@link WorkerRuntime.onStop}. A value captured at construction instead
 * silently stops following reloads, so prefer a closure over `config` or a
 * listener here.
 */

import type { WorkspaceConfig } from "./config";

/** Reload subscriptions a worker component needs (no shutdown access). */
export interface WorkerReloadRegistry {
  /** Current `[defaults].poll_interval`, in seconds (follows reloads). */
  pollIntervalSeconds(): number;
  /**
   * Call `listener` with the new interval whenever a reload changes
   * `[defaults].poll_interval`.
   *
   * @returns Unsubscribe function (for components stopped while the worker runs)
   */
  onPollIntervalChange(listener: (seconds: number) => void): () => void;
  /** Call `listener` after each accepted reload, once the live config is updated. */
  onConfigApplied(listener: (config: WorkspaceConfig) => void): void;
}

/** Full registry handed to the worker composition root. */
export interface WorkerRuntime extends WorkerReloadRegistry {
  /**
   * Register a stop hook. Hooks run once, in reverse registration order, when
   * the worker shuts down; a hook that throws is logged and the rest still run.
   *
   * @param name - Short label used in the failure warning
   */
  onStop(name: string, hook: () => void | Promise<void>): void;
  /** Apply an accepted reload: poll-interval listeners first, then config listeners. */
  applyConfig(updated: WorkspaceConfig): void;
  /** Run every stop hook once (later calls are no-ops). */
  stop(): Promise<void>;
}

/**
 * Create the registry for one worker process.
 *
 * @param config - Live workspace config (reloads mutate it in place)
 */
export function createWorkerRuntime(config: WorkspaceConfig): WorkerRuntime {
  let pollIntervalSeconds = config.defaults.pollIntervalSeconds;
  const intervalListeners = new Set<(seconds: number) => void>();
  const configListeners: Array<(config: WorkspaceConfig) => void> = [];
  const stopHooks: Array<{ name: string; hook: () => void | Promise<void> }> = [];
  let stopping: Promise<void> | null = null;

  const runStopHooks = async (): Promise<void> => {
    while (stopHooks.length > 0) {
      const { name, hook } = stopHooks.pop()!;
      try {
        await hook();
      } catch (error) {
        console.warn(`⚠️  Failed to stop ${name}: ${(error as Error).message}`);
      }
    }
  };

  return {
    pollIntervalSeconds: () => pollIntervalSeconds,
    onPollIntervalChange(listener) {
      intervalListeners.add(listener);
      return () => {
        intervalListeners.delete(listener);
      };
    },
    onConfigApplied(listener) {
      configListeners.push(listener);
    },
    onStop(name, hook) {
      stopHooks.push({ name, hook });
    },
    applyConfig(updated) {
      if (updated.defaults.pollIntervalSeconds !== pollIntervalSeconds) {
        pollIntervalSeconds = updated.defaults.pollIntervalSeconds;
        console.log(`⏱️  [config] Poll interval is now ${pollIntervalSeconds}s`);
        for (const listener of Array.from(intervalListeners)) listener(pollIntervalSeconds);
      }
      for (const listener of configListeners.slice()) listener(updated);
    },
    stop() {
      stopping ??= runStopHooks();
      return stopping;
    },
  };
}
