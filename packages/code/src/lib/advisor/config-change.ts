/**
 * The `workspace.toml` change behind a `feature:` opportunity. It follows from
 * the opportunity's key alone, so neither a client nor a stored row can put
 * anything else into the file.
 */

import { isDeepStrictEqual } from "util";

import { parseToml } from "../workspace/toml";
import type { OpportunityAction } from "./types";

export const AUTO_MERGE_KEY = "feature:auto-merge";
export const CI_REPAIR_KEY = "feature:ci-repair";
export const PR_LIMIT_ID = "feature:pr-limit";

/** Open pull requests from which a limit is suggested, and the limit that is suggested. */
export const SUGGESTED_OPEN_PRS = 10;

interface FeatureChange {
  /** The `[[repos]]` entry to change; `[workspace]` without one. */
  repo?: string;
  /** Keys and their values as TOML, in the order they are added. */
  settings: readonly (readonly [key: string, value: string])[];
  /** What the feature does once it is on. */
  effect: string;
}

/** The change an opportunity stands for; null for one that changes no setting. */
export function featureChange(key: string): FeatureChange | null {
  if (key === AUTO_MERGE_KEY) {
    return {
      settings: [
        ["auto_merge", "true"],
        ["auto_merge_policy", '"strict"'],
        ["auto_merge_require_checks", "true"],
      ],
      effect:
        "The worker checks each of its open pull requests once CI has passed. An agent reviews the changes, which uses tokens, and the pull request merges only if that review calls it safe. " +
        "Under the strict policy these are in practice changes to docs and tests, and refactors that provably change no behavior. Everything else stays open for you, and so does a pull request without a passing check.",
    };
  }
  if (key === CI_REPAIR_KEY) {
    return {
      settings: [["ci_failure_fix", "true"]],
      effect:
        "When CI fails on a pull request the worker opened, an agent looks at the failure and tries to repair it. Each repair uses tokens and may push commits to the pull request's branch.",
    };
  }
  if (key.startsWith(`${PR_LIMIT_ID}:`)) {
    return {
      repo: key.slice(PR_LIMIT_ID.length + 1),
      settings: [["max_open_prs", String(SUGGESTED_OPEN_PRS)]],
      effect: `New tickets, Sentry fixes, and automations that open pull requests wait in this repository while ${SUGGESTED_OPEN_PRS} or more of DevIntern's pull requests are open there. They start again once enough are merged or closed. Work on pull requests that are already open goes on.`,
    };
  }
  return null;
}

/** The action of a `feature:` opportunity. */
export function configChangeAction(key: string, repos: readonly string[]): OpportunityAction {
  const change = featureChange(key);
  if (!change) throw new Error(`${key} changes no setting`);
  return {
    kind: "config_change",
    section: change.repo === undefined ? "[workspace]" : `[[repos]] "${change.repo}"`,
    lines: change.settings.map(([name, value]) => `${name} = ${value}`),
    repos: [...repos],
  };
}

type Table = Record<string, unknown>;
const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Index of the `[[repos]]` entry with this name, or -1. */
function repoIndex(document: Table, name: string): number {
  const repos: unknown[] = Array.isArray(document.repos) ? document.repos : [];
  return repos.findIndex((entry) => isTable(entry) && entry.name === name);
}

/** The table to change in a parsed document; `[workspace]` is created when it is missing. */
function tableOf(document: Table, { repo }: FeatureChange): Table | null {
  if (repo === undefined) {
    // From the parser, so it compares equal to a parsed one.
    document.workspace ??= parseToml("[workspace]").workspace;
    return isTable(document.workspace) ? document.workspace : null;
  }
  const entry: unknown = Array.isArray(document.repos)
    ? document.repos[repoIndex(document, repo)]
    : undefined;
  return isTable(entry) ? entry : null;
}

/** Set the keys in the lines of one table, keeping comments and everything else as it is. */
function setKeys(lines: string[], header: number, { settings }: FeatureChange): void {
  const eol = lines[header]?.endsWith("\r") ? "\r" : "";
  const next = lines.findIndex((line, index) => index > header && /^\s*\[/.test(line));
  let end = next === -1 ? lines.length : next;
  for (const [key, value] of settings) {
    const assignment = new RegExp(`^(\\s*${key}\\s*=\\s*)("[^"]*"|'[^']*'|[^\\s#]+)(.*)$`, "s");
    const at = lines.findIndex(
      (line, index) => index > header && index < end && assignment.test(line),
    );
    if (at !== -1) {
      lines[at] = (lines[at] ?? "").replace(
        assignment,
        (_line, before: string, _old: string, after: string) => `${before}${value}${after}`,
      );
      continue;
    }
    // After the table's last key: comments below that may belong to the next table.
    let last = header;
    for (let index = header + 1; index < end; index++) {
      if (!/^\s*(#.*)?$/s.test(lines[index] ?? "")) last = index;
    }
    lines.splice(last + 1, 0, `${key} = ${value}${eol}`);
    end++;
  }
}

/**
 * `text` with exactly these settings changed; null when that cannot be done by
 * editing lines (an unusual notation), or a repository is not there.
 */
export function applyFeatureChange(text: string, change: FeatureChange): string | null {
  const wanted = parseToml(text);
  const index = change.repo === undefined ? 0 : repoIndex(wanted, change.repo);
  const table = tableOf(wanted, change);
  if (!table || index < 0) return null;
  for (const [key, value] of change.settings) table[key] = parseToml(`value = ${value}`).value;

  const lines = text.split("\n");
  const headerPattern =
    change.repo === undefined
      ? /^\s*\[\s*workspace\s*\]\s*(#.*)?$/s
      : /^\s*\[\[\s*repos\s*\]\]\s*(#.*)?$/s;
  const headers = lines.flatMap((line, at) => (headerPattern.test(line) ? [at] : []));
  let header = headers[index];
  if (header === undefined && change.repo === undefined) {
    if (lines.at(-1)?.trim() === "") lines.pop();
    lines.push("", "[workspace]", "");
    header = lines.length - 2;
  }
  if (header === undefined) return null;
  setKeys(lines, header, change);
  const changed = lines.join("\n");
  try {
    // The proof that the edit did this and nothing else, whatever the notation.
    return isDeepStrictEqual(parseToml(changed), wanted) ? changed : null;
  } catch {
    return null;
  }
}
