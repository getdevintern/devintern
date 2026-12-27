/**
 * Port selection for servers under test (a CLI child that binds later).
 *
 * Asking the OS for port 0 and closing the listener is racy under
 * `bun test --parallel`: until the child binds it, any other port-0 listener
 * (a fake forge in another test process) can be handed the same port. The child
 * then fails to bind and the fixture's health polls reach the foreign server.
 *
 * So ports come from a block below every default ephemeral range (Linux starts
 * at 32768, macOS and Windows at 49152), which port-0 listeners never receive.
 * Processes that pick from that block coordinate through a guard listener on
 * `port + SERVER_PORTS.count`, held until the process exits: the kernel refuses
 * a second bind and releases it on exit, so there are no stale lock files.
 */

export interface PortRange {
  first: number;
  count: number;
}

/** Ports handed to servers under test; their guards take the next `count` ports. */
export const SERVER_PORTS: PortRange = { first: 20_000, count: 6_000 };

type Listener = ReturnType<typeof Bun.serve>;

/** Reservations of this process, referenced so they stay bound. */
const guards: Listener[] = [];

function listen(hostname: string, port: number): Listener {
  return Bun.serve({ hostname, port, fetch: () => new Response(null, { status: 503 }) });
}

/** Take the cross-process reservation for `port`, then check nothing is listening on it. */
function tryReserve(hostname: string, port: number): boolean {
  let guard: Listener | undefined;
  try {
    guard = listen("127.0.0.1", port + SERVER_PORTS.count);
    listen(hostname, port).stop(true);
  } catch {
    guard?.stop(true);
    return false;
  }
  guard.unref();
  guards.push(guard);
  return true;
}

/** {@link freePort} for callers that cannot await, such as a fixture constructor. */
export function freePortSync(hostname = "127.0.0.1", range: PortRange = SERVER_PORTS): number {
  // A random start keeps parallel processes from contending for the same ports.
  const start = Math.floor(Math.random() * range.count);
  for (let step = 0; step < range.count; step++) {
    const port = range.first + ((start + step) % range.count);
    if (tryReserve(hostname, port)) return port;
  }
  throw new Error(
    `no free port for ${hostname} in ${range.first}-${range.first + range.count - 1}`,
  );
}

/**
 * Reserve a free port on a loopback host for a server under test. The same port
 * is never returned twice while this process lives. `range` narrows the choice
 * within {@link SERVER_PORTS}.
 */
export async function freePort(hostname?: string, range?: PortRange): Promise<number> {
  return freePortSync(hostname, range);
}
