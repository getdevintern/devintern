/**
 * Set `enabled = false` in one `[[automations]]` entry of `workspace.toml` as a
 * text edit, so comments and formatting stay as they are.
 */

import { isDeepStrictEqual } from "util";

import { parseToml } from "../workspace/toml";

export type PauseEntryResult =
  | { ok: true; text: string }
  /** `unsupported`: the entry is written in a form this cannot edit safely. */
  | { ok: false; reason: "not_found" | "already_paused" | "unsupported" };

/**
 * What decides where a line starts a statement: strings (a multi-line one can
 * hold text that looks like TOML), comments, brackets and line ends.
 */
const TOKENS =
  /"""(?:[^"\\]|\\[\s\S]|"(?!""))*"{3,5}|'''(?:[^']|'(?!''))*'{3,5}|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|#[^\n]*|[[\]{}\n]/g;

/** Offsets of the lines outside any multi-line string or array. */
function statementOffsets(text: string): number[] {
  const offsets = [0];
  let depth = 0;
  for (const { 0: token, index } of text.matchAll(TOKENS)) {
    if (token === "[" || token === "{") depth++;
    else if (token === "]" || token === "}") depth--;
    else if (token === "\n" && depth === 0) offsets.push(index + 1);
  }
  return offsets;
}

const ENTRY_HEADER = /^[ \t]*\[\[[ \t]*(?:automations|"automations"|'automations')[ \t]*\]\]/;
const ANY_HEADER = /^[ \t]*\[/;
const ENABLED_TRUE = /^[ \t]*(?:enabled|"enabled"|'enabled')[ \t]*=[ \t]*(?=true\b)/;

/** Offset of the `true` in the `enabled = true` of the entry at `position`; -1 without one. */
function enabledValueOffset(text: string, position: number): number {
  let entry = -1;
  let inEntry = false;
  for (const offset of statementOffsets(text)) {
    const end = text.indexOf("\n", offset);
    const line = text.slice(offset, end === -1 ? undefined : end);
    if (ANY_HEADER.test(line)) {
      inEntry = ENTRY_HEADER.test(line) && ++entry === position;
    } else if (inEntry) {
      const key = ENABLED_TRUE.exec(line)?.[0];
      if (key) return offset + key.length;
    }
  }
  return -1;
}

type Entry = Record<string, unknown>;

function entriesOf(document: Record<string, unknown>): Entry[] {
  return Array.isArray(document.automations) ? (document.automations as Entry[]) : [];
}

/**
 * Pause the automation `id`. The result is parsed again and compared, so an
 * edit that would change anything but this entry's `enabled` is refused.
 *
 * @throws When `text` is not valid TOML
 */
export function pauseAutomationEntry(text: string, id: string): PauseEntryResult {
  const expected = parseToml(text);
  const position = entriesOf(expected).findIndex((entry) => entry.id === id);
  const entry = entriesOf(expected)[position];
  if (!entry) return { ok: false, reason: "not_found" };
  if (entry.enabled === false) return { ok: false, reason: "already_paused" };
  const offset = enabledValueOffset(text, position);
  if (offset === -1) return { ok: false, reason: "unsupported" };
  const paused = `${text.slice(0, offset)}false${text.slice(offset + "true".length)}`;
  entry.enabled = false;
  return isDeepStrictEqual(parseToml(paused), expected)
    ? { ok: true, text: paused }
    : { ok: false, reason: "unsupported" };
}
