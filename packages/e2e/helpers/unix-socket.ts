/**
 * Skip condition for tests that need a Unix socket listener.
 *
 * Supervisor turns reach their plan tools through the MCP bridge
 * (`packages/code/src/lib/mcp/bridge.ts`), which listens on a Unix socket.
 * Some agent sandboxes refuse that, and the tests would then time out waiting
 * for a turn that cannot start.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Listens on a socket path and stops again; rejects when it cannot listen. */
type SocketListener = (socketPath: string) => Promise<void>;

export interface UnixSocketProbeOptions {
  /** Replaces the real listener (for tests); its result is never cached. */
  listen?: SocketListener;
  /** Throw on a refusal instead of returning a skip reason. Default: on in CI. */
  required?: boolean;
}

function listenOnce(socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(socketPath, () => server.close(() => resolve()));
  });
}

/** The error code of a refused listener; undefined when it works or fails otherwise. */
async function probeRefusal(listen: SocketListener): Promise<string | undefined> {
  // Same place and name length as the bridge's own socket directory.
  const dir = mkdtempSync(join(tmpdir(), "dvi-e2e-"));
  try {
    await listen(join(dir, "mcp.sock"));
    return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Anything else is not a sandbox refusal: let the tests run and fail on it.
    return code === "EPERM" || code === "EACCES" ? code : undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The real probe, run at most once per process. */
let hostRefusal: Promise<string | undefined> | undefined;

/** CI and the release gate (GitHub Actions) set `CI`; turbo passes it through. */
function runsInCi(): boolean {
  const ci = process.env.CI;
  return ci === "true" || ci === "1";
}

/**
 * Why tests that need a Unix socket must skip here, or undefined when they can
 * run. Gate only the tests that need a socket, not their whole file.
 *
 * @throws When sockets are refused where they are required (in CI), so
 *   the coverage cannot disappear behind a skip.
 */
export async function unixSocketSkipReason(
  options: UnixSocketProbeOptions = {},
): Promise<string | undefined> {
  const code = await (options.listen
    ? probeRefusal(options.listen)
    : (hostRefusal ??= probeRefusal(listenOnce)));
  if (code === undefined) return undefined;
  const reason =
    `this environment refuses Unix sockets (listen ${code}), as some agent sandboxes do; ` +
    "run this file outside the sandbox";
  if (options.required ?? runsInCi()) {
    throw new Error(`Unix sockets are required in CI, but ${reason}`);
  }
  return reason;
}
