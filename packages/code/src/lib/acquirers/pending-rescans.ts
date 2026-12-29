/**
 * Durable pending re-admissions of one task-polling source: tasks that matched
 * the query but were left unclaimed (edited mid-run, deferred, or held), keyed
 * to the newest unclaimed `(key, stamp)` id.
 *
 * The cursor advances past such a change so ticks do not re-query the tracker
 * while a run is still going; the map is written through to `worker_meta` so a
 * crash before the run settles still replays the re-admission on restart.
 */

import type { WorkerState } from "../state/worker-state";

/** Runs a bookkeeping operation, degrading a failure to `fallback`. */
type BookkeepingGuard = <T>(operation: () => T, fallback: T) => T;

/** Parse a persisted `[key, externalId]` list, ignoring anything malformed. */
function parsePendingRescans(raw: string | null): Array<[string, string]> {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const result: Array<[string, string]> = [];
  for (const entry of parsed as unknown[]) {
    if (!Array.isArray(entry)) continue;
    const [key, externalId] = entry as unknown[];
    if (typeof key === "string" && typeof externalId === "string") {
      result.push([key, externalId]);
    }
  }
  return result;
}

/** The pending re-admissions of one source, persisted on every change. */
export class PendingRescans {
  private readonly stamps = new Map<string, string>();
  /** `worker_meta` key holding this source's entries. */
  private readonly metaKey: string;

  constructor(
    source: string,
    private readonly workerState: WorkerState,
    private readonly guard: BookkeepingGuard,
  ) {
    this.metaKey = `task-poll:pending-rescans:${source}`;
  }

  get size(): number {
    return this.stamps.size;
  }

  keys(): string[] {
    return [...this.stamps.keys()];
  }

  /**
   * Merge persisted entries into the in-memory map. Runs at the start of every
   * tick: a restart loses the map but not the advanced cursor, so without this
   * an edit that landed while a run was in flight would be silently dropped.
   */
  load(): void {
    const raw = this.guard(() => this.workerState.getMeta(this.metaKey), null);
    for (const [key, externalId] of parsePendingRescans(raw)) {
      if (!this.stamps.has(key)) this.stamps.set(key, externalId);
    }
  }

  /** Remember one unclaimed stamp and persist it for replay after a restart. */
  remember(key: string, externalId: string): void {
    this.stamps.set(key, externalId);
    this.persist();
  }

  /** Drop a pending re-admission and persist the removal. */
  forget(key: string): void {
    if (!this.stamps.delete(key)) return;
    this.persist();
  }

  /** Drop every entry `keep` rejects, persisting once if any was dropped. */
  prune(keep: (key: string) => boolean): void {
    let dropped = false;
    for (const key of this.keys()) {
      if (keep(key)) continue;
      this.stamps.delete(key);
      dropped = true;
    }
    if (dropped) this.persist();
  }

  /** Write the whole map through to `worker_meta`; failures degrade to a warning. */
  private persist(): void {
    const serialized = JSON.stringify([...this.stamps.entries()]);
    this.guard(() => this.workerState.setMeta(this.metaKey, serialized), undefined);
  }
}
