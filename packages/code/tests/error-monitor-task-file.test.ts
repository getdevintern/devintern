import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { writeErrorMonitorTaskFile } from "../src/lib/workspace/worker-sources";

describe.skipIf(process.platform === "win32")("writeErrorMonitorTaskFile", () => {
  test("writes an owner-only file in an owner-only directory", () => {
    const home = mkdtempSync(join(tmpdir(), "error-task-"));
    try {
      const dir = join(home, "error-fixes");
      const file = writeErrorMonitorTaskFile(dir, "sentry-demo-DEMO-1", "# boom\n");

      expect(readFileSync(file, "utf8")).toBe("# boom\n");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
