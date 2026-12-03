/**
 * Which `workspace.toml` settings a config change touches that auto-apply
 * may not change on its own.
 *
 * `[assistant] auto_apply` applies config proposals with no person in the
 * loop, and the assistant reads untrusted text (checkouts, PRs, run logs).
 * So auto-apply may only change the settings listed in
 * {@link AUTO_APPLY_ALLOWED}: tracker queries, routing, automation and
 * schedule fields, worktree retention and concurrency. Everything else
 * waits for a click, including settings added later, because a setting that loads code (`pipeline_file`), sends
 * data out (`[notifications]`, `remote`), widens access (`[assistant]`,
 * `[dashboard]`, `env`, `path`) or merges without review (`auto_merge*`)
 * must not come from a turn that may have been steered.
 */

import { parseToml } from "../workspace/toml";
import { readWorkspaceText } from "./workspace-text";

/**
 * Settings auto-apply may change, by table and key (array-of-tables entries
 * share their table's list). Leave out any key that names a file, a command,
 * a URL, credentials or a merge/sandbox policy.
 */
const AUTO_APPLY_ALLOWED: Record<string, ReadonlySet<string>> = {
  workspace: new Set(["worktrees_ttl_days"]),
  "workspace.execution": new Set(["max_concurrency"]),
  defaults: new Set(["tracker", "task_query", "poll_interval"]),
  teams: new Set(["name", "tracker", "task_query", "repo", "poll_interval"]),
  repos: new Set(["name", "team", "default_branch", "manual_only", "poll_interval", "task_query"]),
  routing: new Set(["repo", "team", "project", "components", "labels"]),
  automations: new Set([
    "id",
    "enabled",
    "prompt",
    "repo",
    "cron",
    "interval",
    "open_pr",
    "allow_no_changes",
    "on_usage_limit",
  ]),
  "worker.schedule": new Set(["active", "blocked", "timezone"]),
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Segment naming one `[[table]]` entry: its `name` or `id`, else its index. */
function entrySegment(entry: Record<string, unknown>, index: number): string {
  const key = entry.name ?? entry.id;
  return `[${typeof key === "string" ? key : index}]`;
}

interface FlatSetting {
  /** TOML keys only, without entry names, for the allowlist check. */
  keys: string[];
  /** JSON-encoded value. */
  value: string;
}

/** Flatten a TOML document to `label → {keys, value}`. */
function flatten(value: unknown, keys: string[], label: string, out: Map<string, FlatSetting>) {
  const at = (key: string) => (label ? `${label}.${key}` : key);
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) flatten(child, [...keys, key], at(key), out);
    return;
  }
  if (Array.isArray(value) && value.length > 0 && value.every(isPlainObject)) {
    value.forEach((entry, index) => {
      const entryLabel = label + entrySegment(entry, index);
      for (const [key, child] of Object.entries(entry)) {
        flatten(child, [...keys, key], `${entryLabel}.${key}`, out);
      }
    });
    return;
  }
  out.set(label, { keys, value: JSON.stringify(value) });
}

function autoApplyMayChange(keys: string[]): boolean {
  const table = keys.slice(0, -1).join(".");
  const key = keys[keys.length - 1] ?? "";
  return AUTO_APPLY_ALLOWED[table]?.has(key) === true;
}

/**
 * Settings (as `section.key` paths, never values) that differ between two
 * `workspace.toml` texts and that auto-apply may not change. Text that does not parse counts as
 * sensitive, so an unreadable file never auto-applies.
 */
export function sensitiveConfigChanges(before: string, after: string): string[] {
  let beforeDoc: Record<string, unknown>;
  let afterDoc: Record<string, unknown>;
  try {
    beforeDoc = parseToml(before);
    afterDoc = parseToml(after);
  } catch {
    return ["workspace.toml (could not be parsed)"];
  }
  const beforeValues = new Map<string, FlatSetting>();
  const afterValues = new Map<string, FlatSetting>();
  flatten(beforeDoc, [], "", beforeValues);
  flatten(afterDoc, [], "", afterValues);
  const changed: string[] = [];
  for (const label of new Set([...beforeValues.keys(), ...afterValues.keys()])) {
    const before = beforeValues.get(label);
    const after = afterValues.get(label);
    if (before?.value === after?.value) continue;
    const keys = (after ?? before)?.keys ?? [];
    if (!autoApplyMayChange(keys)) changed.push(label);
  }
  return changed.sort();
}

/**
 * Why `[assistant] auto_apply` must leave a config proposal for a click, or
 * null when it may apply it: against the current `workspace.toml`, the
 * proposal changes a setting outside the auto-apply allowlist.
 */
export function autoApplyHoldReason(configPath: string, proposedText: string): string | null {
  const current = readWorkspaceText(configPath)?.text ?? "";
  const changed = sensitiveConfigChanges(current, proposedText);
  if (changed.length === 0) return null;
  const shown = changed.slice(0, 5).join(", ") + (changed.length > 5 ? ", …" : "");
  return (
    `it changes settings auto-apply may not change (${shown}), so it waits for a person. ` +
    "Review the diff and click Apply if you want it."
  );
}
