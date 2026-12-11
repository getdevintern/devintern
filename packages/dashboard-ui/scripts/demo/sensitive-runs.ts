/**
 * Which runs of a workspace database are security-sensitive and must stay out
 * of the public demo (used by `copy-workspace.ts`).
 *
 * A run is sensitive when its automation id contains `security`, one of its
 * titles is tagged `[Security]`, its description is marked as a security
 * issue, or the operator names it (`--exclude-run`, `--exclude-task`).
 * The tag also counts in a stage summary, a title in stage detail, the outcome
 * reason, and the opening headings of the run's artifacts.
 *
 * `runs` has no title column, so titles come from the description (frontmatter
 * `title:`, headings, first line), `injected_tasks.title`, the tickets recorded
 * in `run_outputs`, stage summaries, and artifact titles. A tracker ticket's
 * title is only in its saved prompts and transcripts (`prompt-titles.ts`). A
 * run that saved neither may have no recoverable title, so its tag cannot be
 * checked: it is excluded too, unless the operator reviewed it
 * (`--include-untitled`).
 *
 * Sensitivity spreads to runs with the same task key or pull request in the
 * same repository, and to runs an excluded run delegated or filed.
 */

import type { Database } from "bun:sqlite";

export function isSecurityAutomation(id: unknown): boolean {
  return /security/i.test(String(id ?? ""));
}

const SECURITY_TAG = /\[\s*security\b[^\]\n]{0,40}\]/i;
/** `Severity: High`, `Severity - High`, `Severity High`, a table cell, or a bare heading. */
const SEVERITY_LINE =
  /^[\s>*_#|-]*severity(?:[\s*_]*(?:[:|=\u2013\u2014]|-(?=[\s*_])|$)|[\s*_]+(?:is[\s*_]+)?(?:critical|high|medium|moderate|low|[PS][0-4])\b)/im;
const SECURITY_WORDING =
  /secur|vulnerab|exploit|attack|malicious|\bCVE-\d|\bCWE-\d|\b(?:XSS|CSRF|SSRF|RCE|IDOR)\b|injection|traversal|escalation|bypass|sandbox escape|(?:secret|credential|token|password|data)s?\b.{0,20}(?:leak|expos|disclos|stolen|theft)|(?:leak|expos|disclos|steal)\w*\b.{0,20}(?:secret|credential|token|password)|unauthori[sz]ed/i;
/**
 * A line that classifies the whole ticket, e.g. `Type: Security`,
 * `Security issue: ...`, or `## Security issue`.
 */
const SECURITY_MARKER =
  /^[\s>*_-]*(?:type|category|labels?|kind|class(?:ification)?)[\s*_]*:.*\b(?:security|vulnerability)\b|^(?:#{1,6}\s*security (?:issue|vulnerability|bug|finding|advisory)\b|[\s>*_-]*security (?:issue|vulnerability|bug|finding|advisory)[\s*_]*:)/im;
/** The same classification as an emphasised line of its own: `**Security issue**`. */
const EMPHASISED_MARKER =
  /^[ \t>-]*(\*{1,3}|_{1,3})[ \t]*security (?:issue|vulnerability|bug|finding|advisory)[ \t.!]*\1[ \t.!]*\r?$/im;

function isMarkedSecurityIssue(description: string): boolean {
  return (
    SECURITY_MARKER.test(description) ||
    EMPHASISED_MARKER.test(description) ||
    (SEVERITY_LINE.test(description) && SECURITY_WORDING.test(description))
  );
}

/** A title to search other output for. */
export interface Title {
  text: string;
  /** Recorded as a title, as opposed to guessed from a description's heading or first line. */
  explicit: boolean;
}

interface DescriptionTitles {
  titles: Title[];
  /** Every line that reads as a title, for the `[Security]` tag. */
  headings: string[];
}

function descriptionTitles(description: string): DescriptionTitles {
  const fenced = /^\s*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(description);
  const frontmatter = fenced
    ? /^title:[ \t]*(.+)$/m
        .exec(fenced[1]!)?.[1]
        ?.trim()
        .replace(/^(["'])(.*)\1$/, "$2")
    : undefined;
  const lines = description
    .slice(fenced?.[0].length ?? 0)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const first = lines[0]?.replace(/^#{1,6}\s+/, "");
  const titles: Title[] = [];
  if (frontmatter) titles.push({ text: frontmatter, explicit: true });
  // A guess, even as a heading: many descriptions open with `# Summary`.
  if (first) titles.push({ text: first, explicit: false });
  const headings = lines.filter((line) => /^#{1,6}\s/.test(line));
  return { titles, headings: [...headings, ...titles.map((title) => title.text)] };
}

type Row = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** All rows of a table, or none when an older database lacks it. */
function rows(db: Database, table: string): Row[] {
  const exists = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return exists ? (db.query(`SELECT * FROM ${table}`).all() as Row[]) : [];
}

function parseObject(raw: unknown): Row {
  try {
    const parsed: unknown = JSON.parse(text(raw));
    return typeof parsed === "object" && parsed !== null ? (parsed as Row) : {};
  } catch {
    return {};
  }
}

interface Run {
  id: number;
  repo: string;
  keys: string[];
  prs: string[];
  prUrl: string;
  automationId: string;
  description: string;
  /** Ticket titles recovered from the run's saved prompts and transcripts. */
  promptTitles: string[];
  /**
   * Stage summaries and detail titles, the outcome reason, artifact titles and
   * headings: checked for the tag, too generic to search for.
   */
  labels: string[];
}

/** A ticket or ad-hoc task another table knows about. */
interface Ticket {
  key: string;
  title: string;
  body: string;
  /** Run that delegated or filed it. */
  parentRunId?: number;
}

function readTickets(db: Database): Ticket[] {
  const injected = rows(db, "injected_tasks").map((row) => ({
    key: text(row.task_key),
    title: text(row.title),
    body: text(row.body),
    ...(typeof row.parent_run_id === "number" ? { parentRunId: row.parent_run_id } : {}),
  }));
  const outputs = rows(db, "run_outputs").map((row) => {
    const record = parseObject(row.data);
    return {
      key: text(row.ref_key) || text(record.key) || text(record.taskKey),
      title: text(row.title) || text(record.title),
      body: "",
      ...(typeof row.run_id === "number" ? { parentRunId: row.run_id } : {}),
    };
  });
  return [...injected, ...outputs];
}

const TITLE_FIELDS = new Set(["title", "prtitle", "summary"]);

/** Strings stored under a title-like key, at any depth of a stage's detail. */
function detailTitles(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, entry]) =>
    typeof entry === "string" && TITLE_FIELDS.has(key.toLowerCase())
      ? [entry]
      : detailTitles(entry),
  );
}

function readRuns(
  db: Database,
  { canonicalRepo, promptTitles, artifactHeadings }: SensitivityOptions,
): Run[] {
  const labels = new Map<unknown, string[]>();
  const label = (runId: unknown, value: unknown) => {
    if (!text(value)) return;
    const list = labels.get(runId) ?? [];
    list.push(text(value));
    labels.set(runId, list);
  };
  for (const stage of rows(db, "run_stages")) {
    label(stage.run_id, stage.summary);
    for (const title of detailTitles(parseObject(stage.detail))) label(stage.run_id, title);
  }
  for (const artifact of rows(db, "run_artifacts")) {
    label(artifact.run_id, parseObject(artifact.metadata).title);
  }
  return rows(db, "runs").map((row) => {
    const repo = canonicalRepo(text(row.repo));
    const prUrl = text(row.pr_url);
    return {
      id: Number(row.id),
      repo,
      keys: [text(row.task_key), text(row.ticket_key)].filter(Boolean),
      prs: [
        ...(typeof row.pr_number === "number" ? [`${repo}#${row.pr_number}`] : []),
        ...(prUrl ? [prUrl] : []),
      ],
      prUrl,
      automationId: text(row.automation_id),
      description: text(row.task_description),
      promptTitles: promptTitles.get(Number(row.id)) ?? [],
      labels: [
        ...(labels.get(row.id) ?? []),
        ...(artifactHeadings.get(Number(row.id)) ?? []),
        text(row.outcome_reason),
      ],
    };
  });
}

const isSensitiveTicket = (ticket: Ticket): boolean =>
  SECURITY_TAG.test(ticket.title) ||
  descriptionTitles(ticket.body).headings.some((line) => SECURITY_TAG.test(line)) ||
  isMarkedSecurityIssue(ticket.body);

function isSensitiveRun(run: Run): boolean {
  return (
    isSecurityAutomation(run.automationId) ||
    [...descriptionTitles(run.description).headings, ...run.promptTitles, ...run.labels].some(
      (line) => SECURITY_TAG.test(line),
    ) ||
    isMarkedSecurityIssue(run.description)
  );
}

export interface SensitivityOptions {
  /** Maps a `repo` value (workspace name or host path) to one identity per repository. */
  canonicalRepo: (repo: string) => string;
  excludeRuns: readonly string[];
  excludeTasks: readonly string[];
  /** Runs the operator reviewed, to export although no ticket title was found. */
  includeUntitled: readonly string[];
  /** Ticket titles by run id, see `readPromptTitles`. */
  promptTitles: ReadonlyMap<number, string[]>;
  /** Opening headings of each run's artifacts, see `readArtifactHeadings`. */
  artifactHeadings: ReadonlyMap<number, string[]>;
}

export interface Sensitivity {
  /** Every excluded run. */
  runIds: Set<number>;
  /** Whether a pull request registry row belongs to an excluded run or task. */
  excludesPr: (row: { repo: string; prNumber: number; url: string; taskKey: string }) => boolean;
  /** Strings that must not appear anywhere in the export. */
  taskKeys: string[];
  titles: Title[];
  prUrls: string[];
  /**
   * The part of `runIds` excluded only because no ticket title was found, so the
   * `[Security]` tag could not be checked (and runs related to those).
   */
  uncheckedRunIds: Set<number>;
}

/** A flag naming nothing is most likely a typo that would publish the run it meant. */
function checkFlags(
  runs: Run[],
  knownKeys: Set<string>,
  { excludeRuns, excludeTasks, includeUntitled }: SensitivityOptions,
): void {
  const ids = new Set(runs.map((run) => String(run.id)));
  for (const id of excludeRuns) {
    if (!ids.has(id)) throw new Error(`--exclude-run ${id}: no such run`);
  }
  for (const id of includeUntitled) {
    if (!ids.has(id)) throw new Error(`--include-untitled ${id}: no such run`);
  }
  for (const key of excludeTasks) {
    if (!knownKeys.has(key.toLowerCase())) throw new Error(`--exclude-task ${key}: no such task`);
  }
}

/** Everything known to be sensitive so far; grows until nothing new is related. */
class ExcludedSet {
  readonly runIds = new Set<number>();
  /** `<repo>\n<lowercased key>` */
  readonly repoKeys = new Set<string>();
  /** Lowercased keys excluded in every repository (named by the operator or a ticket). */
  readonly anyRepoKeys = new Set<string>();
  readonly prs = new Set<string>();

  hasKey(repo: string, key: string): boolean {
    const lower = key.toLowerCase();
    return this.anyRepoKeys.has(lower) || this.repoKeys.has(`${repo}\n${lower}`);
  }

  isRelated(run: Run): boolean {
    return (
      run.keys.some((key) => this.hasKey(run.repo, key)) || run.prs.some((pr) => this.prs.has(pr))
    );
  }

  add(run: Run): void {
    this.runIds.add(run.id);
    for (const key of run.keys) this.repoKeys.add(`${run.repo}\n${key.toLowerCase()}`);
    for (const pr of run.prs) this.prs.add(pr);
  }
}

interface PrRow {
  repo: string;
  prNumber: number;
  url: string;
  taskKey: string;
}

const matchesPr = (excluded: ExcludedSet, repo: string, pr: PrRow): boolean =>
  excluded.prs.has(`${repo}#${pr.prNumber}`) ||
  excluded.prs.has(pr.url) ||
  (pr.taskKey !== "" && excluded.hasKey(repo, pr.taskKey));

/** Add related runs and pull requests until a pass finds nothing new. */
function spread(
  excluded: ExcludedSet,
  runs: Run[],
  tickets: Ticket[],
  prRows: PrRow[],
  canonicalRepo: (repo: string) => string,
): void {
  const size = () =>
    excluded.runIds.size + excluded.prs.size + excluded.repoKeys.size + excluded.anyRepoKeys.size;
  let before: number;
  do {
    before = size();
    for (const ticket of tickets) {
      if (ticket.key && excluded.runIds.has(ticket.parentRunId ?? Number.NaN)) {
        excluded.anyRepoKeys.add(ticket.key.toLowerCase());
      }
    }
    // A registry row links a task key to its pull request in both directions.
    for (const pr of prRows) {
      const repo = canonicalRepo(pr.repo);
      if (!matchesPr(excluded, repo, pr)) continue;
      excluded.prs.add(`${repo}#${pr.prNumber}`);
      if (pr.url) excluded.prs.add(pr.url);
      if (pr.taskKey) excluded.repoKeys.add(`${repo}\n${pr.taskKey.toLowerCase()}`);
    }
    for (const run of runs) {
      if (excluded.runIds.has(run.id) || excluded.isRelated(run)) excluded.add(run);
    }
  } while (size() !== before);
}

/**
 * Runs with a task key whose ticket title is recorded nowhere. A title found for
 * one run covers its task and pull request (reviews, CI fixes), and so does the
 * operator having reviewed one.
 */
function findUntitledRuns(
  runs: Run[],
  tickets: Ticket[],
  prRows: PrRow[],
  { canonicalRepo, includeUntitled }: SensitivityOptions,
): Run[] {
  const id = (repo: string, key: string) => `${repo}\n${key.toLowerCase()}`;
  const reviewed = new Set(includeUntitled.map(Number));
  const titled = runs.filter(
    (run) =>
      reviewed.has(run.id) ||
      run.promptTitles.length > 0 ||
      descriptionTitles(run.description).titles.some((title) => title.explicit),
  );
  const titledKeys = new Set(titled.flatMap((run) => run.keys.map((key) => id(run.repo, key))));
  const ticketKeys = new Set(
    tickets.filter((ticket) => ticket.title).map((ticket) => ticket.key.toLowerCase()),
  );
  const hasTitle = (repo: string, key: string) =>
    ticketKeys.has(key.toLowerCase()) || titledKeys.has(id(repo, key));
  const titledPrs = new Set([
    ...titled.flatMap((run) => run.prs),
    ...runs.filter((run) => run.keys.some((key) => hasTitle(run.repo, key))).flatMap((r) => r.prs),
    ...prRows
      .filter((pr) => pr.taskKey && hasTitle(canonicalRepo(pr.repo), pr.taskKey))
      .flatMap((pr) => [`${canonicalRepo(pr.repo)}#${pr.prNumber}`, pr.url].filter(Boolean)),
  ]);
  return runs.filter(
    (run) =>
      run.keys.length > 0 &&
      !run.automationId &&
      !reviewed.has(run.id) &&
      !run.keys.some((key) => hasTitle(run.repo, key)) &&
      !run.prs.some((pr) => titledPrs.has(pr)),
  );
}

/**
 * Find the sensitive runs of a workspace database, across all repositories:
 * an exported run may quote one that would not have been exported anyway.
 *
 * @param db - Source database (only read)
 * @param options - Repository identity and the operator's exclusions
 */
export function findSensitiveRuns(db: Database, options: SensitivityOptions): Sensitivity {
  const { canonicalRepo } = options;
  const runs = readRuns(db, options);
  const tickets = readTickets(db);
  const prRows: PrRow[] = rows(db, "agent_prs").map((row) => ({
    repo: text(row.repo),
    prNumber: Number(row.pr_number),
    url: text(row.web_url),
    taskKey: text(row.task_key),
  }));
  checkFlags(
    runs,
    new Set(
      [
        ...runs.flatMap((run) => run.keys),
        ...tickets.map((ticket) => ticket.key),
        ...prRows.map((pr) => pr.taskKey),
      ].map((key) => key.toLowerCase()),
    ),
    options,
  );

  const excluded = new ExcludedSet();
  for (const key of options.excludeTasks) excluded.anyRepoKeys.add(key.toLowerCase());
  for (const ticket of tickets) {
    if (ticket.key && isSensitiveTicket(ticket)) {
      excluded.anyRepoKeys.add(ticket.key.toLowerCase());
    }
  }
  const named = new Set(options.excludeRuns.map(Number));
  for (const run of runs) {
    if (named.has(run.id) || isSensitiveRun(run)) excluded.add(run);
  }
  spread(excluded, runs, tickets, prRows, canonicalRepo);
  const matched = new Set(excluded.runIds);
  // When unsure, exclude: an unchecked title may carry the tag.
  for (const run of findUntitledRuns(runs, tickets, prRows, options)) excluded.add(run);
  spread(excluded, runs, tickets, prRows, canonicalRepo);

  const sensitive = runs.filter((run) => excluded.runIds.has(run.id));
  const related = tickets.filter((ticket) => excluded.anyRepoKeys.has(ticket.key.toLowerCase()));
  const keys = new Set([
    ...sensitive.flatMap((run) => run.keys),
    ...related.map((ticket) => ticket.key),
    ...options.excludeTasks,
    ...prRows
      .filter((pr) => matchesPr(excluded, canonicalRepo(pr.repo), pr))
      .map((pr) => pr.taskKey),
  ]);
  const titled = tickets.filter(
    (ticket) =>
      isSensitiveTicket(ticket) ||
      [...keys].some((key) => key.toLowerCase() === ticket.key.toLowerCase()),
  );
  return {
    runIds: excluded.runIds,
    excludesPr: (pr) => matchesPr(excluded, canonicalRepo(pr.repo), pr),
    taskKeys: [...keys].filter(Boolean),
    titles: [
      ...sensitive.flatMap((run) => [
        ...run.promptTitles.map((title) => ({ text: title, explicit: true })),
        ...descriptionTitles(run.description).titles,
      ]),
      ...titled.flatMap((ticket) => [
        { text: ticket.title, explicit: true },
        ...descriptionTitles(ticket.body).titles,
      ]),
    ],
    prUrls: [...new Set(sensitive.map((run) => run.prUrl).filter(Boolean))],
    uncheckedRunIds: new Set([...excluded.runIds].filter((id) => !matched.has(id))),
  };
}
