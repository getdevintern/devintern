import type { CiAggregateState, CiFailure } from "../code-host/ci-provider";

/** Last observation of one CI stream, stored as its cursor value. */
export interface CachedCiSnapshot {
  sha: string;
  state: CiAggregateState;
  failures: CiFailure[];
}

/** Parse a stored snapshot; `null` for a missing, foreign, or malformed value. */
export function parseSnapshot(value?: string): CachedCiSnapshot | null {
  if (!value?.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(value) as CachedCiSnapshot;
    return parsed && typeof parsed.sha === "string" && Array.isArray(parsed.failures)
      ? parsed
      : null;
  } catch {
    return null;
  }
}
