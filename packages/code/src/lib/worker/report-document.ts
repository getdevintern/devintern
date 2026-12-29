/**
 * The data of `devintern worker report`, also its `--json` document. It may be
 * handed to a client: everything a row says about the work comes from the pull
 * request on the code host, never from the stored task.
 */

import type { ChangeText } from "../code-host/change-texts";
import type { CodeHostRepository } from "../code-host/provider";
import { escapeRegExp } from "../report/redact";
import type { RepositoryPrs } from "../state/agent-pr-stats";
import type { AgentPrWork, WorkKind } from "../state/agent-pr-work";
import { AD_HOC_KEY_PREFIX } from "../state/run-lineage";
import type { AgentPr } from "../state/worker-state";
import { CONFIDENTIAL_SUMMARY, isConfidentialChange } from "../task/confidential";
import { dayFormatter } from "./report-period";
import type { ReportPeriod } from "./report-period";

export interface ReportTicket {
  key: string;
  url: string | null;
}

export interface ReportRow {
  number: number;
  url: string;
  /** From the code host; null when it could not be read. */
  title: string | null;
  /** Why the work was done; `requested` when that is not known. */
  kind: WorkKind;
  /** Null unless the task came from a tracker and the pull request itself names it. */
  ticket: ReportTicket | null;
  /** Merged, opened, or closed on this day, in the report's timezone. */
  date: string;
}

export interface WorkerReport {
  schema: "devintern.worker-report";
  version: 1;
  repository: { name: string; provider: CodeHostRepository["provider"]; project: string };
  period: ReportPeriod;
  counts: {
    merged: number;
    /** The merged rows of each kind. */
    mergedByKind: Record<WorkKind, number>;
    /** Distinct tickets of the merged rows; null when titles of requested merged rows are missing. */
    tickets: number | null;
    /** Null for a period that has ended. */
    waiting: number | null;
    closed: number;
  };
  merged: ReportRow[];
  waiting: ReportRow[] | null;
  closed: ReportRow[];
  /** Rows without a title. */
  missingTitles: number;
}

/** Whether published text names a task key as a word of its own. */
function namesTask(text: string, key: string): boolean {
  // An issue number alone could be any number in the text.
  const before = /^\d+$/.test(key) ? "(?:[#[/]|\\bTask )" : "(?<![\\p{L}\\p{N}_-])";
  return new RegExp(`${before}${escapeRegExp(key)}(?![\\p{L}\\p{N}_]|-[\\p{L}\\p{N}])`, "u").test(
    text,
  );
}

function webUrl(url: string | undefined): string | null {
  return url && /^https?:\/\//i.test(url) ? url : null;
}

/**
 * Whether the PR's task key is a tracker's. Without a run that says so, only a
 * key with a ticket link or the shape of a tracker's (`WEB-12`, `12`) counts:
 * scheduled runs and error monitors generate keys of their own.
 */
function hasTrackerKey(pr: AgentPr, work: AgentPrWork | undefined): boolean {
  if (!pr.taskKey || pr.taskKey.startsWith(AD_HOC_KEY_PREFIX)) return false;
  return (
    work?.fromTracker ??
    (webUrl(pr.ticketUrl) !== null || /^(?:[A-Z][A-Z0-9_]*-)?\d+$/.test(pr.taskKey))
  );
}

/** The title and ticket a row may show, judged by what the host publishes. */
function publicDetails(
  pr: AgentPr,
  text: ChangeText | undefined,
  work: AgentPrWork | undefined,
  env: Record<string, string | undefined>,
): Pick<ReportRow, "title" | "ticket"> {
  if (!text) return { title: null, ticket: null };
  // Its neutral title and body still name the key, which this reader need not learn.
  if (isConfidentialChange(text, env)) return { title: CONFIDENTIAL_SUMMARY, ticket: null };
  const key = pr.taskKey;
  const prefix = key ? `[${key}]` : "";
  const title = (
    prefix && text.title.startsWith(prefix) ? text.title.slice(prefix.length) : text.title
  )
    // Control characters, line breaks, and the zero-width spaces that break closing keywords.
    .replace(/\u200B/g, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();
  return {
    title: title || null,
    ticket:
      key && hasTrackerKey(pr, work) && namesTask(`${text.title}\n${text.body}`, key)
        ? { key, url: webUrl(pr.ticketUrl) }
        : null,
  };
}

/**
 * Build the report from registry rows and what the host returned for them.
 *
 * @param prs - The repository's PRs of the period
 * @param texts - Host titles and descriptions by number; absent ones stay unnamed
 * @param env - The repository's environment, for its confidential title tags
 */
export function buildWorkerReport(input: {
  name: string;
  repository: CodeHostRepository;
  period: ReportPeriod;
  prs: RepositoryPrs;
  texts: ReadonlyMap<number, ChangeText>;
  env: Record<string, string | undefined>;
}): WorkerReport {
  const { name, repository, period, prs, texts, env } = input;
  const dayOf = dayFormatter(period.timezone);
  const rows = (list: readonly AgentPr[], time: (pr: AgentPr) => number): ReportRow[] =>
    list.map((pr) => {
      const work = prs.work.get(pr.webUrl);
      return {
        number: pr.changeNumber,
        url: pr.webUrl,
        kind: work?.kind ?? "requested",
        ...publicDetails(pr, texts.get(pr.changeNumber), work, env),
        date: dayOf(time(pr)),
      };
    });

  const merged = rows(prs.merged, (pr) => pr.mergedAt ?? pr.updatedAt);
  const waiting = period.ended ? null : rows(prs.open, (pr) => pr.createdAt);
  const closed = rows(prs.closed, (pr) => pr.updatedAt);
  const ofKind = (kind: WorkKind) => merged.filter((row) => row.kind === kind);
  const missing = (list: readonly ReportRow[]) => list.filter((row) => row.title === null).length;
  return {
    schema: "devintern.worker-report",
    version: 1,
    repository: { name, provider: repository.provider, project: repository.projectPath },
    period,
    counts: {
      merged: merged.length,
      mergedByKind: {
        requested: ofKind("requested").length,
        error_fix: ofKind("error_fix").length,
        maintenance: ofKind("maintenance").length,
      },
      tickets:
        missing(ofKind("requested")) > 0
          ? null
          : new Set(merged.flatMap((row) => row.ticket?.key ?? [])).size,
      waiting: waiting?.length ?? null,
      closed: closed.length,
    },
    merged,
    waiting,
    closed,
    missingTitles: missing([...merged, ...(waiting ?? []), ...closed]),
  };
}
