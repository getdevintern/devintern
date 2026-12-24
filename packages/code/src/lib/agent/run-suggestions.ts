/**
 * Follow-up suggestions an agent reports in its final report.
 *
 * Automations often end with recommendations meant for a human (ideas that
 * were not delegated, policy proposals, deferred items). Rather than asking
 * every automation prompt to structure them, the worker adds an optional
 * block to the response contract it injects into every run:
 *
 * ```
 * <!-- devintern:suggestions:start -->
 * [{"title":"...","body":"...","kind":"task","repo":"devintern"}]
 * <!-- devintern:suggestions:end -->
 * ```
 *
 * Agent output is untrusted, so parsing mirrors the outcome marker
 * (`implementation-outcome.ts`): only within the final report, never inside a
 * code fence, JSON validated into {@link RunSuggestion} with zod, bounded
 * sizes. An invalid block is ignored (debug log) and never fails a run.
 */
import {
  IMPLEMENTATION_SUMMARY_END as SUMMARY_END,
  IMPLEMENTATION_SUMMARY_START as SUMMARY_START,
} from "@devintern/agent-harness";
import { z } from "zod";

import { MAX_INJECTED_BODY_CHARS } from "../workspace/injected-enqueue";

export const SUGGESTIONS_START = "<!-- devintern:suggestions:start -->";
export const SUGGESTIONS_END = "<!-- devintern:suggestions:end -->";

/** What acting on a suggestion means. */
export const SUGGESTION_KINDS = ["task", "config", "note"] as const;
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];

export const SUGGESTION_TITLE_MAX_LENGTH = 120;
/** Same limit as `worker add`, so a `task` body can always be delegated as is. */
export const SUGGESTION_BODY_MAX_LENGTH = MAX_INJECTED_BODY_CHARS;
export const SUGGESTIONS_MAX_ITEMS = 10;
/** The block's raw JSON may not exceed this many characters. */
const SUGGESTIONS_MAX_JSON_CHARS = SUGGESTIONS_MAX_ITEMS * (SUGGESTION_BODY_MAX_LENGTH + 1000);
/** Without a complete summary block, only this many trailing lines are the final report. */
const TRAILING_REPORT_LINES = 400;

/** One suggestion as the agent wrote it, after validation. */
const suggestionSchema = z.object({
  title: z.string().trim().min(1).max(SUGGESTION_TITLE_MAX_LENGTH),
  body: z.string().trim().min(1).max(SUGGESTION_BODY_MAX_LENGTH),
  kind: z.enum(SUGGESTION_KINDS),
  repo: z.string().trim().min(1).max(200).optional(),
});

/** A validated suggestion; `id` is stable per run (`<runId>-<index>`). */
export interface RunSuggestion {
  id: string;
  kind: SuggestionKind;
  title: string;
  body: string;
  /** Repo the work belongs to; the run's repo when the agent named none or an unknown one. */
  repo?: string;
}

/** Result of reading a report. */
export interface ParsedSuggestions {
  suggestions: RunSuggestion[];
  /** Human-readable notes (dropped items, unknown repos); for logs, not the UI. */
  notes: string[];
}

/** Stable suggestion id: the run id and the item's index in the block. */
export function suggestionId(runId: number, index: number): string {
  return `${runId}-${index}`;
}

/** The run that reported a suggestion id, or undefined when `id` is not one. */
export function parseSuggestionId(id: string): number | undefined {
  const match = id.match(/^([1-9]\d*)-(?:0|[1-9]\d*)$/);
  const runId = Number(match?.[1]);
  return Number.isSafeInteger(runId) ? runId : undefined;
}

/** Mark each line as inside or outside a fenced code block. */
function classifyLines(lines: string[]): boolean[] {
  let fence: { marker: string; length: number } | undefined;
  return lines.map((line) => {
    const delimiter = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (
        delimiter &&
        delimiter[1][0] === fence.marker &&
        delimiter[1].length >= fence.length &&
        /^\s{0,3}([`~]{3,})\s*$/.test(line)
      ) {
        fence = undefined;
      }
      return true;
    }
    if (delimiter) {
      fence = { marker: delimiter[1][0], length: delimiter[1].length };
      return true;
    }
    return false;
  });
}

/** Index of the first line of the final report (see the outcome parser). */
function finalReportStart(lines: string[], fenced: boolean[]): number {
  let open: number | undefined;
  let lastComplete: number | undefined;
  lines.forEach((line, index) => {
    if (fenced[index]) return;
    const trimmed = line.trim();
    if (trimmed === SUMMARY_START) open = index;
    else if (trimmed === SUMMARY_END && open !== undefined) {
      lastComplete = open;
      open = undefined;
    }
  });
  return lastComplete ?? Math.max(0, lines.length - TRAILING_REPORT_LINES);
}

/** A `start`..`end` pair of line indexes, both outside code fences. */
export interface BlockRange {
  start: number;
  end: number;
}

/** Every complete block outside code fences, in order. */
function findBlocks(lines: string[], fenced: boolean[]): BlockRange[] {
  const blocks: BlockRange[] = [];
  let start: number | undefined;
  lines.forEach((line, index) => {
    if (fenced[index]) return;
    const trimmed = line.trim();
    if (trimmed === SUGGESTIONS_START) start = index;
    else if (trimmed === SUGGESTIONS_END && start !== undefined) {
      blocks.push({ start, end: index });
      start = undefined;
    }
  });
  return blocks;
}

/** Strip a Markdown code fence an agent wrapped around the JSON despite the instructions. */
function unwrapJson(text: string): string {
  const fenced = text.trim().match(/^(`{3,}|~{3,})[a-zA-Z]*\n([\s\S]*?)\n\1\s*$/);
  return (fenced ? fenced[2] : text).trim();
}

/**
 * The last complete block inside the final report, which is the one that counts.
 *
 * @param lines - The output split into lines
 * @returns Line indexes of the block's markers
 */
export function finalReportBlock(lines: string[]): BlockRange | undefined {
  const fenced = classifyLines(lines);
  const reportStart = finalReportStart(lines, fenced);
  return findBlocks(lines, fenced)
    .filter((candidate) => candidate.start >= reportStart)
    .pop();
}

/**
 * The raw suggestions block of an output's final report, markers included, for
 * carrying it into a rewritten report.
 *
 * @param output - Agent stdout or the saved implementation summary file
 */
export function extractSuggestionsBlock(output: string): string | undefined {
  const lines = output.split(/\r?\n/);
  const block = finalReportBlock(lines);
  return block ? lines.slice(block.start, block.end + 1).join("\n") : undefined;
}

/**
 * Read the agent's suggestions block from its final report.
 *
 * The last complete block inside the final report (the last complete summary
 * block and anything after it, or the trailing lines) wins. Items are
 * validated one by one: an invalid item is dropped, items beyond
 * {@link SUGGESTIONS_MAX_ITEMS} are cut, and an unparsable block yields none.
 *
 * @param output - Agent stdout or the saved implementation summary file
 * @param options - `runId` for stable ids; `knownRepos` and `runRepo` resolve each item's repo
 */
export function parseRunSuggestions(
  output: string,
  options: { runId: number; knownRepos?: readonly string[]; runRepo?: string },
): ParsedSuggestions {
  const notes: string[] = [];
  const none: ParsedSuggestions = { suggestions: [], notes };
  const lines = output.split(/\r?\n/);
  const block = finalReportBlock(lines);
  if (!block) return none;

  const json = unwrapJson(lines.slice(block.start + 1, block.end).join("\n"));
  if (json.length > SUGGESTIONS_MAX_JSON_CHARS) {
    notes.push("suggestions block is too large; ignored");
    return none;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    notes.push("suggestions block is not valid JSON; ignored");
    return none;
  }
  if (!Array.isArray(raw)) {
    notes.push("suggestions block is not a JSON array; ignored");
    return none;
  }
  if (raw.length > SUGGESTIONS_MAX_ITEMS) {
    notes.push(
      `suggestions block has ${raw.length} items; kept the first ${SUGGESTIONS_MAX_ITEMS}`,
    );
  }

  const suggestions: RunSuggestion[] = [];
  for (const [index, item] of raw.slice(0, SUGGESTIONS_MAX_ITEMS).entries()) {
    const parsed = suggestionSchema.safeParse(item);
    if (!parsed.success) {
      notes.push(
        `suggestion ${index + 1} is invalid (${parsed.error.issues[0]?.message}); dropped`,
      );
      continue;
    }
    const { repo, ...rest } = parsed.data;
    let resolved = repo;
    if (repo !== undefined && options.knownRepos && !options.knownRepos.includes(repo)) {
      notes.push(`suggestion ${index + 1} names unknown repo "${repo}"; used the run's repo`);
      resolved = undefined;
    }
    resolved ??= options.runRepo;
    suggestions.push({
      // The index in the block, not in the kept list: ids stay stable if an earlier item is dropped.
      id: suggestionId(options.runId, index),
      ...rest,
      ...(resolved === undefined ? {} : { repo: resolved }),
    });
  }
  return { suggestions, notes };
}

/**
 * Remove suggestions blocks from a report so the run page shows prose only.
 * Complete blocks are cut wherever they appear outside code fences; an
 * unterminated block (a report cut off by a size limit) is cut to the end.
 */
export function stripSuggestionsBlock(report: string): string {
  const lines = report.split(/\r?\n/);
  const fenced = classifyLines(lines);
  const drop = new Set<number>();
  for (const block of findBlocks(lines, fenced)) {
    for (let index = block.start; index <= block.end; index++) drop.add(index);
  }
  let lastStart = -1;
  lines.forEach((line, index) => {
    if (!fenced[index] && line.trim() === SUGGESTIONS_START) lastStart = index;
  });
  if (lastStart !== -1 && !drop.has(lastStart)) {
    for (let index = lastStart; index < lines.length; index++) drop.add(index);
  }
  if (drop.size === 0) return report;
  return lines
    .filter((_, index) => !drop.has(index))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}

/** Prompt instruction describing the block; injected with the outcome instructions. */
export const RUN_SUGGESTIONS_INSTRUCTIONS = `## Follow-up suggestions (optional)
If you found follow-up work for a person that you did not already delegate yourself, you may list it
in one block right after the summary end marker (and after any outcome line), outside any code fence:

${SUGGESTIONS_START}
[{"title":"short title","body":"details","kind":"task","repo":"repo-name"}]
${SUGGESTIONS_END}

The block is one JSON array. Each item has:
- kind: "task" (work an implementation agent can do), "config" (a workspace or policy change) or "note" (an observation).
- title: at most ${SUGGESTION_TITLE_MAX_LENGTH} characters.
- body: for a task, a self-contained brief (goal, where to look, how to verify); for config or note, the rationale with evidence.
- repo: optional repository name; it defaults to this run's repository.
Use the block only for follow-ups you did not already delegate (for example with devintern worker add).
Keep each body under ${SUGGESTION_BODY_MAX_LENGTH} characters and list at most ${SUGGESTIONS_MAX_ITEMS} items. Never put secrets in it.
Leave the block out when there is nothing to suggest.
Before delegating a follow-up with devintern worker add, check devintern worker suggestions --json and
pass --suggestion <id> when an open task suggestion describes the same work. Do not list a follow-up that is already open there.`;
