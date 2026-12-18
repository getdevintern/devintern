import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  findDashboardPortHolder,
  listeningSocketInodes,
  parseLsofHolder,
  resolvePortHolder,
} from "../src/lib/observability/dashboard-port-holder";

const TCP_HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

function tcpRow(options: { local: string; state: string; inode: string; sl?: number }): string {
  return [
    `   ${options.sl ?? 0}:`,
    options.local,
    "00000000:0000",
    options.state,
    "00000000:00000000",
    "00:00000000",
    "00000000",
    "1000",
    "0",
    options.inode,
    "1 0000000000000000 100 0 0 10 0",
  ].join(" ");
}

describe("parseLsofHolder", () => {
  test("parses pid and cleaned process name", () => {
    expect(parseLsofHolder("p1234\ncnginx\n")).toEqual({ pid: 1234, name: "nginx" });
    expect(parseLsofHolder("p7\nc  my\tproc\n")).toEqual({ pid: 7, name: "my proc" });
  });

  test("returns the first complete process record", () => {
    expect(parseLsofHolder("p1\ncfirst\np2\ncsecond\n")).toEqual({ pid: 1, name: "first" });
  });

  test("returns null for empty output or malformed pid", () => {
    expect(parseLsofHolder("")).toBeNull();
    expect(parseLsofHolder("\n\n")).toBeNull();
    expect(parseLsofHolder("pfoo\ncname\n")).toBeNull();
    expect(parseLsofHolder("p0\ncname\n")).toBeNull();
  });

  test("falls back to unknown name when the name line is missing or empty", () => {
    expect(parseLsofHolder("p42\n")).toEqual({ pid: 42, name: "unknown" });
    expect(parseLsofHolder("p42\nc   \n")).toEqual({ pid: 42, name: "unknown" });
  });

  test("strips ESC sequences and other control characters from names", () => {
    const holder = parseLsofHolder(`p5\nc\u001b[31mred\u007f\u009bname\u0007\n`);
    expect(holder?.name).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(holder?.name).toContain("red");
  });

  test("truncates long process names to 80 characters", () => {
    const holder = parseLsofHolder(`p5\nc${"x".repeat(120)}\n`);
    expect(holder).toEqual({ pid: 5, name: "x".repeat(80) });
  });
});

describe("listeningSocketInodes", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function writeTable(content: string): string {
    dir = mkdtempSync(join(tmpdir(), "devintern-port-holder-"));
    const path = join(dir, "tcp");
    writeFileSync(path, content);
    return path;
  }

  test("returns the inode of a matching LISTEN socket", async () => {
    const path = writeTable(
      [
        TCP_HEADER,
        tcpRow({ local: "0100007F:1F90", state: "0A", inode: "111" }),
        tcpRow({ sl: 1, local: "0100007F:1F91", state: "0A", inode: "222" }),
      ].join("\n"),
    );
    expect(await listeningSocketInodes(path, "1F90")).toEqual(["111"]);
  });

  test("returns an empty list for a header-only table", async () => {
    const path = writeTable(`${TCP_HEADER}\n`);
    expect(await listeningSocketInodes(path, "1F90")).toEqual([]);
  });

  test("skips non-LISTEN states on the same port", async () => {
    const path = writeTable(
      [
        TCP_HEADER,
        tcpRow({ local: "0100007F:1F90", state: "01", inode: "111" }),
        tcpRow({ local: "0100007F:1F90", state: "06", inode: "222" }),
      ].join("\n"),
    );
    expect(await listeningSocketInodes(path, "1F90")).toEqual([]);
  });

  test("matches IPv6 tables with a 32-hex-digit local address", async () => {
    const path = writeTable(
      [
        TCP_HEADER,
        tcpRow({
          local: "00000000000000000000000001000000:1F90",
          state: "0A",
          inode: "333",
        }),
      ].join("\n"),
    );
    expect(await listeningSocketInodes(path, "1F90")).toEqual(["333"]);
  });

  test("skips zero, non-numeric, and truncated inode fields", async () => {
    const path = writeTable(
      [
        TCP_HEADER,
        tcpRow({ local: "0100007F:1F90", state: "0A", inode: "0" }),
        tcpRow({ local: "0100007F:1F90", state: "0A", inode: "abc" }),
        "   2: 0100007F:1F90 00000000:0000 0A 00000000:00000000",
        tcpRow({ local: "0100007F:1F90", state: "0A", inode: "444" }),
      ].join("\n"),
    );
    expect(await listeningSocketInodes(path, "1F90")).toEqual(["444"]);
  });

  test("returns an empty list when the table cannot be read", async () => {
    expect(await listeningSocketInodes("/nonexistent/proc-net-tcp", "1F90")).toEqual([]);
  });
});

describe("resolvePortHolder fallback order", () => {
  const holder = { pid: 99, name: "holder" };

  test("uses /proc result without calling lsof", async () => {
    let lsofCalls = 0;
    const result = await resolvePortHolder(9000, {
      platform: "linux",
      viaProc: async () => holder,
      viaLsof: async () => {
        lsofCalls++;
        return null;
      },
    });
    expect(result).toEqual(holder);
    expect(lsofCalls).toBe(0);
  });

  test("falls back to lsof when /proc finds nothing", async () => {
    const result = await resolvePortHolder(9000, {
      platform: "linux",
      viaProc: async () => null,
      viaLsof: async (port) => (port === 9000 ? holder : null),
    });
    expect(result).toEqual(holder);
  });

  test("falls back to lsof when /proc lookup throws", async () => {
    const result = await resolvePortHolder(9000, {
      platform: "linux",
      viaProc: async () => {
        throw new Error("proc unavailable");
      },
      viaLsof: async () => holder,
    });
    expect(result).toEqual(holder);
  });

  test("does not call lsof on win32 and returns null on lsof failure", async () => {
    let lsofCalls = 0;
    expect(
      await resolvePortHolder(9000, {
        platform: "win32",
        viaProc: async () => null,
        viaLsof: async () => {
          lsofCalls++;
          return holder;
        },
      }),
    ).toBeNull();
    expect(lsofCalls).toBe(0);

    expect(
      await resolvePortHolder(9000, {
        platform: "darwin",
        viaProc: async () => null,
        viaLsof: async () => {
          throw new Error("lsof missing");
        },
      }),
    ).toBeNull();
  });
});

describe("findDashboardPortHolder", () => {
  test.skipIf(process.platform !== "linux")(
    "finds the current process holding a real loopback port via /proc",
    async () => {
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response("ok"),
      });
      try {
        const port = server.port!;
        const holder = await findDashboardPortHolder(port);
        const expectedName = readFileSync(`/proc/${process.pid}/comm`, "utf8").trim();
        expect(holder).toEqual({ pid: process.pid, name: expectedName });
        expect(holder!.name.length).toBeGreaterThan(0);
        expect(holder!.name).not.toBe("unknown");
      } finally {
        server.stop(true);
      }
    },
  );
});

describe("runLookupCommand deadline", () => {
  test.skipIf(process.platform === "win32")(
    "a lookup child that ignores SIGTERM resolves null at the deadline",
    async () => {
      const { runLookupCommand } = await import("../src/lib/observability/dashboard-port-holder");
      const started = Date.now();
      const result = await runLookupCommand("sh", ["-c", "trap '' TERM; sleep 5; echo done"], 150);
      expect(result).toBeNull();
      expect(Date.now() - started).toBeLessThan(2_000);
    },
  );
});
