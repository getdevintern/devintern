/** Read `CI_FIX_MAX_ATTEMPTS`, falling back when unset or invalid. */
export function parseMaxAttemptsFromEnv(fallback: number): number {
  const parsed = parseInt(process.env.CI_FIX_MAX_ATTEMPTS || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
