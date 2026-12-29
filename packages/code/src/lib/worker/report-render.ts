/** The Markdown of `devintern worker report`. */

import type { WorkKind } from "../state/agent-pr-work";
import type { ReportPeriod } from "./report-period";
import type { ReportRow, WorkerReport } from "./report-document";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** `Dec 3`, or `Dec 3, 2026` with the year. */
function formatDay(day: string, withYear: boolean): string {
  const [year, month, date] = day.split("-").map(Number);
  const text = `${MONTHS[(month ?? 1) - 1]?.slice(0, 3)} ${date}`;
  return withYear ? `${text}, ${year}` : text;
}

function formatRange({ since, until }: ReportPeriod): string {
  if (since === until) return formatDay(until, true);
  const sameYear = since.slice(0, 4) === until.slice(0, 4);
  return `${formatDay(since, !sameYear)} to ${formatDay(until, true)}`;
}

/** `December 2026`, or the range of days. */
function periodName(period: ReportPeriod): string {
  if (!period.month) return formatRange(period);
  const [year, month] = period.month.split("-").map(Number);
  return `${MONTHS[(month ?? 1) - 1]} ${year}`;
}

/** Show text literally in a Markdown table cell or heading. */
function escapeText(text: string): string {
  return text.replace(
    /[\\`*[\]<|]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu,
    (character) => `\\${character}`,
  );
}

/** A link whose address cannot end the link or the table cell. */
function link(label: string, url: string): string {
  const address = url.replace(
    /[()|<>\\\s]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
  return `[${label}](${address})`;
}

function count(amount: number, noun: string): string {
  return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
}

/** What the host calls a pull request, and the sign before its number. */
function changeWords(report: WorkerReport): { noun: string; sign: string } {
  return report.repository.provider === "gitlab"
    ? { noun: "merge request", sign: "!" }
    : { noun: "pull request", sign: "#" };
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Whether all merged work was requested, so that the report need not say why it was done. */
function isAllRequested({ counts }: WorkerReport): boolean {
  return counts.mergedByKind.requested === counts.merged;
}

/** What merged; the first sentence names what is counted. */
function mergedSentences(report: WorkerReport, noun: string): string[] {
  const { merged, mergedByKind, tickets: ticketCount } = report.counts;
  const tickets = ticketCount ? `, for ${count(ticketCount, "ticket")}` : "";
  if (merged === 0) return [`No ${noun}s merged.`];
  if (isAllRequested(report)) return [`${count(merged, noun)} merged${tickets}.`];
  const { requested, error_fix: fixes, maintenance } = mergedByKind;
  const parts: [number, string][] = [
    [requested, `merged for requested work${tickets}`],
    [
      fixes,
      fixes === 1 ? "fixed an error found by monitoring" : "fixed errors found by monitoring",
    ],
    [maintenance, `${maintenance === 1 ? "was" : "were"} scheduled maintenance`],
  ];
  return parts
    .filter(([amount]) => amount > 0)
    .map(([amount, what], index) => `${index === 0 ? count(amount, noun) : amount} ${what}.`);
}

function summary(report: WorkerReport, noun: string): string {
  const { counts } = report;
  const sentences = mergedSentences(report, noun);
  if (counts.waiting) {
    sentences.push(`${counts.waiting} ${counts.waiting === 1 ? "is" : "are"} waiting for review.`);
  }
  if (counts.closed) {
    sentences.push(
      `${counts.closed} ${counts.closed === 1 ? "was" : "were"} closed without merging.`,
    );
  }
  return sentences.join(" ");
}

function section(
  report: WorkerReport,
  heading: string,
  dateHeading: string,
  rows: readonly ReportRow[] | null,
  withTickets = true,
): string[] {
  if (!rows?.length) return [];
  const { noun, sign } = changeWords(report);
  const year = report.period.until.slice(0, 4);
  const cells = rows.map(({ date, title, ticket, number, url }) => {
    const change = title === null ? `${capitalized(noun)} ${sign}${number}` : escapeText(title);
    const key = ticket ? escapeText(ticket.key) : "";
    return [
      formatDay(date, date.slice(0, 4) !== year),
      change,
      ...(withTickets ? [ticket?.url ? link(key, ticket.url) : key] : []),
      link(`${sign}${number}`, url),
    ];
  });
  const headings = [dateHeading, "Change", ...(withTickets ? ["Ticket"] : []), capitalized(noun)];
  return [
    "",
    `## ${heading}`,
    "",
    ...[headings, headings.map(() => "---"), ...cells].map((row) => `| ${row.join(" | ")} |`),
  ];
}

/** The merged list, split by why the work was done unless all of it was requested. */
function mergedSections(report: WorkerReport): string[] {
  if (isAllRequested(report)) return section(report, "Merged", "Date", report.merged);
  const ofKind = (kind: WorkKind) => report.merged.filter((row) => row.kind === kind);
  return [
    ...section(report, "Requested work", "Date", ofKind("requested")),
    ...section(report, "Error fixes", "Date", ofKind("error_fix"), false),
    ...section(report, "Scheduled maintenance", "Date", ofKind("maintenance"), false),
  ];
}

/** Render the report; a period without any pull request is one sentence. */
export function renderWorkerReport(report: WorkerReport): string {
  const { counts, period, repository } = report;
  const { noun } = changeWords(report);
  const range = `${formatRange(period)} (${period.timezone})`;
  if (counts.merged + (counts.waiting ?? 0) + counts.closed === 0) {
    return `DevIntern has no ${noun}s to report in ${escapeText(repository.project)}, ${range}.\n`;
  }
  return [
    `# ${escapeText(repository.name)}: delivered ${period.month ? "in " : ""}${periodName(period)}`,
    "",
    summary(report, noun),
    ...mergedSections(report),
    ...section(report, "Waiting for review", "Opened", report.waiting),
    ...section(report, "Closed without merging", "Closed", report.closed),
    "",
    `${capitalized(noun)}s opened by DevIntern in ${escapeText(repository.project)}, ${range}.`,
    "",
  ].join("\n");
}
