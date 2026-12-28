import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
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
import { DashboardData, handleAgentPrs } from "../../../code/src/lib/observability/dashboard-api";
import { initInjectedTaskSchema } from "../../../code/src/lib/state/injected-tasks-schema";
import { RunStore } from "../../../code/src/lib/state/run-recorder";
import { CONFIDENTIAL_SUMMARY } from "../../../code/src/lib/task/confidential";
import { TaskFormatter } from "../../../code/src/lib/task/formatter";
import { WorkerState } from "../../../code/src/lib/state/worker-state";
import { createScrubber, scrubJson } from "./scrub";

// Tests here spawn the export script; a loaded CI runner can take over 5s for one.
setDefaultTimeout(30_000);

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
  title?: string;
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
  // Tracker tickets as stored: body-only description, title only in the saved prompt.
  { id: 10, key: "PROJ-10", description: "Requests reach the handler without a session." },
  // Title only in a JSON-encoded transcript.
  { id: 11, key: "PROJ-11", description: "See the linked page." },
  // Excluded by its description; its title is only in the saved prompt.
  {
    id: 12,
    key: "PROJ-12",
    description: "# Summary\n\nSeverity: High\nAn attacker can replay.",
  },
  {
    id: 13,
    key: "PROJ-13",
    description: "Security issue: anyone can read other users' invoices.",
  },
  { id: 14, key: "PROJ-14", description: "An attacker can list accounts.\n\nSeverity - High" },
  // Filed by run 1; known only through `run_outputs`.
  { id: 15, key: "PROJ-15" },
  // Numeric key, as GitHub, GitLab, Azure DevOps, and Asana store it.
  { id: 16, key: "4521", description: "# [Security] Invoice download ignores the owner" },
  { id: 17, key: "45", description: "# [Security] Reset link never expires" },
  // Tagged only in stage detail, in the outcome reason, or in an artifact heading.
  { id: 18, key: "PROJ-18" },
  { id: 19, key: "PROJ-19" },
  { id: 40, key: "PROJ-40" },
  { id: 41, key: "PROJ-41", description: "**Security issue**\n\nAnyone can read invoices." },
  // Marked by a heading or a line alone, or a severity with access wording.
  { id: 43, key: "PROJ-43", description: "## Vulnerability\nAnyone can read files." },
  { id: 44, key: "PROJ-44", description: "Security: anyone can read invoices." },
  {
    id: 45,
    key: "PROJ-45",
    description: "Severity: High\nSession tokens never expire after logout.",
  },
  {
    id: 46,
    key: "PROJ-46",
    description: "Severity: Critical\nAny user can read other tenants' data without permission.",
  },
  // A long title, quoted cut short elsewhere.
  {
    id: 42,
    key: "PROJ-42",
    description: "# [Security] Password reset tokens stay valid after the account owner logs out",
  },
];

/** Conventional-commit titles and private bug reports, with runs related to them. */
const COMMIT_AND_REPORT: FixtureRun[] = [
  { id: 60, key: "local-60", description: "---\ntitle: 'fix(security): Bind relay nonce'\n---\n" },
  { id: 61, key: "local-61", description: "# security: Reject unsigned manifests" },
  { id: 62, key: "local-62" },
  { id: 63, key: "local-63", stageSummary: "feat: implement local-63 - fix(api,security)!: Cap" },
  { id: 64, key: "local-64", description: "Export crashed.\n\n- **Security report:** yes" },
  { id: 65, key: "local-65", pr: 650 },
  { id: 66, key: "local-66", description: "See https://devintern.com/admin/reports/3f2a-91" },
  { id: 67, key: "local-67" },
  // Related: same PR as run 65, and delegated by run 66.
  { id: 68, origin: "ci_fix", pr: 650 },
  { id: 69, key: "local-69" },
];
SENSITIVE.push(...COMMIT_AND_REPORT);

/** Titles stored with the run; no other record names these tasks. */
const STORED_TITLE: FixtureRun[] = [
  { id: 70, key: "local-70", title: CONFIDENTIAL_SUMMARY },
  { id: 71, key: "local-71", title: "[Security] Cache poisoning in proxy" },
];
SENSITIVE.push(...STORED_TITLE);

/** No ticket title anywhere, so the tag cannot be checked. */
const UNTITLED: FixtureRun[] = [
  { id: 50, key: "PROJ-50", pr: 500 },
  { id: 51, key: "PROJ-50" },
  { id: 52, origin: "ci_fix", pr: 500 },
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
  // Reads another task's prompt, and quotes titles of excluded tracker tickets.
  { id: 29, key: "PROJ-29", description: "Plain body." },
  // Look like the security commit and private report rules, but are neither.
  { id: 30, key: "PROJ-70", description: "Export crashed.\n\nSecurity report: no" },
  {
    id: 31,
    key: "PROJ-71",
    description:
      "# docs(report): Explain the `devintern report` command\n\n" +
      "It files a bug report, listed at `/admin/reports/<id>`.",
  },
  {
    id: 32,
    key: "PROJ-72",
    description: "# fix(ui): Align the security: label",
    stageSummary: "Security: no findings\n  - security: ok",
  },
  // Exported because its stored title could be checked.
  {
    id: 33,
    key: "local-33",
    title: "Group the settings",
    stageSummary: "Confidential change policy documented",
  },
];

const NUMERIC_QUOTES = [
  "work item 4521 merged",
  "https://dev.azure.com/acme/app/_workitems/edit/4521",
  "https://gitlab.com/acme/app/-/issues/4521",
  "https://app.asana.com/0/1/4521",
  "GH-4521 and AB#4521",
  '{"taskKey":"4521"}',
  "issue 45 is fixed",
  "see /_workitems/edit/45",
  "GH-45",
  '{"text":"{\\"ticketKey\\":\\"45\\"}"}',
  "Password reset tokens stay valid after the…",
  "feature/proj-x-password-reset-tokens-stay-valid-after-the-acc",
];

/** Text naming an excluded run that is recorded only on that run, or its PR. */
const RUN_ONLY_QUOTES = [
  "Admin cookie forgery in gateway",
  "Tenant isolation broken in search",
  "Upload endpoint runs arbitrary code",
  "Gateway trusts forwarded host header",
  "Stale grants survive role removal",
  "see https://github.com/acme/app/pull/77",
];

const QUOTE =
  "This week: PROJ-3 (Webhook signature is not\nchecked) merged; see feature/proj-2 and " +
  "session-cookie-readable-by-scripts. Also local-rotate-keys.";

const HARMLESS = "All test runs pass, auth works, no new findings.";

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
       status, task_title, task_description, started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      run.title ?? null,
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

/** The overview block of the agent prompt, as `formatTaskForAgent` writes it. */
const prompt = (key: string, summary: string): string =>
  TaskFormatter.formatTaskForAgent({
    key,
    summary,
    labels: [],
    components: [],
    linkedResources: [],
    relatedIssues: [],
    comments: [],
    attachments: [],
  } as unknown as Parameters<typeof TaskFormatter.formatTaskForAgent>[0]);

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
  for (const run of UNTITLED) addRun(db, run, `UNSEEN${run.id}X`);
  db.run("UPDATE runs SET outcome_reason = ? WHERE id = 24", [QUOTE]);
  db.run("UPDATE run_stages SET detail = ? WHERE run_id = 24", [JSON.stringify({ report: QUOTE })]);
  addArtifact(db, "quoting-artifact", 24, "Recent runs", QUOTE);
  addTranscript(24, "PROJ-24-quote", `{"text":"done:\\nPROJ-3 is merged"}`);
  // PROJ-30 and PR 300 must not be mistaken for PROJ-3 and PR 30.
  addArtifact(db, "lookalike", 20, "Notes", "PROJ-30 https://github.com/acme/app/pull/300");
  addArtifact(
    db,
    "prompt-10",
    10,
    "Verification prompt",
    prompt("PROJ-10", "[Security] Admin API skips auth"),
  );
  addTranscript(
    11,
    "PROJ-11-prompt",
    JSON.stringify({ text: prompt("PROJ-11", '[Security] "Export" leaks emails') }),
  );
  addArtifact(
    db,
    "prompt-12",
    12,
    "Verification prompt",
    prompt("PROJ-12", "Webhook nonce never verified"),
  );
  addArtifact(db, "prompt-21", 21, "Verification prompt", prompt("PROJ-21", "Fix chart legend"));
  addArtifact(db, "shipped", 29, "Notes", "Shipped: Webhook nonce never verified");
  addArtifact(db, "filed", 29, "Notes", "Filed: Sanitise archive paths");
  addArtifact(db, "foreign-prompt", 29, "Notes", prompt("PROJ-20", "[Security] not mine"));
  addArtifact(db, "prose", 29, "Notes", "Auto-review summary of the problem");
  db.run("UPDATE run_stages SET detail = ? WHERE run_id = 29", [
    JSON.stringify({ summary: "Wrote a summary", "PROJ-12": 1 }),
  ]);
  db.run(
    `INSERT INTO run_outputs (run_id, kind, ref_key, title, data, created_at)
     VALUES (1, 'tracker_issue', 'PROJ-15', 'Sanitise archive paths', '{}', 1)`,
  );
  // Each of these is recorded on one excluded run only, and quoted by run 20.
  db.run("UPDATE run_stages SET detail = ? WHERE run_id = 18", [
    JSON.stringify({
      pr: { prTitle: "[Security] Admin cookie forgery in gateway" },
      report: "SECRET18X",
    }),
  ]);
  addArtifact(db, "tagged-heading", 40, "Report", "# [Security] Tenant isolation broken in search");
  db.run("UPDATE run_stages SET summary = ? WHERE run_id = 9", [
    "[Security] Upload endpoint runs arbitrary code",
  ]);
  db.run("UPDATE run_stages SET detail = ? WHERE run_id = 2", [
    JSON.stringify({ pr: { prTitle: "Gateway trusts forwarded host header" } }),
  ]);
  addArtifact(db, "finding", 1, "Report", "# Stale grants survive role removal\n\nSECRET1X");
  RUN_ONLY_QUOTES.forEach((quote, index) =>
    addArtifact(db, `run-only-${index}`, 20, "Notes", quote),
  );
  // A PR of an excluded task, known only through the registry.
  addPr(db, 77, "PROJ-2");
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
  inject("local-62", "Security(relay): Pin the broker certificate", null);
  inject("local-65", "Fix the crash on export", null);
  db.run("UPDATE injected_tasks SET idempotency_key = 'bug-report-17' WHERE task_key = 'local-65'");
  inject("local-67", "Fix the crash on import", null);
  db.run(
    "UPDATE injected_tasks SET body = '# Bug report\n\n[Report](/admin/reports/18)' WHERE task_key = 'local-67'",
  );
  inject("local-69", "Follow up on the crash", 66);
  addArtifact(db, "commit-quote", 20, "Notes", "Shipped: Pin the broker certificate");
  addArtifact(db, "bug-report-prose", 20, "Notes", "Filed a bug report about colours");
  // An excluded title that equals a stage name.
  inject("local-short", "Implementation", null);
  // Every other task has a recorded title, so only the rule under test applies to it.
  const keys = new Set([...SENSITIVE, ...ORDINARY].flatMap((run) => run.key ?? []));
  for (const key of keys) {
    if (key.startsWith("local-") || key === "PROJ-15") continue;
    inject(key, `Neutral chore ${key}`, null);
  }
  db.run("UPDATE runs SET outcome_reason = 'merged: [Security] Fix token leak' WHERE id = 19");
  // Prose mentioning the tag, and a one-word tagged title: neither names anything to search for.
  db.run(
    "INSERT INTO run_stages (run_id, stage, status, summary, created_at) VALUES (1, 'review', 'succeeded', ?, 2)",
    ["The export now skips [Security] runs.\n[Security] findings."],
  );
  inject("local-auth", "[Security] Auth", null);
  // A heading an excluded security report shares with an ordinary one is boilerplate.
  addArtifact(db, "security-boilerplate", 1, "Report", "# Plan Implementation Output\n\nSECRET1X");
  addArtifact(db, "ordinary-boilerplate", 29, "Report", `# Plan Implementation Output\n\n${HARMLESS}`);
  addArtifact(db, "heading", 40, "Report", "# [Security] Session fixation in login\n\nSECRET40X");
  NUMERIC_QUOTES.forEach((quote, index) => addArtifact(db, `numeric-${index}`, 20, "Notes", quote));
  addArtifact(db, "numbers", 20, "Notes", "took 45 seconds, 145214 tokens, build 45210");
  db.run("UPDATE run_stages SET summary = ?, detail = ? WHERE run_id = 20", [
    "reviewed 4521",
    JSON.stringify({ taskKey: "45", issueNumber: 4521, seconds: 45 }),
  ]);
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
    ["[Security] ticket title found only in a saved prompt", 10],
    ["[Security] ticket title found only in a JSON transcript", 11],
    ["description under a generic heading", 12],
    ["`Security issue:` line", 13],
    ["`Severity - High` with security wording", 14],
    ["ticket filed by an excluded run", 15],
    ["[Security] tag on a numeric task key", 16],
    ["[Security] tag on a short numeric task key", 17],
    ["[Security] tag in a stage detail title", 18],
    ["[Security] tag in the outcome reason", 19],
    ["[Security] tag in an artifact heading", 40],
    ["emphasised `Security issue` line", 41],
    ["[Security] tag on a long title", 42],
    ["`Vulnerability` heading", 43],
    ["`Security:` line", 44],
    ["severity with session and token wording", 45],
    ["severity with tenant and permission wording", 46],
    ["`fix(security):` title", 60],
    ["`security:` title", 61],
    ["`security(scope):` title of a queued task", 62],
    ["security among several scopes, in a stage summary", 63],
    ["`Security report: yes` line", 64],
    ["`bug-report-` idempotency key", 65],
    ["private report link in the description", 66],
    ["private report link in the queued task body", 67],
    ["follow-up on the PR of a private report task", 68],
    ["task delegated by a private report run", 69],
    ["neutral stored title of a confidential task", 70],
    ["[Security] tag in the stored ticket title", 71],
  ])("excludes: %s", (_rule, id) => {
    expect(result.code).toBe(0);
    expect(exportedRunIds(result.to)).not.toContain(id);
  });

  test("keeps unrelated runs with their artifacts and pull requests", () => {
    expect(exportedRunIds(result.to)).toEqual(ORDINARY_IDS);
    const output = everything(result.to);
    for (const id of ORDINARY_IDS.filter((id) => id !== 24))
      expect(output).toContain(`PLAIN${id}X`);
    // The neutral title of an excluded run is not searched for.
    expect(output).toContain("Confidential change policy documented");
    expect(output).toContain("PROJ-30 https://github.com/acme/app/pull/300");
    const db = new Database(join(result.to, "state", "queue.db"), { readonly: true });
    expect(db.query("SELECT pr_number FROM agent_prs ORDER BY pr_number").all()).toEqual([
      { pr_number: 200 },
      { pr_number: 260 },
    ]);
    db.close();
  });

  test("/api/agent-prs of the copy has titles for exported pull requests only, scrubbed", () => {
    const data = new DashboardData({
      dbPath: join(result.to, "state", "queue.db"),
      workspaceDir: result.to,
      workingDir: result.to,
      logDirs: [],
    });
    const { body } = handleAgentPrs(data);
    data.close();
    const titles = (value: unknown) =>
      (value as { prs: { prNumber: number; title?: string }[] }).prs
        .map((pr) => [pr.prNumber, pr.title])
        .sort();
    expect(titles(body)).toEqual([
      [200, "Add dark mode toggle"],
      [260, "Rename the billing export"],
    ]);
    // What `snapshot.ts --scrub` does to every response.
    const { scrub } = createScrubber({ secretValues: [], deny: ["billing"] });
    expect(JSON.stringify(titles(scrubJson(body, scrub)))).not.toContain("billing");
  });

  test("leaves nothing of an excluded run anywhere in the output", () => {
    const output = everything(result.to);
    expect(output).not.toMatch(/SECRET/);
    expect(output).not.toMatch(/PROJ-[2359](?!\d)/i);
    expect(output).not.toMatch(/local-rotate-keys|local-harden-parser|auto-weekly-audit/);
    expect(output).not.toMatch(/session.cookie.readable|signature is not|leaked deploy key/i);
    expect(output).not.toMatch(/upload parser|token printed|security-review/i);
    expect(output).not.toMatch(/PROJ-1[0-5](?!\d)/i);
    expect(output).not.toMatch(/skips auth|leaks emails|nonce never|archive paths|other users/i);
    expect(output).not.toMatch(/acme\/app\/pull\/3[01](?!\d)/);
    expect(output).not.toMatch(/PROJ-(?:18|19|4[0-6])(?!\d)/);
    expect(output).not.toMatch(/ignores the owner|never expires|auth hole|session fixation/i);
    expect(output).not.toMatch(/password.reset.tokens/i);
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

  test("a generic heading does not blank unrelated text or JSON keys", () => {
    expect(everything(result.to)).toContain("Auto-review summary of the problem");
    const db = new Database(join(result.to, "state", "queue.db"), { readonly: true });
    const stage = db.query("SELECT detail FROM run_stages WHERE run_id = 29").get() as {
      detail: string;
    };
    expect(JSON.parse(stage.detail)).toEqual({ summary: "Wrote a summary" });
    db.close();
  });

  test("keeps text sharing only prose after the tag, a one-word title, or a report heading", () => {
    const stored = readdirSync(join(result.to, "artifacts"), { recursive: true }).map(String);
    expect(stored.some((name) => name.endsWith("ordinary-boilerplate"))).toBe(true);
    expect(everything(result.to)).toContain(`# Plan Implementation Output\n\n${HARMLESS}`);
  });

  test("drops another run's quotes of titles and PRs recorded only on excluded runs", () => {
    const stored = readdirSync(join(result.to, "artifacts"), { recursive: true }).map(String);
    expect(stored.filter((name) => name.includes("run-only-"))).toEqual([]);
    const output = everything(result.to);
    for (const quote of RUN_ONLY_QUOTES) expect(output).not.toContain(quote);
  });

  test("drops quotes of a title without its commit prefix, not every `bug report`", () => {
    const output = everything(result.to);
    expect(output).not.toContain("Pin the broker certificate");
    expect(output).toContain("Filed a bug report about colours");
  });

  test("drops artifacts quoting a numeric key or a shortened title", () => {
    const stored = readdirSync(join(result.to, "artifacts"), { recursive: true }).map(String);
    expect(stored.filter((name) => /numeric-\d/.test(name))).toEqual([]);
    expect(stored.some((name) => name.endsWith("numbers"))).toBe(true);
    const db = new Database(join(result.to, "state", "queue.db"), { readonly: true });
    const stage = db.query("SELECT summary, detail FROM run_stages WHERE run_id = 20").get() as {
      summary: string;
      detail: string;
    };
    expect(stage.summary).toBe("reviewed [excluded]");
    expect(JSON.parse(stage.detail)).toEqual({
      taskKey: "[excluded]",
      issueNumber: "[excluded]",
      seconds: 45,
    });
    db.close();
  });

  test("excludes runs with no ticket title, with their related runs, and lists them", () => {
    for (const { id } of UNTITLED) expect(exportedRunIds(result.to)).not.toContain(id);
    expect(result.out).toContain(`Also excluded ${UNTITLED.length} runs`);
    expect(result.out).toContain("to export one: 50, 51, 52");
    expect(everything(result.to)).not.toMatch(/UNSEEN|PROJ-50/);
  });

  test("--include-untitled exports a reviewed task, never a sensitive one", () => {
    const reviewed = copy("--include-untitled", "50", "--include-untitled", "2");
    expect(exportedRunIds(reviewed.to)).toEqual([...ORDINARY_IDS, 50, 51, 52]);
    const flagged = copy("--include-untitled", "50", "--exclude-run", "50");
    expect(exportedRunIds(flagged.to)).toEqual(ORDINARY_IDS);
  });

  test("redaction leaves fixed fields alone when a title equals their value", () => {
    const flagged = copy("--exclude-task", "local-short");
    const db = new Database(join(flagged.to, "state", "queue.db"), { readonly: true });
    expect(db.query("SELECT DISTINCT stage FROM run_stages").all()).toEqual([
      { stage: "implementation" },
    ]);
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
    ["--include-untitled", "999"],
  ])("%s naming nothing fails before writing", (flag, value) => {
    const failed = copy(flag, value);
    expect(failed.code).not.toBe(0);
    expect(failed.out).toContain("no such");
    expect(existsSync(failed.to)).toBe(false);
  });
});
