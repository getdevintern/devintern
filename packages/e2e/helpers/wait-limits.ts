/**
 * Limit for one observable step of a daemon test (startup, a log line, a
 * queue or run record). Sized for a machine running several suites at once;
 * an idle machine never comes near it, and a broken product still fails here.
 */
export const LOADED_WAIT_MS = 90_000;
