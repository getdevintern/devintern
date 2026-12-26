/** The failure cause most runs of a group share, whatever paths and ids their reasons name. */

import { LAST_AGENT_OUTPUT_PREFIX } from "../review/agent-failure";
import { stripAnsi } from "../observability/worker-logs";
import { formatFailureCause } from "../state/run-outcome";
import type { AdvisorRun } from "./data";

/** Longest cause named; a finding's detail stays a short sentence. */
const MAX_CAUSE_CHARS = 120;
/** A cause is named when it covers at least this share of the runs. */
const COMMON_SHARE = 0.5;
/** Stands for a part that differs between runs. */
const MASK = "…";

/** `ENOSPC: no space left on device, mkdir '/tmp/x'`: only the description is the cause. */
const SYSTEM_ERROR = /\bE[A-Z][A-Z0-9]+: ([a-z][^,'"]*), [a-z]\w*/;

/** A quoted path, which may hold spaces. An apostrophe inside a word (`couldn't`) is no quote. */
const QUOTED_PATH = /(?<!\w)(['"`])[^'"`]*[/\\][^'"`]*\1(?!\w)/g;

/** The cause a run recorded on one redacted line, without its stage prefix. */
function causeOf(run: AdvisorRun): string {
  let reason = stripAnsi(run.reason ?? "").trim();
  const prefix = `${run.failureStage}: `;
  if (reason.startsWith(prefix)) reason = reason.slice(prefix.length);
  // "exited with code 1" says less than the agent's last words.
  const output = reason.lastIndexOf(LAST_AGENT_OUTPUT_PREFIX);
  if (output >= 0) reason = reason.slice(output + LAST_AGENT_OUTPUT_PREFIX.length);
  const cause = formatFailureCause(reason, Infinity);
  return SYSTEM_ERROR.exec(cause)?.[1] ?? cause;
}

/** Mask what differs between runs of one problem: URLs, paths, and every word with a digit. */
function maskVariableParts(cause: string): string {
  return cause
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, MASK)
    .replace(QUOTED_PATH, MASK)
    .replace(/\S*[/\\]\S*/g, MASK)
    .replace(/[\w.:-]*\d[\w.:-]*\b/g, MASK)
    .replace(/…(?:\s*…)+/g, MASK);
}

/**
 * The most common cause as `9 of 10: no space left on device`; undefined when
 * none covers half of the runs. Parts that differ between its runs read `…`.
 */
export function commonCause(runs: readonly AdvisorRun[]): string | undefined {
  const groups = new Map<string, { count: number; masked: string; texts: Set<string> }>();
  for (const run of runs) {
    const text = causeOf(run);
    const masked = maskVariableParts(text);
    // Only a path or an id: that names no cause.
    if (!/\p{L}/u.test(masked)) continue;
    const key = masked.toLowerCase();
    const group = groups.get(key) ?? { count: 0, masked, texts: new Set() };
    group.count++;
    group.texts.add(text);
    groups.set(key, group);
  }
  const [top] = [...groups.values()].sort((a, b) => b.count - a.count);
  if (!top || top.count / runs.length < COMMON_SHARE) return undefined;
  const [first] = top.texts;
  const cause = top.texts.size === 1 && first ? first : top.masked;
  return `${top.count} of ${runs.length}: ${formatFailureCause(cause, MAX_CAUSE_CHARS)}`;
}
