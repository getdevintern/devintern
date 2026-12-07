import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { countReadyTasks } from "../src/lib/observability/polled-sources";

describe("countReadyTasks", () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "devintern-ready-tasks-"));
    configPath = join(dir, "workspace.toml");
    writeFileSync(configPath, '[defaults]\ntracker = "markdown"\ntask_query = "status=todo"\n');
    mkdirSync(join(dir, "tasks"));
    writeFileSync(join(dir, ".env"), `MARKDOWN_TASKS_DIR=${join(dir, "tasks")}\n`);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("counts the tasks the workspace query matches", async () => {
    expect(await countReadyTasks(configPath, { processEnv: {} })).toBe(0);
    writeFileSync(join(dir, "tasks", "one.md"), "---\nstatus: todo\n---\n\n# One\n");
    expect(await countReadyTasks(configPath, { processEnv: {} })).toBe(1);
  });

  test("is unknown when the query fails or the workspace cannot be read", async () => {
    const dryRunQuery = () => Promise.reject(new Error("rejected"));
    expect(await countReadyTasks(configPath, { processEnv: {}, dryRunQuery })).toBeUndefined();
    expect(await countReadyTasks(join(dir, "missing.toml"))).toBeUndefined();
  });
});
