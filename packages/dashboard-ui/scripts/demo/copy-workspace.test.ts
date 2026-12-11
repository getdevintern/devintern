import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ArtifactStore } from "../../../code/src/lib/artifacts/store";
import { AutomationStateStore } from "../../../code/src/lib/automation/state";
import { initInjectedTaskSchema } from "../../../code/src/lib/state/injected-tasks-schema";
import { RunStore } from "../../../code/src/lib/state/run-recorder";
import { WorkerState } from "../../../code/src/lib/state/worker-state";

const root = mkdtempSync(join(tmpdir(), "copy-workspace-"));
const source = join(root, "source");
const dbPath = join(source, "state", "queue.db");
const logs = join(source, "logs", "harness");
const artifacts = join(
  source,
  "artifacts",
  createHash("sha256").update(dbPath).digest("hex").slice(0, 16),
);

interface FixtureRun {
  id: number;
  repo?: string;
  origin?: string;
  key?: string;
  automation?: string;
  pr?: number;
  status?: string;
  description?: string;
  stageSummary?: string;
}

/**
 * Every excluded run carries `SECRET<id>` in its stage, transcript, and
 * artifact, so one search shows whether any of it survived.
 */
const SENSITIVE: FixtureRun[] = [
  { id: 1, key: "auto-weekly-audit", automation: "Security-Review" },
  { id: 2, key: "PROJ-2", description: "# [SECURITY] Session cookie readable by scripts" },
  {
    id: 3,
    key: "PROJ-3",
    pr: 30,
    description:
      "# Webhook signature is not checked\n\n**Severity:** High\n\nAn attacker can forge.",
  },
  // Related to run 3: same PR, same task key, and a PR known only through the registry.
  { id: 4, origin: "ci_fix", pr: 30 },
  { id: 5, key: "PROJ-3" },
  { id: 6, origin: "auto_merge", pr: 31, repo: "acme/app" },
  // Ad-hoc task whose queue title is tagged.
  { id: 7, key: "local-rotate-keys", origin: "local" },
  // Delegated by run 1.
  { id: 8, key: "local-harden-parser", origin: "local" },
  // Tagged only in a stage summary.
  { id: 9, key: "PROJ-9", stageSummary: "[Security] token printed in logs" },
];

const ORDINARY: FixtureRun[] = [
  { id: 20, key: "PROJ-20", pr: 200, description: "# Add dark mode toggle" },
  // Severity without security wording, and security wording without a severity.
  { id: 21, key: "PROJ-21", description: "# Fix chart legend\n\nSeverity: Low\n\nLabels overlap." },
  { id: 22, key: "PROJ-22", description: "# Update the security page copy" },
  // Same PR number as run 3, other repository.
  { id: 23, key: "OTHER-23", pr: 30, repo: "other" },
  // Quotes sensitive runs in its stage, transcript, and one artifact.
  { id: 24, key: "PROJ-24", automation: "weekly-report" },
  { id: 25, key: "PROJ-25", status: "failed" },
  // Named by the flags in the tests that pass them.
  { id: 26, key: "PROJ-26", pr: 260, description: "# Rename the billing export" },
  { id: 27, key: "PROJ-26" },
  { id: 28, key: "PROJ-28", description: "# Tidy the onboarding wizard" },
];

const QUOTE =
  "This week: PROJ-3 (Webhook signature is not\nchecked) merged; see feature/proj-2 and " +
  "session-cookie-readable-by-scripts. Also local-rotate-keys.";

function addArtifact(db: Database, id: string, runId: number, title: string, body: string): void {
  db.run("INSERT INTO run_artifacts(id, scope, run_id, metadata) VALUES (?, ?, ?, ?)", [
    id,
    `run-${runId}`,
    runId,
    JSON.stringify({ id, runId, title, key: "report", mediaType: "text/markdown" }),
  ]);
  writeFileSync(join(artifacts, id), body);
}

function addTranscript(runId: number, key: string, body: string): void {
  writeFileSync(
    join(logs, `20260101T000000000Z__task__run${runId}__${key}__run__1__abc${runId}.log`),
    body,
  );
}

function addRun(db: Database, run: FixtureRun, secret: string): void {
  const repo = run.repo ?? "app";
  db.run(
    `INSERT INTO runs (id, origin, task_key, ticket_key, repo, automation_id, pr_number, pr_url,
       status, task_description, started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      run.id,
      run.origin ?? "task",
      run.key ?? null,
      run.key ?? null,
      repo,
      run.automation ?? null,
      run.pr ?? null,
      run.pr ? `https://github.com/acme/${repo.replace("acme/", "")}/pull/${run.pr}` : null,
      run.status ?? "succeeded",
      run.description ?? null,
      run.id,
    ],
  );
  db.run(
    "INSERT INTO run_stages (run_id, stage, status, summary, detail, created_at) VALUES (?, 'implementation', 'succeeded', ?, ?, 1)",
    [run.id, run.stageSummary ?? `done ${secret}`, JSON.stringify({ report: secret })],
  );
  addTranscript(run.id, run.key ?? "nokey", `transcript ${secret}`);
  addArtifact(db, `artifact-${run.id}`, run.id, "Verification", `artifact ${secret}`);
}

function addPr(db: Database, pr: number, key: string | null): void {
  db.run(
    `INSERT INTO agent_prs (provider, instance_url, project_path, change_number, web_url, repo,
       pr_number, task_key, created_at, updated_at)
     VALUES ('github', 'https://github.com', 'acme/app', ?, ?, 'acme/app', ?, ?, 1, 1)`,
    [pr, `https://github.com/acme/app/pull/${pr}`, pr, key],
  );
}

beforeAll(() => {
  for (const dir of [join(source, "state"), logs, artifacts]) mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(source, "workspace.toml"),
    `[workspace]
dashboard = true

[[repos]]
name = "app"
remote = "git@github.com:acme/app.git"

[[repos]]
name = "other"
remote = "git@github.com:acme/other.git"

[[automations]]
id = "weekly-report"
repo = "app"
interval = "7d"
prompt = "Summarise recent runs, including PROJ-3."

[[automations]]
id = "security-review"
repo = "app"
interval = "7d"
prompt = "SECRET-PROMPT"
`,
  );
  new RunStore(dbPath).close();
  new ArtifactStore(dbPath, { root: artifacts }).close();
  new WorkerState(dbPath).close();
  new AutomationStateStore(dbPath);

  const db = new Database(dbPath);
  initInjectedTaskSchema(db);
  for (const run of SENSITIVE) addRun(db, run, `SECRET${run.id}X`);
  for (const run of ORDINARY) addRun(db, run, `PLAIN${run.id}X`);
  db.run("UPDATE runs SET outcome_reason = ? WHERE id = 24", [QUOTE]);
  db.run("UPDATE run_stages SET detail = ? WHERE run_id = 24", [JSON.stringify({ report: QUOTE })]);
  addArtifact(db, "quoting-artifact", 24, "Recent runs", QUOTE);
  addTranscript(24, "PROJ-24-quote", `{"text":"done:\\nPROJ-3 is merged"}`);
  // PROJ-30 and PR 300 must not be mistaken for PROJ-3 and PR 30.
  addArtifact(db, "lookalike", 20, "Notes", "PROJ-30 https://github.com/acme/app/pull/300");
  addPr(db, 30, "PROJ-3");
  addPr(db, 31, "PROJ-3");
  addPr(db, 200, "PROJ-20");
  addPr(db, 260, "PROJ-26");
  const inject = (key: string, title: string, parent: number | null) =>
    db.run(
      `INSERT INTO injected_tasks (task_key, repo, title, task_file, actor, parent_run_id, created_at)
       VALUES (?, 'app', ?, '', 'test', ?, 1)`,
      [key, title, parent],
    );
  inject("local-rotate-keys", "[Security] Rotate the leaked deploy key", null);
  inject("local-harden-parser", "Harden the upload parser", 1);
  for (const id of ["weekly-report", "security-review"]) {
    db.run(
      "INSERT INTO automation_schedules (automation_id, schedule_spec, next_due_at) VALUES (?, 'interval:7d', 1)",
      [id],
    );
  }
  db.close();
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

let exports = 0;
function copy(...extra: string[]) {
  const to = join(root, `out-${++exports}`);
  const result = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "copy-workspace.ts"),
    "--from",
    source,
    "--to",
    to,
    ...["app", "acme/app", "other"].flatMap((repo) => ["--repo", repo]),
    ...extra,
  ]);
  return { to, code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
}

function exportedRunIds(to: string): number[] {
  const db = new Database(join(to, "state", "queue.db"), { readonly: true });
  const ids = db.query<{ id: number }, []>("SELECT id FROM runs ORDER BY id").all();
  db.close();
  return ids.map((row) => row.id);
}

/** Every file of the export, names and bytes, as one searchable string. */
function everything(dir: string): string {
  return readdirSync(dir)
    .map((name) => {
      const path = join(dir, name);
      return `${name}\n${statSync(path).isDirectory() ? everything(path) : readFileSync(path, "latin1")}`;
    })
    .join("\n");
}

const ORDINARY_IDS = ORDINARY.map((run) => run.id);

describe("copy-workspace security exclusions", () => {
  let result: ReturnType<typeof copy>;
  beforeAll(() => {
    result = copy();
  });

  test.each([
    ["automation id containing security", 1],
    ["[Security] tag in the task title", 2],
    ["description with severity and security wording", 3],
    ["follow-up on the same PR", 4],
    ["run with the same task key", 5],
    ["PR linked to the task in the registry", 6],
    ["[Security] tag in the queued task title", 7],
    ["task delegated by an excluded run", 8],
    ["[Security] tag in a stage summary", 9],
  ])("excludes: %s", (_rule, id) => {
    expect(result.code).toBe(0);
    expect(exportedRunIds(result.to)).not.toContain(id);
  });

  test("keeps unrelated runs with their artifacts and pull requests", () => {
    expect(exportedRunIds(result.to)).toEqual(ORDINARY_IDS);
    const output = everything(result.to);
    for (const id of ORDINARY_IDS.filter((id) => id !== 24))
      expect(output).toContain(`PLAIN${id}X`);
    expect(output).toContain("PROJ-30 https://github.com/acme/app/pull/300");
    const db = new Database(join(result.to, "state", "queue.db"), { readonly: true });
    expect(db.query("SELECT pr_number FROM agent_prs ORDER BY pr_number").all()).toEqual([
      { pr_number: 200 },
      { pr_number: 260 },
    ]);
    db.close();
  });

  test("leaves nothing of an excluded run anywhere in the output", () => {
    const output = everything(result.to);
    expect(output).not.toMatch(/SECRET/);
    expect(output).not.toMatch(/PROJ-[2359](?!\d)/i);
    expect(output).not.toMatch(/local-rotate-keys|local-harden-parser|auto-weekly-audit/);
    expect(output).not.toMatch(/session.cookie.readable|signature is not|leaked deploy key/i);
    expect(output).not.toMatch(/upload parser|token printed|security-review/i);
    expect(output).not.toMatch(/acme\/app\/pull\/3[01](?!\d)/);
  });

  test("drops another run's quoting artifact and transcript, and redacts its other fields", () => {
    const stored = readdirSync(join(result.to, "artifacts"), { recursive: true }).map(String);
    expect(stored.some((name) => name.endsWith("quoting-artifact"))).toBe(false);
    expect(stored.some((name) => name.endsWith("artifact-24"))).toBe(true);
    const transcripts = readdirSync(join(result.to, "logs", "harness"));
    expect(transcripts.some((name) => name.includes("PROJ-24-quote"))).toBe(false);
    const db = new Database(join(result.to, "state", "queue.db"), { readonly: true });
    const run = db.query("SELECT outcome_reason FROM runs WHERE id = 24").get() as {
      outcome_reason: string;
    };
    expect(run.outcome_reason).toStartWith("This week: [excluded] ([excluded]) merged");
    const stage = db.query("SELECT detail FROM run_stages WHERE run_id = 24").get() as {
      detail: string;
    };
    expect(JSON.parse(stage.detail).report).toContain("[excluded]");
    db.close();
  });

  test("prints the count without any title", () => {
    expect(result.out).toContain(`Excluded ${SENSITIVE.length} runs as sensitive`);
    expect(result.out).not.toMatch(/cookie|signature|deploy key/i);
  });

  test("--keep-run does not override a security exclusion", () => {
    const kept = copy("--exclude-status", "failed", "--keep-run", "25");
    expect(exportedRunIds(kept.to)).toContain(25);
    const forced = copy("--exclude-status", "succeeded", "--keep-run", "2", "--keep-run", "4");
    expect(exportedRunIds(forced.to)).toEqual([25]);
  });

  test("--exclude-run excludes the run and its related runs", () => {
    const flagged = copy("--exclude-run", "26", "--keep-run", "26");
    expect(exportedRunIds(flagged.to)).toEqual(ORDINARY_IDS.filter((id) => id !== 26 && id !== 27));
    const output = everything(flagged.to);
    expect(output).not.toMatch(/PLAIN2[67]X|PROJ-26|billing export/);
  });

  test("--exclude-task is repeatable and case-insensitive", () => {
    const flagged = copy("--exclude-task", "proj-26", "--exclude-task", "PROJ-28");
    expect(exportedRunIds(flagged.to)).toEqual(
      ORDINARY_IDS.filter((id) => ![26, 27, 28].includes(id)),
    );
    expect(everything(flagged.to)).not.toMatch(/PROJ-2[68]|billing export|onboarding wizard/);
  });

  test.each([
    ["--exclude-run", "999"],
    ["--exclude-task", "PROJ-999"],
  ])("%s naming nothing fails before writing", (flag, value) => {
    const failed = copy(flag, value);
    expect(failed.code).not.toBe(0);
    expect(failed.out).toContain("no such");
    expect(existsSync(failed.to)).toBe(false);
  });
});
