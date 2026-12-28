/**
 * The data of `devintern worker report`, also its `--json` document. It may be
 * handed to a client: everything a row says about the work comes from the pull
 * request on the code host, never from the stored task.
 */

import type { ChangeText } from "../code-host/change-texts";
import type { CodeHostRepository } from "../code-host/provider";
import { escapeRegExp } from "../report/redact";
import type { RepositoryPrs } from "../state/agent-pr-stats";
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
  /** Null unless the pull request itself names the ticket. */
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
    /** Distinct tickets of the merged rows; null when titles of merged rows are missing. */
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

/** The title and ticket a row may show, judged by what the host publishes. */
function publicDetails(
  pr: AgentPr,
  text: ChangeText | undefined,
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
  // An ad-hoc task's generated key names no ticket.
  const isTicket = key !== undefined && !key.startsWith("local-");
  return {
    title: title || null,
    ticket:
      isTicket && namesTask(`${text.title}\n${text.body}`, key)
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
    list.map((pr) => ({
      number: pr.changeNumber,
      url: pr.webUrl,
      ...publicDetails(pr, texts.get(pr.changeNumber), env),
      date: dayOf(time(pr)),
    }));

  const merged = rows(prs.merged, (pr) => pr.mergedAt ?? pr.updatedAt);
  const waiting = period.ended ? null : rows(prs.open, (pr) => pr.createdAt);
  const closed = rows(prs.closed, (pr) => pr.updatedAt);
  const missing = (list: readonly ReportRow[]) => list.filter((row) => row.title === null).length;
  return {
    schema: "devintern.worker-report",
    version: 1,
    repository: { name, provider: repository.provider, project: repository.projectPath },
    period,
    counts: {
      merged: merged.length,
      tickets:
        missing(merged) > 0 ? null : new Set(merged.flatMap((row) => row.ticket?.key ?? [])).size,
      waiting: waiting?.length ?? null,
      closed: closed.length,
    },
    merged,
    waiting,
    closed,
    missingTitles: missing([...merged, ...(waiting ?? []), ...closed]),
  };
}
