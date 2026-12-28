/**
 * Copy a real workspace into a throwaway one that holds only what may be
 * shown in the public demo: runs, pull requests, transcripts, and artifacts
 * of the allowlisted repositories, and a workspace.toml reduced to those
 * repositories and their automations. Serve the copy with `serve.ts` and
 * record it with `snapshot.ts --scrub` (`build-demo.sh --from-workspace`).
 *
 *   bun run scripts/demo/copy-workspace.ts --from ~/.devintern --to <dir> \
 *     --repo devintern --repo getdevintern/devintern [--db-path-as <path>]
 *
 * `--repo` matches a run's or PR's `repo` column (which holds the workspace
 * repo name or the host path) and a `[[repos]]` name. `--exclude-origin`
 * (default: error_monitor, whose issues can carry end-user data) drops runs
 * by origin; `--exclude-automation <id>` drops an automation's runs and its
 * config entry (e.g. `security-review`, whose reports can describe unfixed
 * vulnerabilities). `--exclude-status <status>` drops runs by status (e.g.
 * `failed`), except the runs named with `--keep-run <id>`: curated examples
 * of the guardrails at work rather than bugs. `--db-path-as` is the path the server will open the copied
 * database at, since artifact files are stored under a hash of that path
 * (default: <to>/state/queue.db).
 *
 * Security-sensitive runs are always left out, with their stages, artifacts,
 * transcripts, and pull requests: runs of an automation whose id contains
 * `security`, tasks tagged `[Security]` or prefixed `fix(security):` or
 * `security:` in a title (for older runs, tracker ticket titles are read from saved
 * prompts and transcripts), confidential tasks, descriptions marked as a security issue (such as a `Security:`
 * or `Security report: yes` line, a `Vulnerability` heading, or a `Severity:`
 * line with security wording), tasks created from a private bug report, and
 * whatever `--exclude-run <id>` or `--exclude-task <key>` names. So are related
 * runs: same task key or PR in the repository, and runs they delegated. See
 * `sensitive-runs.ts` for the rules. `--keep-run` never brings one back.
 * Other runs' transcripts and artifacts that mention an excluded task key,
 * ticket title (or its first few words), PR title, line opening with the tag,
 * security report heading (unless an exported run's artifact opens with it too),
 * or PR URL are dropped, and those
 * strings are replaced with `[excluded]` everywhere else, except in fixed
 * fields such as status and stage. A task number of four or more digits matches
 * wherever it stands alone; a shorter one only where written as a reference
 * (`#12`, `issue 12`, a tracker URL). This matches text only: it cannot see
 * inside images, or recognize a paraphrase, so still review the output.
 *
 * A run whose ticket title was recorded nowhere cannot be checked for the tag,
 * so it is excluded the same way and listed by id. After reviewing one, export
 * it with `--include-untitled <id>`; that never overrides a security match.
 *
 * Also writes `<to>/demo-deny.txt`: every other repository the source knows
 * (workspace names, remote paths, run and PR repo values), one per line, for
 * `snapshot.ts --deny`.
 *
 * The source is only read: its database is copied with `VACUUM INTO`.
 * Tracker teams, task queries, error monitors, routing rules, tracker
 * settings, env files, pipelines, queues, and cursors are never copied.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { readArtifactHeadings, readPromptTitles } from "./prompt-titles";
import { createQuoteFilter } from "./quote-filter";
import { findSensitiveRuns, isSecurityAutomation } from "./sensitive-runs";

const { values: flags } = parseArgs({
  options: {
    from: { type: "string" },
    to: { type: "string" },
    repo: { type: "string", multiple: true, default: [] },
    "exclude-origin": { type: "string", multiple: true, default: ["error_monitor"] },
    "exclude-automation": { type: "string", multiple: true, default: [] },
    "exclude-status": { type: "string", multiple: true, default: [] },
    "keep-run": { type: "string", multiple: true, default: [] },
    "exclude-run": { type: "string", multiple: true, default: [] },
    "exclude-task": { type: "string", multiple: true, default: [] },
    "include-untitled": { type: "string", multiple: true, default: [] },
    "db-path-as": { type: "string" },
  },
});
const from = flags.from;
const to = flags.to;
const repos = flags.repo;
if (!from || !to || repos.length === 0) {
  console.error("usage: copy-workspace.ts --from <workspace> --to <dir> --repo <name>...");
  process.exit(1);
}

/**
 * Columns holding ids and fixed values. They cannot quote a ticket, and
 * redacting one that happens to equal a short title would break the dashboard.
 */
const STRUCTURAL_COLUMNS: Record<string, readonly string[]> = {
  runs: [
    "origin",
    "tracker",
    "harness",
    "status",
    "step",
    "queue_claim",
    "outcome_class",
    "failure_stage",
    "work_status",
  ],
  run_stages: ["stage", "status"],
  run_artifacts: ["id"],
  run_artifact_uploads: ["artifact_id", "uploader"],
  agent_prs: ["provider", "state"],
  automation_schedules: ["automation_id", "schedule_spec", "deferred_harness"],
};

/** Tables kept (filtered); every other table is emptied in the copy. */
const KEPT_TABLES = new Set([
  "runs",
  "run_stages",
  "run_artifacts",
  "run_artifact_uploads",
  "agent_prs",
  "automation_schedules",
  "sqlite_sequence",
]);

// ---------------------------------------------------------------------------
// workspace.toml
// ---------------------------------------------------------------------------

type Toml = Record<string, unknown>;
const source = Bun.TOML.parse(await Bun.file(join(from, "workspace.toml")).text()) as Toml;
const pick = (table: unknown, keys: readonly string[]): Toml =>
  Object.fromEntries(Object.entries((table ?? {}) as Toml).filter(([key]) => keys.includes(key)));
const omit = (table: Toml, keys: readonly string[]): Toml =>
  Object.fromEntries(Object.entries(table).filter(([key]) => !keys.includes(key)));

const remotePath = (remote: unknown): string | null =>
  /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(String(remote ?? ""))?.[1] ?? null;

// Runs name their repository by workspace name or by host path.
const repoAliases = new Map(
  ((source.repos ?? []) as Toml[]).map((repo) => [
    String(repo.name).toLowerCase(),
    (remotePath(repo.remote) ?? String(repo.name)).toLowerCase(),
  ]),
);
const sourceDb = join(from, "state", "queue.db");
const storeDir = (dbPath: string) =>
  createHash("sha256").update(resolve(dbPath)).digest("hex").slice(0, 16);
const artifactsFrom = join(from, "artifacts", storeDir(sourceDb));
const logsFrom = join(from, "logs", "harness");
const reader = new Database(sourceDb, { readonly: true });
const sensitive = findSensitiveRuns(reader, {
  canonicalRepo: (repo) => repoAliases.get(repo.toLowerCase()) ?? repo.toLowerCase(),
  excludeRuns: flags["exclude-run"],
  excludeTasks: flags["exclude-task"],
  includeUntitled: flags["include-untitled"],
  promptTitles: readPromptTitles(reader, { artifactsDir: artifactsFrom, logsDir: logsFrom }),
  artifactHeadings: readArtifactHeadings(reader, artifactsFrom),
});
const quotes = createQuoteFilter(sensitive);

const keptRepos = ((source.repos ?? []) as Toml[])
  .filter((repo) => repos.includes(String(repo.name)))
  .map((repo) => omit(repo, ["env_file", "env", "pipeline_file"]));
const repoNames = new Set(keptRepos.map((repo) => String(repo.name)));
const keptAutomations = ((source.automations ?? []) as Toml[])
  .filter(
    (automation) =>
      repoNames.has(String(automation.repo)) &&
      !flags["exclude-automation"].includes(String(automation.id)) &&
      !isSecurityAutomation(automation.id) &&
      // An id cannot be redacted: two could end up the same.
      !quotes.mentions(String(automation.id)),
  )
  .map((automation) => omit(automation, ["env_file", "env"]));

const config: Toml = {
  workspace: source.workspace ?? {},
  defaults: pick(source.defaults, ["tracker", "worker_task_args", "pr_labels", "dependency_mode"]),
  repos: keptRepos,
  automations: keptAutomations,
};

/** Minimal TOML writer for the parsed subset above (tables, arrays, scalars). */
function toToml(table: Toml, path: string[] = []): string {
  const scalar = (value: unknown): string =>
    Array.isArray(value) ? `[${value.map(scalar).join(", ")}]` : JSON.stringify(value);
  const isTable = (value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const isTableArray = (value: unknown) =>
    Array.isArray(value) && value.length > 0 && value.every(isTable);
  const lines: string[] = [];
  const nested: string[] = [];
  for (const [key, value] of Object.entries(table)) {
    if (isTable(value)) {
      nested.push(`\n[${[...path, key].join(".")}]\n${toToml(value as Toml, [...path, key])}`);
    } else if (isTableArray(value)) {
      for (const entry of value as Toml[]) {
        nested.push(`\n[[${[...path, key].join(".")}]]\n${toToml(entry, [...path, key])}`);
      }
    } else if (!(Array.isArray(value) && value.length === 0 && path.length === 0)) {
      lines.push(`${key} = ${scalar(value)}`);
    }
  }
  return [...lines, ...nested].join("\n");
}

rmSync(to, { recursive: true, force: true });
mkdirSync(join(to, "state"), { recursive: true });
writeFileSync(
  join(to, "workspace.toml"),
  `# Demo copy: only ${[...repoNames].join(", ")} and its automations.\n` +
    `${toToml(quotes.redactValue(config) as Toml)}\n`,
);

// ---------------------------------------------------------------------------
// queue.db
// ---------------------------------------------------------------------------

const targetDb = join(to, "state", "queue.db");
reader.run(`VACUUM INTO '${targetDb.replace(/'/g, "''")}'`);
reader.close();

const keptNames = new Set([...repos, ...keptRepos.map((repo) => remotePath(repo.remote))]);
const denied = new Set<string>();
for (const repo of (source.repos ?? []) as Toml[]) {
  if (repoNames.has(String(repo.name))) continue;
  denied.add(String(repo.name));
  const path = remotePath(repo.remote);
  if (path) denied.add(path);
}

const db = new Database(targetDb);
for (const table of ["runs", "agent_prs"]) {
  for (const row of db
    .query<{ repo: string }, []>(`SELECT DISTINCT repo FROM ${table} WHERE repo IS NOT NULL`)
    .all()) {
    denied.add(row.repo);
  }
}
for (const name of keptNames) if (name) denied.delete(name);
writeFileSync(join(to, "demo-deny.txt"), `${[...denied].sort().join("\n")}\n`);

const placeholders = (values: readonly string[]) => values.map(() => "?").join(", ");
// Security exclusions first, so no later option (`--keep-run`) can apply to them.
let sensitiveRuns = 0;
const uncheckedRuns: number[] = [];
for (const { id, repo } of db
  .query<{ id: number; repo: string | null }, []>("SELECT id, repo FROM runs")
  .all()) {
  if (!sensitive.runIds.has(id)) continue;
  db.run("DELETE FROM runs WHERE id = ?", [id]);
  // Count only what would otherwise have been exported.
  if (!repo || !repos.includes(repo)) continue;
  if (sensitive.uncheckedRunIds.has(id)) uncheckedRuns.push(id);
  else sensitiveRuns += 1;
}
for (const pr of db
  .query<
    { rowid: number; repo: string; pr_number: number; web_url: string; task_key: string | null },
    []
  >("SELECT rowid, repo, pr_number, web_url, task_key FROM agent_prs")
  .all()) {
  const { repo, pr_number: prNumber, web_url: url, task_key: taskKey } = pr;
  if (sensitive.excludesPr({ repo, prNumber, url, taskKey: taskKey ?? "" })) {
    db.run("DELETE FROM agent_prs WHERE rowid = ?", [pr.rowid]);
  }
}
const excluded = flags["exclude-origin"];
db.run(
  `DELETE FROM runs WHERE repo IS NULL OR repo NOT IN (${placeholders(repos)})` +
    (excluded.length > 0 ? ` OR origin IN (${placeholders(excluded)})` : ""),
  [...repos, ...excluded],
);
const excludedAutomations = flags["exclude-automation"];
if (excludedAutomations.length > 0) {
  db.run(
    `DELETE FROM runs WHERE automation_id IN (${placeholders(excludedAutomations)})`,
    excludedAutomations,
  );
}
const excludedStatuses = flags["exclude-status"];
if (excludedStatuses.length > 0) {
  const keptRuns = flags["keep-run"].map(Number).filter(Number.isInteger);
  db.run(
    `DELETE FROM runs WHERE status IN (${placeholders(excludedStatuses)})` +
      (keptRuns.length > 0 ? ` AND id NOT IN (${keptRuns.map(() => "?").join(", ")})` : ""),
    [...excludedStatuses, ...keptRuns],
  );
}
db.run("DELETE FROM run_stages WHERE run_id NOT IN (SELECT id FROM runs)");
db.run("DELETE FROM run_artifacts WHERE run_id IS NULL OR run_id NOT IN (SELECT id FROM runs)");
db.run("DELETE FROM run_artifact_uploads WHERE artifact_id NOT IN (SELECT id FROM run_artifacts)");
db.run(`DELETE FROM agent_prs WHERE repo IS NULL OR repo NOT IN (${placeholders(repos)})`, repos);
const automationIds = keptAutomations.map((automation) => String(automation.id));
db.run(
  `DELETE FROM automation_schedules WHERE automation_id NOT IN (${placeholders(automationIds)})`,
  automationIds,
);
const tables = db
  .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
  .all()
  .map((row) => row.name);
for (const table of tables) {
  if (!KEPT_TABLES.has(table)) db.run(`DELETE FROM "${table.replace(/"/g, '""')}"`);
}

// Drop artifacts that quote an excluded run, in their metadata or their file.
let quoting = 0;
for (const row of db
  .query<Record<string, string | null>, []>("SELECT * FROM run_artifacts")
  .all()) {
  const file = join(artifactsFrom, String(row.id));
  const body = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (![row.scope, row.metadata, row.publication, body].some((v) => quotes.mentions(v ?? ""))) {
    continue;
  }
  db.run("DELETE FROM run_artifact_uploads WHERE artifact_id = ?", [String(row.id)]);
  db.run("DELETE FROM run_artifacts WHERE id = ?", [String(row.id)]);
  quoting += 1;
}

/** Redact one stored value; JSON is rewritten string by string so it stays valid. */
function redactColumn(value: string): string {
  if (/^\s*[[{]/.test(value)) {
    try {
      const parsed: unknown = JSON.parse(value);
      const redacted = JSON.stringify(quotes.redactValue(parsed));
      return redacted === JSON.stringify(parsed) ? value : redacted;
    } catch {
      // Not JSON after all.
    }
  }
  return quotes.redact(value);
}

/** Store a redacted value, keeping the row when a unique column now collides. */
function setRedacted(table: string, column: string, value: string, rowid: number): void {
  const update = `UPDATE ${table} SET "${column}" = ? WHERE rowid = ?`;
  try {
    db.run(update, [value, rowid]);
  } catch (error) {
    if (!String((error as { code?: unknown }).code).startsWith("SQLITE_CONSTRAINT")) throw error;
    db.run(update, [`${value} ${rowid}`, rowid]);
  }
}

for (const table of KEPT_TABLES) {
  if (table === "sqlite_sequence" || !tables.includes(table)) continue;
  for (const row of db
    .query<Record<string, unknown>, []>(`SELECT rowid AS _rowid, * FROM ${table}`)
    .all()) {
    for (const [column, value] of Object.entries(row)) {
      if (typeof value !== "string" || STRUCTURAL_COLUMNS[table]?.includes(column)) continue;
      const redacted = redactColumn(value);
      if (redacted === value) continue;
      setRedacted(table, column, redacted, row._rowid as number);
    }
  }
}
db.run("VACUUM"); // drop the deleted and redacted rows' pages too
const runIds = new Set(
  db
    .query<{ id: number }, []>("SELECT id FROM runs")
    .all()
    .map((row) => row.id),
);
const artifactIds = db
  .query<{ id: string }, []>("SELECT id FROM run_artifacts")
  .all()
  .map((row) => row.id);
db.close();

// ---------------------------------------------------------------------------
// Transcripts and artifacts of kept runs only
// ---------------------------------------------------------------------------

// Strictly by run id: a transcript matched only by task key could belong to
// another repository's task with the same key.
const logsTo = join(to, "logs", "harness");
mkdirSync(logsTo, { recursive: true });
let logs = 0;
for (const name of existsSync(logsFrom) ? readdirSync(logsFrom) : []) {
  const runId = /__run(\d+)__/.exec(name)?.[1];
  if (!runId || !runIds.has(Number(runId))) continue;
  if (quotes.mentions(name) || quotes.mentions(readFileSync(join(logsFrom, name), "utf8"))) {
    quoting += 1;
    continue;
  }
  copyFileSync(join(logsFrom, name), join(logsTo, name));
  logs += 1;
}

const artifactsTo = join(to, "artifacts", storeDir(flags["db-path-as"] ?? targetDb));
mkdirSync(artifactsTo, { recursive: true });
let artifacts = 0;
for (const id of artifactIds) {
  if (existsSync(join(artifactsFrom, id))) {
    copyFileSync(join(artifactsFrom, id), join(artifactsTo, id));
    artifacts += 1;
  }
}

console.log(
  `Copied ${runIds.size} runs, ${logs} transcripts, ${artifacts} artifact files, ` +
    `${keptAutomations.length} automations for ${[...repoNames].join(", ")} into ${to}`,
);
console.log(
  `Excluded ${sensitiveRuns} runs as sensitive; ` +
    `dropped ${quoting} transcripts/artifacts of other runs that mention them`,
);
if (uncheckedRuns.length > 0) {
  console.log(
    `Also excluded ${uncheckedRuns.length} runs with no ticket title to check for the [Security] ` +
      `tag. Review them and use --include-untitled <id> to export one: ` +
      uncheckedRuns.sort((a, b) => a - b).join(", "),
  );
}
