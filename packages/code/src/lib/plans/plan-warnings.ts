/**
 * Non-blocking checks on a proposed plan: briefs a worker may misread, and
 * tasks that could edit the same files at the same time.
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
      if (a.repo !== b.repo) continue;
      if (ancestors(a.localId, byId).has(b.localId) || ancestors(b.localId, byId).has(a.localId)) {
        continue;
      }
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
