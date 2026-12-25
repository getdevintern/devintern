/**
 * What try mode prints: the suggestions, and the waiting line during the scan.
 *
 * Titles, summaries, and file names come from an agent that read an untrusted
 * repository, so nothing here prints them before {@link oneLine}.
 */

import { stripVTControlCharacters } from "util";

import { isShuttingDown } from "../cli/shutdown-state";

/** Longest reason, title, or file line, on terminals wide enough for it. */
const MAX_TEXT_WIDTH = 100;

/** Files named under a suggestion before `+N more`. */
const MAX_FILES_SHOWN = 3;

const INDENT = "      ";

/** Strip escape sequences and control characters; line breaks and tabs stay. */
export function stripControls(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}]/gu, "");
}

/** {@link stripControls}, with every run of whitespace collapsed to one space. */
export function oneLine(text: string): string {
  return stripControls(text).replace(/\s+/g, " ").trim();
}

/** Cut `text` to `width` terminal columns, ending in `…` when something was cut. */
function shorten(text: string, width: number): string {
  if (Bun.stringWidth(text) <= width) return text;
  let kept = "";
  let used = 0;
  for (const char of text) {
    used += Bun.stringWidth(char);
    if (used > width - 1) break;
    kept += char;
  }
  return `${kept.trimEnd()}…`;
}

/** The first sentence of `text` as one line; all of it when no sentence ends. */
export function firstSentence(text: string): string {
  const line = oneLine(text);
  // A period inside a name (`order.ts`) or after an abbreviation ends nothing.
  return /^.*?(?<!\b(?:e\.g|i\.e|etc|vs|cf))[.!?][)"'`]*(?=\s|$)/i.exec(line)?.[0] ?? line;
}

/** `a.ts, b.ts, c.ts, +2 more`, within `width`; the count is never cut off. */
function fileLine(files: readonly string[], width: number): string {
  const names = files.map(oneLine).filter(Boolean);
  const hidden = names.length - MAX_FILES_SHOWN;
  const more = hidden > 0 ? `, +${hidden} more` : "";
  return shorten(names.slice(0, MAX_FILES_SHOWN).join(", "), width - more.length) + more;
}

/**
 * The lines of one suggestion: numbered title, reason, files. A line with
 * nothing to say is left out.
 *
 * @param columns - Terminal width, when known
 */
export function suggestionLines(
  task: { title: string; summary?: string; files?: readonly string[] },
  number: number,
  columns?: number,
): string[] {
  const width = Math.max(20, Math.min(MAX_TEXT_WIDTH, (columns || Infinity) - INDENT.length - 1));
  const details = [
    shorten(firstSentence(task.summary ?? ""), width),
    fileLine(task.files ?? [], width),
  ];
  return [
    `   ${number}. ${shorten(oneLine(task.title), width)}`,
    ...details.filter(Boolean).map((line) => INDENT + line),
  ];
}

/** The terminal the waiting line is redrawn on. */
export interface TryTerminal {
  columns?: number;
  write(text: string): unknown;
}

const WAITING = "   Reading the repository for small tasks worth doing";
const WAITING_LINE = `${WAITING} (read-only; usually under 3 minutes)…`;
/** The first one that fits is redrawn: a wrapped line could not be updated in place. */
const WAITING_VARIANTS = [WAITING_LINE, `${WAITING} (read-only)…`, "   Reading the repository…"];

/**
 * Say that the scan is running. On a terminal, one line with the elapsed time,
 * updated in place; without one, a plain line logged once.
 *
 * @returns Ends the wait: stops the updates and clears the line.
 */
export function showScanWait(
  log: (message: string) => void,
  terminal: TryTerminal | undefined,
): () => void {
  if (!terminal) {
    log(WAITING_LINE);
    return () => {};
  }
  const started = Date.now();
  // Once Ctrl+C is being handled the screen belongs to the shutdown messages.
  const write = (text: string) => {
    if (!isShuttingDown()) terminal.write(`\r\x1b[K${text}`);
  };
  const draw = () => {
    const elapsed = `  ${Math.floor((Date.now() - started) / 1000)}s`;
    const room = (terminal.columns || 80) - elapsed.length - 1;
    const line = WAITING_VARIANTS.find((variant) => variant.length <= room) ?? "";
    write(line + elapsed);
  };
  draw();
  const timer = setInterval(draw, 1000);
  // Ctrl+C mid-line: end the line so the shell prompt gets its own, then let the
  // signal do what it would have done without this one-shot listener.
  const onInterrupt = () => {
    clearInterval(timer);
    terminal.write("\n");
    process.kill(process.pid, "SIGINT");
  };
  process.once("SIGINT", onInterrupt);
  return () => {
    clearInterval(timer);
    process.off("SIGINT", onInterrupt);
    write("");
  };
}
