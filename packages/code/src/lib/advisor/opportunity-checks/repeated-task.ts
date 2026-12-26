/** `repeated-task`: people keep queuing the same task by hand, so a schedule could do it. */

import { createHash } from "crypto";

import { DAY_MS } from "../data";
import { dayOf, HISTORY_DAYS, readHandTasks } from "../history-store";
import type { HandTask } from "../history-store";
import type { OpportunityDraft } from "../types";
import type { OpportunityCheck } from "./check";

const ID = "repeated-task";
const MIN_TIMES = 4;
const MAX_TITLE_CHARS = 80;

const MONTH =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const DAY_NUMBER = "\\d{1,2}(?:st|nd|rd|th)?";
const DATES = [
  /\b\d{4}-\d{2}(?:-\d{2})?\b/g,
  new RegExp(`\\b${DAY_NUMBER}\\s+${MONTH}(?:,?\\s+\\d{4})?(?!\\w)`, "g"),
  new RegExp(`\\b${MONTH}\\s+(?:\\d{4}|${DAY_NUMBER}(?:,?\\s+\\d{4})?)(?!\\w)`, "g"),
  // Month names that are no other word, and weekdays.
  /\b(?:january|february|april|june|july|august|september|october|november|december)\b/g,
  /\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/g,
];
/** `PROJ-12` (upper case only: `utf-8` is a word), `#12`, `acme/web#12`. */
const TICKET_KEYS = [/\b[A-Z][A-Z0-9_]+-\d+\b/g, /(?:\b[\w.-]+\/[\w.-]+)?#\d+\b/g];
const NUMBERS = /\b[vq]?\d+(?:[.,:/-]\d+)*(?:st|nd|rd|th)?\b/g;

const strip = (text: string, patterns: readonly RegExp[]) =>
  patterns.reduce((rest, pattern) => rest.replace(pattern, " "), text);

/**
 * A title without dates, numbers and ticket keys, for exact comparison. Null
 * when too little is left to recognize a task by: two words, or three when a
 * number or key was the subject ("Fix bug 12" and "Fix bug 13" are different tasks).
 */
export function normalizeTaskTitle(title: string): string | null {
  const withoutKeys = strip(title, TICKET_KEYS);
  const withoutDates = strip(withoutKeys.toLowerCase(), DATES);
  const rest = withoutDates.replace(NUMBERS, " ");
  const words = rest.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== "");
  const hadSubject = withoutKeys !== title || rest !== withoutDates;
  return words.length >= (hadSubject ? 3 : 2) ? words.join(" ") : null;
}

/** How often the task was queued. Titles that differ on one day are the parts of one job. */
function timesQueued(tasks: readonly HandTask[]): number {
  const days = new Map<string, string[]>();
  for (const { createdAt, title } of tasks) {
    const day = dayOf(createdAt);
    days.set(day, [...(days.get(day) ?? []), title.trim().toLowerCase()]);
  }
  return [...days.values()].reduce(
    (times, titles) => times + (new Set(titles).size > 1 ? 1 : titles.length),
    0,
  );
}

function shownTitle(title: string): string {
  const line = title.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS - 1)}…` : line;
}

export const repeatedTask: OpportunityCheck = {
  id: ID,
  run: ({ workspace: { config }, history, now }) => {
    if (!history) return { drafts: [] };
    history.data.requireColumns("injected_tasks", ["parent_run_id", "depends_on"]);
    const repos = new Set(config.repos.map((repo) => repo.name));
    const groups = new Map<string, { repo: string; normalized: string; tasks: HandTask[] }>();
    for (const task of readHandTasks(history.db, now - HISTORY_DAYS * DAY_MS)) {
      // Queuing a task again after it failed or was cancelled is a retry.
      if (task.status === "failed" || task.status === "cancelled" || !repos.has(task.repo)) {
        continue;
      }
      const normalized = normalizeTaskTitle(task.title);
      if (normalized === null) continue;
      const id = JSON.stringify([task.repo, normalized]);
      const group = groups.get(id) ?? { repo: task.repo, normalized, tasks: [] };
      group.tasks.push(task);
      groups.set(id, group);
    }
    const drafts = [...groups.values()]
      .map((group) => ({ ...group, times: timesQueued(group.tasks) }))
      .filter(({ times }) => times >= MIN_TIMES)
      .sort((a, b) => b.times - a.times)
      .map(({ repo, normalized, tasks, times }): OpportunityDraft => {
        const subject = createHash("sha256").update(normalized).digest("hex").slice(0, 10);
        const title = shownTitle(tasks.at(-1)?.title ?? normalized);
        return {
          key: `${ID}:${repo}:${subject}`,
          repo,
          title: `Run "${title}" on a schedule`,
          detail: `This task was queued by hand ${times} times for ${repo} in the last ${HISTORY_DAYS} days, not counting dates, numbers and ticket keys in its title. An automation can run it on a schedule.`,
          action: { kind: "open_docs" },
          docsPath: "/docs/code/automations",
        };
      });
    return { drafts };
  },
};
