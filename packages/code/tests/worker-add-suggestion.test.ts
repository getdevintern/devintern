import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { RUN_SUGGESTIONS_INSTRUCTIONS } from "../src/lib/agent/run-suggestions";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import {
  actOnRunSuggestion,
  getRunSuggestion,
  saveRunSuggestions,
  withWritableRunsDb,
} from "../src/lib/state/run-suggestions";
import { runWorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import { parseWorkerAddArgs, runWorkerAdd } from "../src/lib/workspace/add-command";
import { workspaceDbPath } from "../src/lib/workspace/paths";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

let dir: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "worker-add-suggestion-"));
  configPath = join(dir, "workspace.toml");
  writeFileSync(configPath, WORKSPACE_TOML);
  process.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
});

afterEach(() => {
  delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
  rmSync(dir, { recursive: true, force: true });
});

/** Two runs; the first reported a task, a note and a dismissed task. */
function seed(): { reporting: number; other: number; id: (index: number) => string } {
  const store = new RunStore(workspaceDbPath(dir));
  const reporting = store.createRun({ origin: "scheduled", automationId: "retro" });
  const other = store.createRun({ origin: "scheduled", automationId: "triage" });
  store.close();
  const id = (index: number) => `${reporting}-${index}`;
  withWritableRunsDb(workspaceDbPath(dir), (db) => {
    saveRunSuggestions(db, reporting, [
      { id: id(0), kind: "task", title: "Print JSON", body: "Brief.", repo: "backend" },
      { id: id(1), kind: "note", title: "Thin tests", body: "Evidence." },
      { id: id(2), kind: "task", title: "Old idea", body: "Brief." },
    ]);
    actOnRunSuggestion(db, reporting, id(2), { status: "dismissed", actor: "cli" });
  });
  return { reporting, other, id };
}

const stored = (runId: number, id: string) =>
  withWritableRunsDb(workspaceDbPath(dir), (db) => getRunSuggestion(db, runId, id));

function tasks() {
  const store = new InjectedTaskStore(workspaceDbPath(dir));
  try {
    return store.listMatching({});
  } finally {
    store.close();
  }
}

async function add(args: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runWorkerAdd(
    ["--workspace", configPath, "--title", "Print JSON", "--json", ...args],
    { log: (m) => out.push(m), error: (m) => err.push(m), env },
  );
  return { code, result: JSON.parse(out.at(-1) ?? "{}"), err: err.join("\n") };
}

describe("worker add --suggestion", () => {
  test("marks the suggestion delegated and uses its run as the parent", async () => {
    const { reporting, id } = seed();
    const { code, result } = await add(["--suggestion", id(0)]);
    expect(code).toBe(0);
    expect(stored(reporting, id(0))).toMatchObject({
      status: "delegated",
      taskKey: result.taskKey,
      actedBy: "local:add",
    });
    expect(tasks()[0]?.parentRunId).toBe(reporting);
  });

  test("keeps another run as the parent, from the flag or the environment", async () => {
    for (const viaEnv of [false, true]) {
      const { reporting, other, id } = seed();
      const { code, result } = await add(
        ["--suggestion", id(0), ...(viaEnv ? [] : ["--parent-run", String(other)])],
        viaEnv ? { DEVINTERN_RUN_ID: String(other) } : {},
      );
      expect(code).toBe(0);
      expect(stored(reporting, id(0))?.taskKey).toBe(result.taskKey);
      expect(tasks().find((t) => t.taskKey === result.taskKey)?.parentRunId).toBe(other);
    }
  });

  test.each([
    ["unknown", 9, "not_found", "not found"],
    ["non-task", 1, "invalid_arguments", "only task suggestions"],
    ["dismissed", 2, "conflict", "is dismissed"],
  ])("refuses an %s suggestion without creating a task", async (_name, index, code, message) => {
    const { id } = seed();
    const added = await add(["--suggestion", id(index)]);
    expect(added.code).toBe(1);
    expect(added.result.errorCode).toBe(code);
    expect(added.result.error).toContain(message);
    expect(added.result.nextSteps[0].command).toContain("worker suggestions --json");
    expect(tasks()).toEqual([]);
  });

  test("refuses an already delegated suggestion, but deduplicates a retry", async () => {
    const { id } = seed();
    const args = ["--suggestion", id(0), "--idempotency-key", "follow-up"];
    const first = await add(args);
    const retry = await add(args);
    expect(retry.code).toBe(0);
    expect(retry.result).toMatchObject({ taskKey: first.result.taskKey, deduplicated: true });

    for (const extra of [[], ["--idempotency-key", "another"]]) {
      const again = await add(["--suggestion", id(0), ...extra]);
      expect(again.result.errorCode).toBe("conflict");
      expect(again.result.error).toContain(`already delegated as ${first.result.taskKey}`);
    }
    expect(tasks()).toHaveLength(1);
  });

  test("still reports the task when marking fails", async () => {
    const { reporting, id } = seed();
    const db = new Database(workspaceDbPath(dir));
    db.run(
      "CREATE TRIGGER no_mark BEFORE UPDATE ON run_suggestions BEGIN SELECT RAISE(ABORT, 'nope'); END",
    );
    db.close();
    const added = await add(["--suggestion", id(0)]);
    expect(added.code).toBe(0);
    expect(added.result.taskKey).toBe("local-print-json");
    expect(added.err).toContain(`Could not mark suggestion ${id(0)} delegated: nope`);
    expect(stored(reporting, id(0))?.status).toBe("open");
  });

  test("conflicts with --resume and rejects a malformed id", () => {
    expect(parseWorkerAddArgs(["--resume", "local-x", "--suggestion", "1-0"])).toEqual({
      kind: "error",
      message: "--resume re-queues the existing task; drop --suggestion.",
    });
    expect(parseWorkerAddArgs(["--title", "x", "--suggestion", "1"]).kind).toBe("error");
  });
});

describe("worker suggestions", () => {
  function read(args: string[]) {
    let stdout = "";
    let stderr = "";
    const code = runWorkerReadCommand("suggestions", ["--workspace", dir, ...args], {
      stdout: (text) => (stdout += text),
      stderr: (text) => (stderr += text),
    });
    return { code, stdout, stderr };
  }

  test("lists the open suggestions of all runs", () => {
    const { id } = seed();
    const json = JSON.parse(read(["--json"]).stdout);
    expect(json.total).toBe(2);
    expect(json.suggestions[0]).toMatchObject({
      id: id(0),
      body: "Brief.",
      automationId: "retro",
    });
    const text = read([]).stdout;
    expect(text).toContain("AUTOMATION");
    expect(text).toContain("Thin tests");
    expect(text).not.toContain("Old idea");
    expect(text).toContain("Showing 2 of 2 open suggestion(s).");
  });

  test("says so when there are none", () => {
    new RunStore(workspaceDbPath(dir)).close();
    expect(read([]).stdout).toBe("No open suggestions (total 0).\n");
    expect(JSON.parse(read(["--json"]).stdout)).toEqual({ suggestions: [], total: 0 });
  });

  test("fails with the JSON error object when there is no database", () => {
    const result = read(["--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).errorCode).toBe("database_unavailable");
  });

  test("agents are told to check it before delegating", () => {
    expect(RUN_SUGGESTIONS_INSTRUCTIONS).toContain("devintern worker suggestions --json");
    expect(RUN_SUGGESTIONS_INSTRUCTIONS).toContain("--suggestion <id>");
  });
});
