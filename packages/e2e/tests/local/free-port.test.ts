/**
 * `freePort` must not hand out a port that a parallel test process can take
 * before the server under test binds it.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { freePort, SERVER_PORTS } from "../../helpers/free-port";

const helperPath = join(import.meta.dir, "../../helpers/free-port.ts");

/** First port the OS gives to port-0 listeners. */
function ephemeralFloor(): number {
  const linuxRange = "/proc/sys/net/ipv4/ip_local_port_range";
  if (!existsSync(linuxRange)) return 49_152;
  return Number(readFileSync(linuxRange, "utf8").trim().split(/\s+/)[0]);
}

/** Reserve exactly `port` from another process, which exits afterwards. */
async function reserveElsewhere(port: number): Promise<{ exitCode: number; output: string }> {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { freePort } = await import(${JSON.stringify(helperPath)});
       console.log(await freePort("127.0.0.1", { first: ${port}, count: 1 }));`,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, output: `${stdout}${stderr}` };
}

test("ports for servers under test are never given to port-0 listeners", async () => {
  const port = await freePort();
  expect(port).toBeGreaterThanOrEqual(SERVER_PORTS.first);
  // The guard block sits above the server block and must be out of reach too.
  expect(SERVER_PORTS.first + 2 * SERVER_PORTS.count).toBeLessThanOrEqual(ephemeralFloor());
});

test("a port stays reserved against other processes until its owner exits", async () => {
  const port = await freePort();
  const whileHeld = await reserveElsewhere(port);
  expect(whileHeld.exitCode, whileHeld.output).not.toBe(0);
  expect(whileHeld.output).toContain("no free port");
  await expect(freePort("127.0.0.1", { first: port, count: 1 })).rejects.toThrow("no free port");

  // Nothing ever listened on `port` itself, so only the owner's exit frees it.
  let released: number | undefined;
  for (let attempt = 0; released === undefined; attempt++) {
    const candidate = SERVER_PORTS.first + attempt;
    if ((await reserveElsewhere(candidate)).exitCode === 0) released = candidate;
  }
  expect(await freePort("127.0.0.1", { first: released, count: 1 })).toBe(released);
});

test("a port that already has a listener is skipped", async () => {
  let occupied: ReturnType<typeof Bun.serve> | undefined;
  for (let port = SERVER_PORTS.first; occupied === undefined; port++) {
    try {
      occupied = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("busy") });
    } catch {
      // Taken by someone else; try the next one.
    }
  }
  try {
    await expect(freePort("127.0.0.1", { first: occupied.port!, count: 1 })).rejects.toThrow(
      "no free port",
    );
  } finally {
    occupied.stop(true);
  }
});
