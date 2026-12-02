/**
 * Pure helpers behind `RunStore.getStats` (week bucketing, medians).
 */

/** ISO date (UTC) of the Monday starting the week that contains `epochMs`. */
export function weekStartIso(epochMs: number): string {
  const date = new Date(epochMs);
  // getUTCDay(): 0 = Sunday; shift so Monday starts the week.
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  const monday = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - daysSinceMonday),
  );
  return monday.toISOString().slice(0, 10);
}

/** Median of a numeric list, or null when empty. */
export function median(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
