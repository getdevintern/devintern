/** The Unix socket probe that gates tests needing the MCP bridge. */

import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { unixSocketSkipReason } from "../../helpers/unix-socket";

/** A listener that leaves a file at the socket path, then fails with `code` if given. */
function fakeListener(code?: string) {
  const paths: string[] = [];
  const listen = async (socketPath: string): Promise<void> => {
    paths.push(socketPath);
    writeFileSync(socketPath, "");
    if (code) throw Object.assign(new Error(`listen ${code}`), { code });
  };
  return { listen, paths };
}

function expectCleanedUp(paths: string[]): void {
  expect(paths).toHaveLength(1);
  expect(existsSync(dirname(paths[0]!))).toBe(false);
}

test("tests run where a Unix socket can listen, required or not", async () => {
  for (const required of [false, true]) {
    const { listen, paths } = fakeListener();
    expect(await unixSocketSkipReason({ listen, required })).toBeUndefined();
    expectCleanedUp(paths);
  }
});

test.each(["EPERM", "EACCES"])("a %s refusal skips and says what to do", async (code) => {
  const { listen, paths } = fakeListener(code);
  const reason = await unixSocketSkipReason({ listen, required: false });
  expect(reason).toContain(`refuses Unix sockets (listen ${code})`);
  expect(reason).toContain("run this file outside the sandbox");
  expectCleanedUp(paths);
});

test("another error does not skip, required or not", async () => {
  for (const required of [false, true]) {
    const { listen, paths } = fakeListener("EADDRINUSE");
    expect(await unixSocketSkipReason({ listen, required })).toBeUndefined();
    expectCleanedUp(paths);
  }
});

test("a refusal fails where sockets are required", async () => {
  const { listen, paths } = fakeListener("EPERM");
  await expect(unixSocketSkipReason({ listen, required: true })).rejects.toThrow(
    "Unix sockets are required in CI, but this environment refuses Unix sockets (listen EPERM)",
  );
  expectCleanedUp(paths);
});

test("CI turns required mode on by default", async () => {
  const previous = process.env.CI;
  const { listen } = fakeListener("EPERM");
  try {
    process.env.CI = "true";
    await expect(unixSocketSkipReason({ listen })).rejects.toThrow("required in CI");
    delete process.env.CI;
    expect(await unixSocketSkipReason({ listen })).toContain("listen EPERM");
  } finally {
    if (previous === undefined) delete process.env.CI;
    else process.env.CI = previous;
  }
});
