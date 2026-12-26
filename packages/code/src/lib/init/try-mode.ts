/**
 * "Try it on this repo first": the no-tracker onboarding path.
 *
 * Try mode is a Markdown tracker whose tasks folder lives in the workspace
 * (`<workspace>/try/<repo>/tasks`), never in the checkout. A read-only agent
 * scan proposes small real tasks for the repository; each becomes a task file
 * there. When the scan fails or finds nothing, the CONTRIBUTING sample from
 * `worker-init-first-task.ts` takes its place.
 *
 * This module holds the pure parts (folder, prompt, parsing, files, fallback).
 * Running the agent and the foreground run are injected ({@link TryDeps}).
 */

import { existsSync, mkdirSync, writeFileSync } from "fs";
import { basename, dirname, join, resolve } from "path";

import type { RunOutcomeHint } from "../worker/run-outcome-protocol";
import { TRY_SAMPLE_MARKER } from "../task/try-task";
import { oneLine, stripControls } from "./try-display";
import type { TryTerminal } from "./try-display";
import {
  SAMPLE_MARKDOWN_STEM,
  SAMPLE_TASK_BODY,
  SAMPLE_TASK_TITLE,
} from "./worker-init-first-task";

/** Picker id of the try option (a Markdown tracker underneath). */
export const TRY_TRACKER_ID = "try";

/** Picker label of the try option. */
export const TRY_TRACKER_LABEL = "Try it on this repo first (no tracker needed)";

/** Ready-tasks query of try mode: the files are written with `status: todo`. */
export const TRY_TASK_QUERY = "status=todo";

/** How many tasks the scan proposes. */
export const TRY_TASK_COUNT = 3;

/** Default bound on the suggestion scan. */
export const TRY_SCAN_TIMEOUT_MS = 180_000;

/** One proposed task. */
export interface TrySuggestion {
  title: string;
  /** Why it is worth doing (the first sentence) and what to do. */
  summary: string;
  /** Files the change touches. */
  files: string[];
  /** Acceptance criteria. */
  acceptance: string[];
}

/** A suggestion written to the try folder. */
export interface TryTask {
  /** Task key: the file's stem, what `devintern <TASK>` takes inside the tasks folder. */
  key: string;
  title: string;
  /** Absolute path of the task file. */
  path: string;
  /** The suggestion's summary; absent for a file an earlier run left. */
  summary?: string;
  /** Files the change touches, when the suggestion named any. */
  files?: string[];
}

/** What the foreground try run returns: its exit code and, when recorded, its outcome. */
export interface TryRunResult {
  code: number;
  outcome?: RunOutcomeHint;
}

/** Everything a try-mode step needs besides the user's answers; tests inject fakes. */
export interface TryDeps {
  /**
   * Run the configured agent read-only over `cwd` and return its output.
   * Throws when the agent cannot run read-only, times out, or fails.
   */
  scan?: (input: { cwd: string; prompt: string; timeoutMs: number }) => Promise<string>;
  /** Bound on the scan (default {@link TRY_SCAN_TIMEOUT_MS}). */
  scanTimeoutMs?: number;
  /**
   * Run one task in the foreground the way `devintern <TASK> --create-pr` runs
   * in a terminal. Resolves to the exit code, or the exit code and recorded
   * outcome.
   */
  runForeground?: (input: { cwd: string; taskPath: string }) => Promise<number | TryRunResult>;
  /** Whether this process counts as an automated run (default: the licence check's own test). */
  isAutomated?: () => boolean;
  /** Whether stdin and stdout are a terminal (default: the process's own). */
  isTty?: () => boolean;
  /** Where to show the scan's elapsed time; undefined prints one plain line instead. */
  terminal?: () => TryTerminal | undefined;
}

/**
 * Name of the folder for `cwd`'s repository: the checkout directory's name,
 * reduced to characters safe in a path segment.
 */
export function tryRepoName(cwd: string): string {
  const name = basename(cwd)
    .replace(/[^\w.-]+/g, "-")
    .replace(/^[-.]+|-+$/g, "");
  return name || "repo";
}

/** `<workspace>/try/<repo>/tasks`, the Markdown tasks folder of try mode. */
export function tryTasksDir(workspaceDir: string, repoName: string): string {
  return join(workspaceDir, "try", repoName, "tasks");
}

/** Whether `dir` is a {@link tryTasksDir} of this workspace, for any of its repositories. */
export function isTryTasksDir(workspaceDir: string, dir: string): boolean {
  const path = resolve(dir);
  const repoDir = dirname(path);
  return basename(path) === "tasks" && dirname(repoDir) === resolve(workspaceDir, "try");
}

/** The prompt of the read-only scan. It asks for JSON only and forbids changes. */
export function buildSuggestionPrompt(count: number = TRY_TASK_COUNT): string {
  return [
    "# Suggest first tasks",
    "",
    `Read this repository and propose ${count} small, real tasks that are each independently mergeable`,
    "(one focused change, a few files at most, verifiable with the repository's own checks).",
    "Good sources: a TODO or FIXME worth doing, a missing test for an untested function,",
    "a lint or type warning, a stale documentation reference.",
    "",
    "List the task that is most useful to the maintainers first. Prefer a real defect or an untested",
    "risky path over a typo or a wording change.",
    "",
    "The first sentence of each summary states the concrete problem and where it is; what to do about",
    "it comes after.",
    "",
    "This is a read-only analysis. Do not create, edit, or delete any file, do not run formatters,",
    "installers, or anything that writes to the repository or the network.",
    "",
    "Reply with one JSON object and nothing else:",
    "",
    '{"tasks": [{"title": "short imperative title", "summary": "the problem and where it is, then what to do",',
    '"files": ["path/relative/to/repo"], "acceptance": ["observable check"]}]}',
  ].join("\n");
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .map(oneLine)
        .filter(Boolean)
    : [];
}

function normalizeEntries(tasks: unknown[]): TrySuggestion[] {
  const suggestions: TrySuggestion[] = [];
  for (const entry of tasks as Array<Record<string, unknown>>) {
    const title = typeof entry?.title === "string" ? oneLine(entry.title) : "";
    const summary = typeof entry?.summary === "string" ? stripControls(entry.summary).trim() : "";
    if (!title || !summary) continue;
    suggestions.push({
      title,
      summary,
      files: stringList(entry.files),
      acceptance: stringList(entry.acceptance),
    });
  }
  return suggestions;
}

/**
 * Suggestions from the agent's output: the last JSON object with a `tasks`
 * array. Entries without a title or summary are dropped; extras beyond
 * `limit` too.
 */
export function parseSuggestions(
  output: string,
  limit: number = TRY_TASK_COUNT,
  depth: number = 0,
): TrySuggestion[] {
  const candidates = [...output.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]!);
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(output.slice(start, end + 1));
  for (const candidate of candidates.reverse()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const envelope = parsed as { tasks?: unknown; result?: unknown } | null;
    const tasks = envelope?.tasks;
    if (!Array.isArray(tasks)) {
      // A harness JSON envelope carries the answer as an escaped string.
      if (typeof envelope?.result === "string" && depth < 2) {
        const inner = parseSuggestions(envelope.result, limit, depth + 1);
        if (inner.length > 0) return inner;
      }
      continue;
    }
    const suggestions = normalizeEntries(tasks);
    if (suggestions.length > 0) return suggestions.slice(0, limit);
  }
  return [];
}

/** The CONTRIBUTING sample as a suggestion, for when the scan produced nothing. */
export function fallbackSuggestion(): TrySuggestion {
  return {
    title: SAMPLE_TASK_TITLE,
    summary: SAMPLE_TASK_BODY,
    files: ["CONTRIBUTING.md"],
    acceptance: ["Only CONTRIBUTING.md changed", "The note is two or three sentences"],
  };
}

/** Markdown task file: `status: todo` frontmatter (what the saved query selects), then the task. */
export function renderTryTaskFile(suggestion: TrySuggestion): string {
  const lines = [
    "---",
    "status: todo",
    `sample: ${TRY_SAMPLE_MARKER}`,
    "---",
    "",
    `# ${suggestion.title}`,
    "",
    "## What and why",
    "",
    suggestion.summary,
  ];
  if (suggestion.files.length > 0) {
    lines.push("", "## Files involved", "", ...suggestion.files.map((file) => `- \`${file}\``));
  }
  if (suggestion.acceptance.length > 0) {
    lines.push("", "## Acceptance", "", ...suggestion.acceptance.map((item) => `- ${item}`));
  }
  return `${lines.join("\n")}\n`;
}

function slug(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/g, "") || "task"
  );
}

/**
 * Write the suggestions as task files in `dir` (created when missing), named
 * `try-<n>-<slug>.md` after the first free numbers so earlier files are never
 * overwritten.
 */
export function writeTryTasks(dir: string, suggestions: readonly TrySuggestion[]): TryTask[] {
  mkdirSync(dir, { recursive: true });
  const written: TryTask[] = [];
  let n = 0;
  for (const suggestion of suggestions) {
    n++;
    const stem =
      suggestion.title === SAMPLE_TASK_TITLE
        ? SAMPLE_MARKDOWN_STEM
        : `try-${n}-${slug(suggestion.title)}`;
    let key = stem;
    for (let attempt = 2; existsSync(join(dir, `${key}.md`)); attempt++) key = `${stem}-${attempt}`;
    const path = join(dir, `${key}.md`);
    writeFileSync(path, renderTryTaskFile(suggestion), { flag: "wx" });
    written.push({
      key,
      title: suggestion.title,
      path,
      summary: suggestion.summary,
      ...(suggestion.files.length > 0 ? { files: suggestion.files } : {}),
    });
  }
  return written;
}

/** Where the suggestions came from. */
export type TryScanSource = "agent" | "fallback";

/** Result of {@link suggestTasks}. */
export interface TrySuggestions {
  source: TryScanSource;
  suggestions: TrySuggestion[];
  /** Why the fallback was used. */
  reason?: string;
}

/**
 * Ask the agent for suggestions. Any failure (no scan available, timeout,
 * unusable output, nothing found) yields the CONTRIBUTING sample instead.
 */
export async function suggestTasks(cwd: string, deps: TryDeps): Promise<TrySuggestions> {
  const fallback = (reason: string): TrySuggestions => ({
    source: "fallback",
    suggestions: [fallbackSuggestion()],
    reason: oneLine(reason),
  });
  if (!deps.scan) return fallback("no agent available for the scan");
  let output: string;
  try {
    output = await deps.scan({
      cwd,
      prompt: buildSuggestionPrompt(),
      timeoutMs: deps.scanTimeoutMs ?? TRY_SCAN_TIMEOUT_MS,
    });
  } catch (error) {
    return fallback(error instanceof Error ? error.message : String(error));
  }
  const suggestions = parseSuggestions(output);
  return suggestions.length > 0
    ? { source: "agent", suggestions }
    : fallback("the agent found no tasks to suggest");
}

/**
 * Why a task cannot run in the foreground as an interactive run, or null when
 * it can. The same test the licence check uses (`isAutomatedEnvironment`): an
 * automated environment is never run from here, so no run is mislabeled
 * interactive.
 */
export function foregroundRunBlocker(input: { automated: boolean; tty: boolean }): string | null {
  if (input.automated) {
    return "this looks like an automated environment (CI or a system service), where runs need the Worker Pilot";
  }
  if (!input.tty) return "this is not an interactive terminal";
  return null;
}
