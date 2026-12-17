/**
 * Process stdout/stderr writes that survive `process.exit`.
 *
 * When stdout is a pipe, `process.stdout.write` is asynchronous: Bun hands the
 * kernel one pipe buffer (64-128 KiB) and queues the rest. A synchronous
 * `process.exit()` right after the write drops whatever is still queued, so a
 * large `--json` document piped into `jq` arrives truncated. Files and TTYs are
 * written synchronously, and so is `console.log`, so only direct stream writes
 * are affected.
 *
 * {@link writeStdout} / {@link writeStderr} remember each write until its
 * callback fires, and {@link exitAfterFlush} waits for them before exiting. An
 * empty `write("", cb)` cannot stand in for this: Bun calls its callback before
 * earlier queued chunks reach the pipe.
 */

const pendingWrites = new Set<Promise<void>>();

function trackedWrite(stream: NodeJS.WriteStream, text: string): void {
  if (text.length === 0) return;
  const done = new Promise<void>((resolve) => {
    // The callback also fires on error (EPIPE when the reader went away), so
    // the exit never waits on a write that cannot complete.
    stream.write(text, () => resolve());
  });
  pendingWrites.add(done);
  void done.then(() => pendingWrites.delete(done));
}

/** Write `text` to stdout; {@link exitAfterFlush} waits for it to reach the fd. */
export function writeStdout(text: string): void {
  trackedWrite(process.stdout, text);
}

/** Write `text` to stderr; {@link exitAfterFlush} waits for it to reach the fd. */
export function writeStderr(text: string): void {
  trackedWrite(process.stderr, text);
}

/**
 * Route the given console methods to stderr, for a command whose stdout carries
 * only machine-readable output (`--json`, MCP).
 *
 * `console.error` is bound now, not looked up per call: code that later replaces
 * `console.error` with a writer ending up back in `console.log` (`worker connect
 * --json` run from `worker login --json`) would otherwise recurse forever.
 */
export function redirectConsoleToStderr(
  methods: readonly ("log" | "info" | "warn" | "debug")[],
): void {
  const error = console.error.bind(console);
  const toStderr = (...parts: unknown[]): void => error(...parts);
  for (const method of methods) console[method] = toStderr;
}

/** Resolve once every {@link writeStdout} / {@link writeStderr} write so far has been flushed. */
export async function flushStdio(): Promise<void> {
  while (pendingWrites.size > 0) await Promise.all(pendingWrites);
}

/** Flush tracked stdout/stderr writes, then `process.exit(code)`. */
export async function exitAfterFlush(code: number): Promise<never> {
  await flushStdio();
  process.exit(code);
}
