/**
 * Concurrent runs share one temp directory, so a generic log name there can be
 * overwritten by another task mid-run. Sent on every run: keep it short.
 */
export const SCRATCH_DIR_NOTE =
  'Other tasks share the temp directory. Create one private directory with `mktemp -d "${TMPDIR:-/tmp}/devintern-scratch.XXXXXX"` and put every log, script and scratch file there, never under a fixed file name directly in the temp directory. Delete only that directory when done.';
