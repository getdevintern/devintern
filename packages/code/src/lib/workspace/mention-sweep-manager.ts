import type { WorkerReloadRegistry } from "./worker-runtime";

/** A sweep the mention-sweep manager can start, stop, and re-pace. */
interface ManagedSweep {
  start(): Promise<void>;
  stop(): void;
  updateInterval(intervalSeconds: number): void;
}

/**
 * One map-managed mention sweep per GitHub repo: each follows `poll_interval`,
 * and every accepted reload attaches sweeps for newly added repos and stops
 * the ones for removed repos.
 *
 * @returns The sweeps for the startup repos (started with the other
 *   acquirers) and the slugs currently served
 */
export function manageMentionSweeps<S extends ManagedSweep>(
  runtime: WorkerReloadRegistry | undefined,
  wantedSlugs: () => string[],
  create: (slug: string) => S,
): { initial: S[]; repos(): string[] } {
  const sweeps = new Map<string, { sweep: S; unsubscribe: () => void }>();
  const track = (slug: string): S => {
    const sweep = create(slug);
    const unsubscribe =
      runtime?.onPollIntervalChange((seconds) => sweep.updateInterval(seconds)) ?? (() => {});
    sweeps.set(slug, { sweep, unsubscribe });
    return sweep;
  };
  const initial = wantedSlugs().map(track);
  runtime?.onConfigApplied(() => {
    const wanted = new Set(wantedSlugs());
    for (const [slug, { sweep, unsubscribe }] of sweeps) {
      if (!wanted.has(slug)) {
        unsubscribe();
        sweep.stop();
        sweeps.delete(slug);
        console.log(`🧹 [config] stopped @mention sweep for removed repo ${slug}`);
      }
    }
    for (const slug of wanted) {
      if (!sweeps.has(slug)) {
        void track(slug).start();
        console.log(`➕ [config] watching @mentions on newly added repo ${slug}`);
      }
    }
  });
  return { initial, repos: () => [...sweeps.keys()].sort() };
}
