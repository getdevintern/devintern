/**
 * Non-blocking checks on a proposed plan: briefs a worker may misread, tasks
 * that could edit the same files at the same time, and tasks in different
 * repos that may disagree about an interface the contract does not spell out.
 */

import type { NewPlanTask } from "../state/plans";

/** Briefs shorter than this are flagged as probably too thin to act on. */
export const MIN_CLEAR_BRIEF_CHARS = 300;

const ACCEPTANCE_SECTION =
  /^\s*(?:#{1,6}\s*|\*\*|[-*]\s+\*\*)?(?:acceptance|verification|verify|definition of done|done when)\b/im;

/** File paths a brief names: anything with a directory part or a known source extension. */
const PATH_PATTERN =
  /(?:^|[\s`'"(\[])((?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]{1,8}|[\w-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|rb|java|kt|swift|cs|cpp|c|h|css|scss|sql|md|json|toml|ya?ml))(?=$|[\s`'"),.:;\]])/gm;

/** Paths a brief mentions, normalized (no leading `./`). */
export function pathsInBrief(brief: string): Set<string> {
  const paths = new Set<string>();
  for (const match of brief.matchAll(PATH_PATTERN)) {
    const path = match[1]!.replace(/^\.\//, "");
    // Skip URLs and version-like tokens that only look like paths.
    if (/^(?:https?:|www\.)/.test(path) || /^\d+(?:\.\d+)+$/.test(path)) continue;
    paths.add(path);
  }
  return paths;
}

/** Every task id `localId` depends on, directly or through other tasks. */
function ancestors(localId: string, byId: ReadonlyMap<string, NewPlanTask>): Set<string> {
  const seen = new Set<string>();
  const stack = [...(byId.get(localId)?.dependsOn ?? [])];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(byId.get(next)?.dependsOn ?? []));
  }
  return seen;
}

/** Whether neither task depends on the other, even through other tasks. */
function unlinked(a: NewPlanTask, b: NewPlanTask, byId: ReadonlyMap<string, NewPlanTask>): boolean {
  return !ancestors(a.localId, byId).has(b.localId) && !ancestors(b.localId, byId).has(a.localId);
}

const EXAMPLE_LANGUAGES = new Set(["json", "jsonc", "json5", "http"]);
/** How an untagged example starts: a JSON value, an HTTP request line, or a status line. */
const EXAMPLE_START =
  /^(?:[{[]|(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\s+(?:\/|https?:)|HTTP\/\d)/;

function isInterfaceExample(language: string, body: string): boolean {
  const text = body.trim();
  if (!text) return false;
  return EXAMPLE_LANGUAGES.has(language) || (!language && EXAMPLE_START.test(text));
}

/**
 * Whether the contract has an `Interfaces` heading with at least one fenced
 * JSON or HTTP example under it (subsections included).
 */
export function hasInterfaceExample(contract: string): boolean {
  /** Level of the open `Interfaces` heading; 0 outside its section. */
  let section = 0;
  let fence: { marker: string; language: string; body: string[] } | undefined;
  for (const line of contract.split(/\r?\n/)) {
    if (fence) {
      if (!line.trim().startsWith(fence.marker)) fence.body.push(line);
      else {
        if (section && isInterfaceExample(fence.language, fence.body.join("\n"))) return true;
        fence = undefined;
      }
      continue;
    }
    const opening = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (opening) {
      fence = { marker: opening[1]!, language: opening[2]!.toLowerCase(), body: [] };
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (!heading) continue;
    const level = heading[1]!.length;
    if (/^[*_`]*interfaces\b/i.test(heading[2]!)) section = level;
    else if (level <= section) section = 0;
  }
  return false;
}

/** Most task pairs the interface warning names. */
const MAX_NAMED_PAIRS = 3;

/**
 * One warning when tasks in different repos run without a dependency between
 * them and the contract gives no literal interface example: each side would
 * guess the other's field names and test against its own guess.
 */
export function interfaceWarnings(tasks: readonly NewPlanTask[], contract: string): string[] {
  if (hasInterfaceExample(contract)) return [];
  const byId = new Map(tasks.map((task) => [task.localId, task]));
  const pairs = tasks.flatMap((a, i) =>
    tasks
      .slice(i + 1)
      .filter((b) => a.repo !== b.repo && unlinked(a, b, byId))
      .map((b) => `"${a.localId}" (${a.repo}) and "${b.localId}" (${b.repo})`),
  );
  if (pairs.length === 0) return [];
  const more = pairs.length - MAX_NAMED_PAIRS;
  return [
    `Tasks ${pairs.slice(0, MAX_NAMED_PAIRS).join("; ")}${more > 0 ? `; and ${more} more pair(s)` : ""} ` +
      "are in different repos with no dependency between them, and the contract has no " +
      "`Interfaces` section with an example. If they talk to each other, add that heading with " +
      "literal request/response examples in fenced JSON or HTTP blocks: field names, units, " +
      "optional fields, and error codes.",
  ];
}

/** Warnings about briefs that look too thin to act on. */
export function clarityWarnings(tasks: readonly NewPlanTask[]): string[] {
  const warnings: string[] = [];
  for (const task of tasks) {
    const length = task.brief.trim().length;
    if (length < MIN_CLEAR_BRIEF_CHARS) {
      warnings.push(
        `Task "${task.localId}": the brief is short (${length} characters; aim for at least ` +
          `${MIN_CLEAR_BRIEF_CHARS}). Say which files change, the scope limits, and how to verify.`,
      );
    }
    if (!ACCEPTANCE_SECTION.test(task.brief)) {
      warnings.push(
        `Task "${task.localId}": the brief has no Acceptance or Verification section, so the ` +
          "worker cannot tell when it is done.",
      );
    }
  }
  return warnings;
}

/**
 * Warnings for pairs of tasks in the same repo that name the same file path
 * while neither depends on the other (even through other tasks): run in
 * parallel they would likely conflict.
 */
export function fileOverlapWarnings(tasks: readonly NewPlanTask[]): string[] {
  const byId = new Map(tasks.map((task) => [task.localId, task]));
  const paths = new Map(tasks.map((task) => [task.localId, pathsInBrief(task.brief)]));
  const warnings: string[] = [];
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i]!;
      const b = tasks[j]!;
      if (a.repo !== b.repo || !unlinked(a, b, byId)) continue;
      const shared = [...paths.get(a.localId)!].filter((path) => paths.get(b.localId)!.has(path));
      if (shared.length === 0) continue;
      warnings.push(
        `Tasks "${a.localId}" and "${b.localId}" both name ${shared
          .slice(0, 3)
          .map((path) => `\`${path}\``)
          .join(", ")}${shared.length > 3 ? " and more" : ""} and neither depends on the other, ` +
          "so they may conflict when run in parallel. Add a dependency or split the files.",
      );
    }
  }
  return warnings;
}
