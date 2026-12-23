import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { dumpAgentOutput } from "./lib/agent-debug.ts";

describe("dumpAgentOutput", () => {
  test.skipIf(process.platform === "win32")(
    "writes a 0600 file inside a fresh 0700 directory",
    async () => {
      const result = { exitCode: 1, maxTurnsReached: false, stdout: "out", stderr: "err" };
      const first = await dumpAgentOutput("story", result);
      const second = await dumpAgentOutput("story", result);
      try {
        expect(statSync(first!).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(first!)).mode & 0o777).toBe(0o700);
        expect(dirname(first!)).not.toBe(dirname(second!));
        expect(readFileSync(first!, "utf8")).toContain("out");
      } finally {
        for (const file of [first, second]) {
          if (file) rmSync(dirname(file), { recursive: true, force: true });
        }
      }
    },
  );
});
