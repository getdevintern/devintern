/**
 * The worker records a conflict-resolution run, but the agent runs in a
 * `devintern resolve-conflicts` child. The run id has to cross that boundary so
 * the child's harness logs link back to the run.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  runResolveConflictsUrlViaCli,
  runResolveConflictsViaCli,
} from "../src/lib/acquirers/review-cli";
import { HARNESS_LOG_RUN_ID_ENV } from "../src/lib/observability/harness-logs";

// Reports the inherited run id back through the resolver's result channel.
const CHILD_SCRIPT = `
import { writeSync } from "node:fs";

const message = process.env.${HARNESS_LOG_RUN_ID_ENV} ?? "unset";
writeSync(Number(process.env.DEVINTERN_RESULT_FD), JSON.stringify({ outcome: "clean", message }) + "\\n");
`;

describe("resolve-conflicts subprocess run attribution", () => {
  let dir: string;
  let entrypoint: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "resolve-run-link-"));
    entrypoint = join(dir, "child.ts");
    writeFileSync(entrypoint, CHILD_SCRIPT);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** The test process may itself run under a worker that set the variable. */
  function options(extra: { runId?: number; harnessPin?: string }) {
    const env: Record<string, string | undefined> = { ...process.env };
    delete env[HARNESS_LOG_RUN_ID_ENV];
    return { entrypoint, env, outputStdio: "ignore" as const, ...extra };
  }

  test.each([
    { name: "with failover", harnessPin: undefined },
    { name: "on a pinned harness", harnessPin: "claude-code" },
  ])("passes the run id to the child $name", async ({ harnessPin }) => {
    const result = await runResolveConflictsViaCli(
      "acme/widgets",
      7,
      options({ runId: 2056, harnessPin }),
    );

    expect(result.message).toBe("2056");
  });

  test("passes the run id for a change-request URL", async () => {
    const result = await runResolveConflictsUrlViaCli(
      "https://gitlab.com/acme/widgets/-/merge_requests/7",
      dir,
      options({ runId: 2056 }),
    );

    expect(result.message).toBe("2056");
  });

  test("sets no run id when none is given", async () => {
    const result = await runResolveConflictsViaCli("acme/widgets", 7, options({}));

    expect(result.message).toBe("unset");
  });
});
