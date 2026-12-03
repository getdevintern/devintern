import { existsSync } from "fs";
import { join } from "path";

import { CronExpressionParser } from "cron-parser";

import { resolveProjectConfigDir } from "../config/config-dir";

import { parseAgentSelection } from "../agent/selection";
import type { AgentSelection } from "../agent/selection";

export interface AutomationConfig extends AgentSelection {
  id: string;
  enabled: boolean;
  /**
   * Inline prompt text from `prompt`. Exactly one of `prompt` and
   * `promptFile` is set; read the text through `loadAutomationPrompt`.
   */
  prompt?: string;
  /**
   * `prompt_file` as written (unresolved): relative paths are taken from the
   * workspace home, and the file is read on every occurrence.
   */
  promptFile?: string;
  cron?: string;
  interval?: string;
  intervalMs?: number;
  repo?: string;
  /**
   * Whether occurrences open a pull request. Opt-in and off by default:
   * omitting it (workspace `worker_task_args` included) never creates PRs.
   */
  openPr?: boolean;
  /**
   * Whether an occurrence that makes no repository changes is a successful
   * no-op instead of a failed run. Opt-in and off by default, for jobs whose
   * prompt explicitly allows "make no changes and report".
   */
  allowNoChanges?: boolean;
  /**
   * What happens to an occurrence that cannot run because its agent harness
   * is usage-limited: `catch_up` (the default) runs it once shortly after the
   * limit resets, when that is before the next scheduled occurrence; `skip`
   * drops it until the next scheduled occurrence.
   */
  onUsageLimit?: AutomationUsageLimitPolicy;
}

/** `[[automations]] on_usage_limit` values. */
export type AutomationUsageLimitPolicy = "catch_up" | "skip";

const USAGE_LIMIT_POLICIES: readonly AutomationUsageLimitPolicy[] = ["catch_up", "skip"];

/** A cron-or-interval schedule using the `[[automations]]` format. */
export interface CronOrIntervalSchedule {
  cron?: string;
  interval?: string;
  intervalMs?: number;
}

const AUTOMATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DURATION_PATTERN = /^(\d+)([mhd])$/;
const MAX_DATE_MS = 8_640_000_000_000_000;

/** Parse a documented interval (`15m`, `6h`, or `1d`) into milliseconds. */
export function parseAutomationInterval(value: string, nowMs = Date.now()): number | null {
  const match = value.match(DURATION_PATTERN);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount < 1) return null;
  const unitMs = match[2] === "m" ? 60_000 : match[2] === "h" ? 3_600_000 : 86_400_000;
  const intervalMs = amount * unitMs;
  const dueAt = nowMs + intervalMs;
  if (!Number.isSafeInteger(intervalMs) || !Number.isSafeInteger(dueAt) || dueAt > MAX_DATE_MS) {
    return null;
  }
  return intervalMs;
}

/**
 * Validate a cron-or-interval schedule pair using the `[[automations]]`
 * rules: exactly one of the two keys must be set, cron must be a five-field
 * expression that parses, and interval must be a positive `15m`/`6h`/`1d`
 * duration. Every problem found is collected in `errors`.
 *
 * @param table - Raw key/value table holding the schedule keys
 * @param options - `label` for error messages; `cronKey` / `intervalKey`
 *                    rename the keys (messages always use the actual key names)
 * @returns The normalized schedule, or undefined when the pair is absent or
 *          invalid.
 */
export function parseCronOrIntervalSchedule(
  table: Record<string, unknown>,
  options: { label: string; cronKey?: string; intervalKey?: string },
  errors: string[],
): CronOrIntervalSchedule | undefined {
  const cronKey = options.cronKey ?? "cron";
  const intervalKey = options.intervalKey ?? "interval";
  const { label } = options;
  const readScheduleString = (key: string): string | undefined => {
    const item = table[key];
    if (item === undefined || item === null) return undefined;
    if (typeof item !== "string" || !item.trim()) {
      errors.push(`${label}.${key} must be a non-empty string.`);
      return undefined;
    }
    return item.trim();
  };

  const cron = readScheduleString(cronKey);
  const interval = readScheduleString(intervalKey);
  const pairInvalid = Boolean(cron) === Boolean(interval);
  if (pairInvalid) {
    errors.push(`${label} must set exactly one of ${cronKey} or ${intervalKey}.`);
  }

  let cronValid = true;
  if (cron) {
    if (cron.split(/\s+/).length !== 5) {
      errors.push(`${label}.${cronKey} must be a five-field cron expression.`);
      cronValid = false;
    } else {
      try {
        CronExpressionParser.parse(cron);
      } catch (error) {
        errors.push(`${label}.${cronKey} is invalid: ${(error as Error).message}`);
        cronValid = false;
      }
    }
  }

  const intervalMs = interval ? parseAutomationInterval(interval) : undefined;
  let intervalValid = true;
  if (interval && intervalMs === null) {
    errors.push(`${label}.${intervalKey} must use a positive duration such as 15m, 6h, or 1d.`);
    intervalValid = false;
  }

  if (pairInvalid || !cronValid || !intervalValid) return undefined;
  return { cron, interval, intervalMs: intervalMs ?? undefined };
}

/** First occurrence of a schedule strictly after `afterMs` (cron uses host timezone). */
export function nextScheduleOccurrence(schedule: CronOrIntervalSchedule, afterMs: number): number {
  if (schedule.intervalMs) return afterMs + schedule.intervalMs;
  if (!schedule.cron) throw new Error("Schedule has no cron expression");
  return CronExpressionParser.parse(schedule.cron, { currentDate: new Date(afterMs) })
    .next()
    .getTime();
}

/** Validate an optional `on_usage_limit` value; unknown values are config errors. */
function parseUsageLimitPolicy(
  value: unknown,
  label: string,
  errors: string[],
): AutomationUsageLimitPolicy | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && (USAGE_LIMIT_POLICIES as readonly string[]).includes(value)) {
    return value as AutomationUsageLimitPolicy;
  }
  const allowed = USAGE_LIMIT_POLICIES.map((policy) => `"${policy}"`).join(", ");
  errors.push(`${label}.on_usage_limit must be one of ${allowed}; got ${JSON.stringify(value)}.`);
  return undefined;
}

/** Exactly one of inline `prompt` and `prompt_file`; `null` (with an error) otherwise. */
function parsePromptSource(
  prompt: string | undefined,
  promptFile: string | undefined,
  context: { label: string; errors: string[] },
): { prompt: string } | { promptFile: string } | null {
  if (prompt !== undefined && promptFile !== undefined) {
    context.errors.push(`${context.label}: set only one of prompt and prompt_file.`);
    return null;
  }
  if (promptFile !== undefined) return { promptFile };
  if (prompt !== undefined) return { prompt };
  context.errors.push(`${context.label}.prompt is required (or set prompt_file to a prompt file).`);
  return null;
}

/** Validate and normalize `[[automations]]` tables, collecting every error. */
export function parseAutomationEntries(
  value: unknown,
  options: { sourceLabel: string; repoNames?: Set<string> },
): { automations: AutomationConfig[]; errors: string[] } {
  const errors: string[] = [];
  const automations: AutomationConfig[] = [];
  const ids = new Set<string>();
  if (value === undefined || value === null) return { automations, errors };
  if (!Array.isArray(value)) {
    return { automations, errors: ["[[automations]] must be an array of tables."] };
  }

  for (const [index, raw] of value.entries()) {
    const label = `[[automations]][${index}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`${label} must be a table.`);
      continue;
    }
    const table = raw as Record<string, unknown>;
    const stringValue = (key: string): string | undefined => {
      const item = table[key];
      if (item === undefined || item === null) return undefined;
      if (typeof item !== "string" || !item.trim()) {
        errors.push(`${label}.${key} must be a non-empty string.`);
        return undefined;
      }
      return key === "prompt" ? item : item.trim();
    };

    const id = stringValue("id");
    if (!id) errors.push(`${label}.id is required.`);
    else if (!AUTOMATION_ID_PATTERN.test(id))
      errors.push(`${label}.id must contain only letters, digits, ".", "_", or "-".`);
    else if (ids.has(id)) errors.push(`Duplicate automation id "${id}".`);
    else ids.add(id);

    const enabledValue = table.enabled;
    if (typeof enabledValue !== "boolean") errors.push(`${label}.enabled must be a boolean.`);
    if (table.kind !== undefined) {
      errors.push(
        `${label}.kind is not supported; scheduled estimation belongs in [[estimations]].`,
      );
    }
    const promptSource = parsePromptSource(stringValue("prompt"), stringValue("prompt_file"), {
      label,
      errors,
    });

    const schedule = parseCronOrIntervalSchedule(table, { label }, errors);

    // PR creation is opt-in per automation: omitted or `false` means no PR,
    // no review branch, and no PR labels for this schedule's occurrences.
    const openPrValue = table.open_pr;
    const openPr = typeof openPrValue === "boolean" ? openPrValue : false;
    if (openPrValue !== undefined && openPrValue !== null && typeof openPrValue !== "boolean") {
      errors.push(`${label}.open_pr must be a boolean.`);
    }

    const repo = stringValue("repo");
    if (repo && options.repoNames && !options.repoNames.has(repo)) {
      errors.push(`${label}.repo "${repo}" does not match any [[repos]] name.`);
    }

    const selection = parseAgentSelection(table, { label, id }, errors);

    const allowNoChangesValue = table.allow_no_changes;
    const allowNoChanges = typeof allowNoChangesValue === "boolean" ? allowNoChangesValue : false;
    if (
      allowNoChangesValue !== undefined &&
      allowNoChangesValue !== null &&
      typeof allowNoChangesValue !== "boolean"
    ) {
      errors.push(`${label}.allow_no_changes must be a boolean.`);
    }

    const onUsageLimit = parseUsageLimitPolicy(table.on_usage_limit, label, errors);

    if (id && typeof enabledValue === "boolean" && promptSource && schedule) {
      automations.push({
        id,
        enabled: enabledValue,
        ...promptSource,
        cron: schedule.cron,
        interval: schedule.interval,
        intervalMs: schedule.intervalMs,
        repo,
        openPr,
        allowNoChanges,
        ...(onUsageLimit ? { onUsageLimit } : {}),
        ...selection,
      });
    }
  }
  return { automations, errors };
}

/** Value-taking review flag; its separate value is the next token. */
const PR_FLAGS_WITH_VALUE = new Set(["--auto-review-iterations"]);
/** PR/review flags in every form the CLI accepts, bare or `--flag=value`. */
const PR_FLAG_PATTERN = /^(?:--create-pr|--auto-review(?:-iterations)?)(?:=.*)?$/;
/** `--create-pr` forms that actually enable PR creation (`--create-pr=false` is not one). */
export const CREATE_PR_PATTERN = /^--create-pr(?:=(?!false$).*)?$/;

/**
 * `args` without any PR/review flag (`--create-pr`, `--auto-review`,
 * `--auto-review-iterations`, bare or `--flag=value`, with a separate value).
 */
export function withoutPrFlags(args: readonly string[]): string[] {
  const filtered: string[] = [];
  let skipNext = false;
  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (PR_FLAGS_WITH_VALUE.has(arg)) {
      skipNext = true;
      continue;
    }
    if (PR_FLAG_PATTERN.test(arg)) continue;
    filtered.push(arg);
  }
  return filtered;
}

/**
 * CLI args for one automation occurrence, derived from the workspace/task
 * default flags (`[defaults].worker_task_args` or `workerTaskArgs()`).
 *
 * The automation's own `open_pr` setting is the source of truth for PR
 * creation — never an inherited flag list:
 *
 * - `open_pr = true`: the defaults pass through with `--create-pr` appended
 *   when missing, so the setting alone guarantees PR creation; auto-review
 *   and PR labels keep working exactly as configured.
 * - `open_pr` off (the default): strip every PR/review flag from the
 *   defaults (so workspace-level `--create-pr --auto-review` — in bare or
 *   `--flag=value` form — cannot leak in) and append `--no-git` so the run
 *   makes no branch, no push, and no PR — the work lands wherever the
 *   prompt says it should.
 *
 * `allow_no_changes = true` appends `--allow-no-changes`, so a run that ends
 * without repository changes is recorded as a successful no-op instead of a
 * failed delivery.
 *
 * Every occurrence also gets `--skip-clarity-check`. The prompt is written by
 * the operator, not taken from a tracker ticket, so a feasibility pass only
 * spends an extra agent call (and harness quota) on every run.
 */
export function automationTaskArgs(
  automation: { openPr?: boolean; allowNoChanges?: boolean },
  baseArgs: string[],
): string[] {
  let args: string[];
  if (automation.openPr) {
    args = baseArgs.some((arg) => CREATE_PR_PATTERN.test(arg))
      ? [...baseArgs]
      : [...baseArgs, "--create-pr"];
  } else {
    const filtered = withoutPrFlags(baseArgs);
    if (!filtered.includes("--no-git")) filtered.push("--no-git");
    args = filtered;
  }
  if (automation.allowNoChanges && !args.includes("--allow-no-changes")) {
    args.push("--allow-no-changes");
  }
  if (!args.includes("--skip-clarity-check")) args.push("--skip-clarity-check");
  return args;
}

/**
 * Warn when the project still has a `.devintern-code/automations.toml`.
 *
 * That file is no longer read: automations are configured as
 * `[[automations]]` in the workspace's `workspace.toml`.
 *
 * @param startDir - Directory to search for the project config from
 * @returns Whether a warning was printed
 */
export function warnIgnoredProjectAutomations(startDir: string = process.cwd()): boolean {
  const path = join(resolveProjectConfigDir(startDir), "automations.toml");
  if (!existsSync(path)) return false;
  console.warn(`⚠️  Ignoring ${path}: automations are no longer read from the project.`);
  console.warn("   Move its [[automations]] entries to ~/.devintern/workspace.toml.");
  return true;
}
