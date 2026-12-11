/**
 * Recover tracker ticket titles from what a run saved. `runs` stores only the
 * description body; the title survives in the "Task Overview" block of the
 * agent prompt (`- **Key**:` then `- **Summary**:`), which ends up in prompt
 * artifacts and harness transcripts.
 */

import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A newline, either real or still escaped inside a JSON-encoded transcript. */
const BREAK = String.raw`(?:\r?\n|(?:\\r)?\\n)`;
/** Line number a file-reading tool puts in front of each line. */
const LINE_NUMBER = String.raw`(?:[ \t]*\d+(?:\t|\\t|→))?`;
const OVERVIEW = new RegExp(
  String.raw`- \*\*Key\*\*:[ \t]*([^\r\n\\]+?)[ \t]*${BREAK}${LINE_NUMBER}[ \t]*` +
    String.raw`- \*\*Summary\*\*:[ \t]*((?:\\[^nr\r\n]|[^\\\r\n])+)`,
  "g",
);

const normalizeKey = (key: string): string => key.trim().replace(/^#/, "").toLowerCase();

export interface PromptTitleSources {
  /** Directory of artifact files, named by artifact id. */
  artifactsDir: string;
  /** Directory of harness transcripts. */
  logsDir: string;
}

/**
 * Ticket titles by run id. Only an overview naming the run's own task key
 * counts, so a run that reads another task's prompt does not take its title.
 *
 * @param db - Source database (only read)
 * @param sources - Where the artifact files and transcripts are
 */
export function readPromptTitles(
  db: Database,
  { artifactsDir, logsDir }: PromptTitleSources,
): Map<number, string[]> {
  const files = new Map<number, string[]>();
  const addFile = (runId: number, path: string) => {
    files.set(runId, [...(files.get(runId) ?? []), path]);
  };
  const hasTable = (name: string) =>
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
  if (hasTable("run_artifacts")) {
    for (const { id, run_id: runId } of db
      .query<{ id: string; run_id: number | null }, []>("SELECT id, run_id FROM run_artifacts")
      .all()) {
      if (runId !== null) addFile(runId, join(artifactsDir, id));
    }
  }
  for (const name of existsSync(logsDir) ? readdirSync(logsDir) : []) {
    const runId = /__run(\d+)__/.exec(name)?.[1];
    if (runId) addFile(Number(runId), join(logsDir, name));
  }

  const titles = new Map<number, string[]>();
  for (const run of db
    .query<{ id: number; task_key: string | null; ticket_key: string | null }, []>(
      "SELECT id, task_key, ticket_key FROM runs",
    )
    .all()) {
    const keys = new Set(
      [run.task_key, run.ticket_key].flatMap((key) => (key ? [normalizeKey(key)] : [])),
    );
    const found = new Set<string>();
    for (const path of files.get(run.id) ?? []) {
      if (!existsSync(path)) continue;
      for (const [, key, summary] of readFileSync(path, "utf8").matchAll(OVERVIEW)) {
        // Undo JSON escapes such as `\"`.
        const title = summary!.replace(/\\(["\\/])/g, "$1").trim();
        if (title && keys.has(normalizeKey(key!))) found.add(title);
      }
    }
    if (found.size > 0) titles.set(run.id, [...found]);
  }
  return titles;
}
