/**
 * Credential redaction for a git diff that is parsed again later. The shared
 * redactor works on running text, where a value may start on the line after
 * its key; in a diff that would take the next line's `+`, or the next file's
 * header. Here every line stays a line and keeps its prefix, so files and
 * hunk counts still match.
 */

import {
  redactCredentialShapes,
  redactPrivateKeyBlocks,
  redactSecretAssignments,
  redactText,
} from "@devintern/utils";

const FILE_START = "diff --git ";
/** Lines before a file's hunks that name it. A path such as `token=x` is a name, not a value. */
const FILE_HEADER =
  /^(?:diff |index |--- |\+\+\+ |(?:old|new|new file|deleted file) mode |(?:rename|copy) (?:from|to) |(?:dis)?similarity index |Binary files )/;
/** Git's `\ No newline at end of file`, which belongs to the line above it. */
const NO_NEWLINE = "\\ ";

type Side = "old" | "new";
const SIDES: Record<string, readonly Side[]> = {
  "-": ["old"],
  "+": ["new"],
  " ": ["old", "new"],
};
const BOTH_SIDES: readonly Side[] = ["old", "new"];

interface ContentLine {
  /** Index in the diff's lines. */
  at: number;
  prefix: string;
  sides: readonly Side[];
  text: string;
}

/** Number of files in a git diff. Content lines have a prefix, so they never match. */
export function countDiffFiles(diff: string): number {
  return diff.split("\n").filter((line) => line.startsWith(FILE_START)).length;
}

/** Mask private keys on each side of one file, since a key may be only partly changed. */
function maskPrivateKeys(content: readonly ContentLine[]): ContentLine[] {
  const masked = content.map((line) => ({ ...line }));
  for (const side of ["old", "new"] as const) {
    const indexes = content.flatMap((line, index) => (line.sides.includes(side) ? [index] : []));
    const before = indexes.map((index) => content[index]!.text).join("\n");
    const after = redactPrivateKeyBlocks(before);
    if (after === before) continue;
    for (const [position, text] of after.split("\n").entries()) {
      const index = indexes[position]!;
      if (text !== content[index]!.text) masked[index]!.text = text;
    }
  }
  return masked;
}

/** A key's separator at the end of a line, with the value still to come. */
const OPEN_ASSIGNMENT = /[:=]\s*$/;
/** A line that is one literal and nothing else; not a `KEY=value`, a call, or the next key. */
const LONE_VALUE =
  /^(?:"[^"]*"|'[^']*'|(?![\w.-]+[:=]\S)[^\s"'(){}[\]<>]{5,}[^\s"'(){}[\]<>:=,;])[,;]?$/;

/** Mask the content lines of one file. */
function redactContent(content: readonly ContentLine[]): ContentLine[] {
  const open: Partial<Record<Side, string>> = {};
  return maskPrivateKeys(content).map((line) => {
    let text = redactText(line.text);
    if (LONE_VALUE.test(line.text.trim())) {
      for (const side of line.sides) {
        const key = open[side];
        if (key === undefined) continue;
        const value = redactSecretAssignments(`${key}\n${line.text}`).split("\n")[1];
        if (value !== undefined && value !== line.text) text = value;
      }
    }
    for (const side of line.sides) {
      open[side] = OPEN_ASSIGNMENT.test(line.text) ? line.text : undefined;
    }
    return { ...line, text };
  });
}

/**
 * Mask credentials in a `git diff`, keeping its lines, prefixes and file
 * headers. Text around the files is masked line by line too. Masking the
 * result again changes nothing, so a diff may be redacted before it is cut and
 * once more when it is stored.
 */
export function redactDiff(diff: string): string {
  const lines = diff.split("\n");
  const out = [...lines];
  let content: ContentLine[] = [];
  let inHunks = false;
  const finishFile = () => {
    for (const { at, prefix, text } of redactContent(content)) out[at] = prefix + text;
    content = [];
  };
  for (const [at, line] of lines.entries()) {
    if (line.startsWith(FILE_START)) {
      finishFile();
      inHunks = false;
    } else if (line.startsWith("@@")) {
      inHunks = true;
      out[at] = redactText(line);
      continue;
    }
    const prefix = line.slice(0, 1);
    const sides = inHunks ? SIDES[prefix] : undefined;
    if (sides) {
      content.push({ at, prefix, sides, text: line.slice(1) });
    } else if (inHunks ? line.startsWith(NO_NEWLINE) : FILE_HEADER.test(line)) {
      // A name may still contain a token.
      out[at] = redactCredentialShapes(line);
    } else if (line !== "") {
      content.push({ at, prefix: "", sides: BOTH_SIDES, text: line });
    }
  }
  finishFile();
  return out.join("\n");
}
