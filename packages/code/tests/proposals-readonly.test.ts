import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { runWorkerProposals } from "../src/lib/proposals/cli";
import { ProposalStore } from "../src/lib/state/proposals";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"
`;

let workspaceDir: string;
let dbPath: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "proposals-readonly-"));
  writeFileSync(workspaceConfigPath(workspaceDir), WORKSPACE_TOML);
  dbPath = workspaceDbPath(workspaceDir);
});

afterEach(() => {
  restoreWritable();
  rmSync(workspaceDir, { recursive: true, force: true });
});

/** Make queue.db and its directory read-only, like the assistant sandbox. */
function makeReadonly(): void {
  for (const name of readdirSync(dirname(dbPath))) chmodSync(join(dirname(dbPath), name), 0o444);
  chmodSync(dirname(dbPath), 0o555);
}

function restoreWritable(): void {
  try {
    chmodSync(dirname(dbPath), 0o755);
    for (const name of readdirSync(dirname(dbPath))) chmodSync(join(dirname(dbPath), name), 0o644);
  } catch {
    // The state directory was never created.
  }
}

function seedProposal(): string {
  const store = new ProposalStore(dbPath);
  try {
    return store.create({
      kind: "task",
      payload: { repo: "web", title: "Fix it", body: "Please fix it." },
      rationale: "Asked for in chat",
    }).id;
  } finally {
    store.close();
  }
}

async function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runWorkerProposals([...args, "--workspace", workspaceDir], {
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
  });
  return { code, stdout, stderr };
}

describe("worker proposals on a read-only queue.db", () => {
  test("list and show read proposals without writing", async () => {
    const id = seedProposal();
    makeReadonly();

    const list = await cli(["--json"]);
    expect(list).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(list.stdout).proposals.map((p: { id: string }) => p.id)).toEqual([id]);

    const text = await cli(["list"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(id);

    const show = await cli(["show", id, "--json"]);
    expect(show.code).toBe(0);
    expect(JSON.parse(show.stdout)).toMatchObject({ id, kind: "task", status: "pending" });
    expect((await cli(["show", id])).stdout).toContain("Please fix it.");
  });

  test("list is empty when the proposals table does not exist yet", async () => {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.run("PRAGMA journal_mode = WAL");
    db.run("CREATE TABLE other (x INTEGER)");
    db.close();
    makeReadonly();

    expect(await cli(["list", "--json"])).toEqual({
      code: 0,
      stdout: `${JSON.stringify({ proposals: [] })}\n`,
      stderr: "",
    });
    expect((await cli(["list"])).stdout).toBe("No proposals.\n");
    const show = await cli(["show", "p_missing"]);
    expect(show).toMatchObject({ code: 1, stderr: "❌ No proposal p_missing.\n" });
  });

  test("list is empty when queue.db does not exist", async () => {
    expect(await cli(["list", "--json"])).toMatchObject({
      code: 0,
      stdout: `${JSON.stringify({ proposals: [] })}\n`,
    });
  });

  test("reads rows from an older database without the actor column", async () => {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.run(`CREATE TABLE assistant_proposals (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, rationale TEXT,
      payload TEXT NOT NULL, applied_at INTEGER, discarded_at INTEGER,
      last_error TEXT, result TEXT)`);
    db.run(
      `INSERT INTO assistant_proposals (id, kind, status, created_at, updated_at, payload)
       VALUES ('p_old', 'run_automation', 'pending', 1, 1, '{"automationId":"nightly"}')`,
    );
    db.close();
    makeReadonly();

    const list = await cli(["list", "--json"]);
    expect(list.code).toBe(0);
    expect(JSON.parse(list.stdout).proposals).toMatchObject([{ id: "p_old" }]);
  });

  test("refuses to read a leftover WAL without its shm instead of hiding its rows", async () => {
    // Copy queue.db and its -wal while the writer still holds them open, as a
    // crashed writer or a backup without the -shm would leave them.
    const scratchDir = mkdtempSync(join(tmpdir(), "proposals-wal-"));
    const scratchDb = join(scratchDir, "queue.db");
    const store = new ProposalStore(scratchDb);
    try {
      store.create({ kind: "run_automation", payload: { automationId: "nightly" } });
      mkdirSync(dirname(dbPath), { recursive: true });
      copyFileSync(scratchDb, dbPath);
      copyFileSync(`${scratchDb}-wal`, `${dbPath}-wal`);
    } finally {
      store.close();
      rmSync(scratchDir, { recursive: true, force: true });
    }
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    makeReadonly();

    const list = await cli(["list", "--json"]);
    expect(list.code).toBe(1);
    expect(list.stdout).toBe("");
    expect(list.stderr).toMatch(
      /^❌ Could not read proposals in .+-wal has un-checkpointed changes/,
    );
    expect((await cli(["show", "p_any"])).code).toBe(1);
  });

  test("apply and discard fail with a one-line error", async () => {
    const id = seedProposal();
    makeReadonly();

    for (const action of ["apply", "discard"]) {
      const result = await cli([action, id]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/^❌ Could not update proposals in .+: .+\n$/);
      expect(result.stderr).not.toContain("    at ");
    }

    const json = await cli(["discard", id, "--json"]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, code: "store_error" });

    restoreWritable();
    expect(JSON.parse((await cli(["show", id, "--json"])).stdout)).toMatchObject({
      status: "pending",
    });
  });
});
