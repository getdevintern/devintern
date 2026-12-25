/**
 * `spawnAgent` gives each run its own `TMPDIR`, but the shared temp directory
 * stays writable, so this rule keeps runs out of each other's files there. Sent on every run: keep it short.
 */
export const SCRATCH_DIR_NOTE =
  'Other tasks run on this machine at the same time. Create one private directory with `mktemp -d "${TMPDIR:-/tmp}/devintern-scratch.XXXXXX"` and put every log, script and scratch file there, never under a fixed file name directly in the temp directory. Delete only that directory when done, never a temp directory you did not create.';
