/**
 * The raw `workspace.toml` text as the configuration assistant sees it.
 *
 * The assistant edits the whole file, so it needs the raw text, but the file
 * can hold secrets inline (`[repos.env]`, `[teams.env]`, `[error_monitors.env]`
 * tables and `user:token@` URL credentials). Those values are swapped for
 * numbered placeholders (`"__DEVINTERN_SECRET_1__"`) before the text leaves
 * the process, and swapped back when a proposal is stored. Restoring needs the
 * exact base text the placeholders were numbered against, which is why a
 * proposal must name the `baseHash` of the file it edited.
 */

import { createHash } from "crypto";
import { readFileSync } from "fs";

import { parseToml } from "../workspace/toml";

/** sha256 (hex) of a `workspace.toml` text, the proposal `baseHash`. */
export function hashWorkspaceText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The current file text and its hash, or null when it cannot be read. */
export function readWorkspaceText(configPath: string): { text: string; hash: string } | null {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    return null;
  }
  return { text, hash: hashWorkspaceText(text) };
}

const PLACEHOLDER_PATTERN = /__DEVINTERN_SECRET_(\d+)__/g;

/** One secret occurrence form and its placeholder. */
interface SecretEntry {
  /** Exact text replaced (a quoted TOML string token, or bare URL userinfo). */
  raw: string;
  /** Text it is replaced with. */
  placeholder: string;
  /** Whether `raw` is a quoted token (restorable from either quote style). */
  quoted: boolean;
  /** The decoded secret value, for the leak check. */
  value: string;
}

/** Numbered secret occurrences shared by every text redacted with it. */
export class SecretMap {
  private readonly entries: SecretEntry[] = [];

  /** Learn the secrets in `text` (env table values and URL credentials). */
  learn(text: string): this {
    for (const value of envValues(text)) {
      for (const raw of quotedForms(value)) {
        if (text.includes(raw)) this.add(raw, value, true);
      }
    }
    for (const userinfo of urlUserinfo(text)) this.add(userinfo, userinfo, false);
    return this;
  }

  private add(raw: string, value: string, quoted: boolean): void {
    if (this.entries.some((entry) => entry.raw === raw)) return;
    const name = `__DEVINTERN_SECRET_${this.entries.length + 1}__`;
    this.entries.push({ raw, value, quoted, placeholder: quoted ? `"${name}"` : name });
  }

  /**
   * Replace every learned secret with its placeholder.
   *
   * @returns The redacted text, or null when a secret value would still show
   *   (a form this redaction does not understand, such as a multi-line string).
   */
  redact(text: string): string | null {
    let redacted = text;
    // Longest first, so a token never matches inside a longer one.
    const ordered = [...this.entries].sort((a, b) => b.raw.length - a.raw.length);
    for (const entry of ordered) redacted = redacted.split(entry.raw).join(entry.placeholder);
    const leaked = this.entries.some(
      (entry) => entry.value.length >= 4 && redacted.includes(entry.value),
    );
    return leaked ? null : redacted;
  }

  /** Hide learned secrets in a message (validation errors can quote values). */
  redactMessage(message: string): string {
    let redacted = message;
    for (const entry of this.entries) {
      redacted = redacted.split(entry.raw).join(entry.placeholder);
      if (entry.value.length >= 4) redacted = redacted.split(entry.value).join(entry.placeholder);
    }
    return redacted;
  }

  /**
   * Put the secrets back into text the assistant edited.
   *
   * @returns The restored text, or the placeholders that match no secret.
   */
  restore(text: string): { ok: true; text: string } | { ok: false; unknown: string[] } {
    let restored = text;
    for (const entry of this.entries) {
      const forms = entry.quoted
        ? [entry.placeholder, `'${entry.placeholder.slice(1, -1)}'`]
        : [entry.placeholder];
      for (const form of forms) restored = restored.split(form).join(entry.raw);
    }
    const unknown = [...new Set(restored.match(PLACEHOLDER_PATTERN) ?? [])];
    return unknown.length > 0 ? { ok: false, unknown } : { ok: true, text: restored };
  }

  /**
   * Placeholders whose secret shows in `text` somewhere {@link learn} would
   * not find it again (outside an env table or URL userinfo). Such a secret
   * would come back in plain text the next time the file is redacted, so a
   * restored edit that moves a placeholder there must be refused.
   */
  unprotected(text: string): string[] {
    const relearned = new SecretMap().learn(text);
    const known = new Set(relearned.entries.map((entry) => entry.raw));
    return this.entries
      .filter((entry) => text.includes(entry.raw) && !known.has(entry.raw))
      .map((entry) => entry.placeholder);
  }
}

/** String values of every `env` table anywhere in the document. */
function envValues(text: string): string[] {
  let document: Record<string, unknown>;
  try {
    document = parseToml(text);
  } catch {
    return [];
  }
  const values: string[] = [];
  const walk = (node: unknown, inEnv: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, inEnv);
      return;
    }
    if (node === null || typeof node !== "object") {
      if (inEnv && typeof node === "string" && node !== "") values.push(node);
      return;
    }
    for (const [key, child] of Object.entries(node)) walk(child, inEnv || key === "env");
  };
  walk(document, false);
  return values;
}

/** How a string value can appear in TOML source: a basic or a literal string. */
function quotedForms(value: string): string[] {
  const forms = [JSON.stringify(value)];
  if (!value.includes("'") && !value.includes("\n")) forms.push(`'${value}'`);
  return forms;
}

/** Credential-bearing URL userinfo (`user:password@`, any userinfo on http(s)). */
function urlUserinfo(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s"']+)@/gi)) {
    const [, scheme = "", userinfo = ""] = match;
    if (userinfo.includes(":") || /^https?:/i.test(scheme)) found.push(userinfo);
  }
  return found;
}

/** `workspace.toml` as the assistant may see it. */
export interface RedactedWorkspaceText {
  /** Text with secrets replaced, or null when they could not all be hidden. */
  text: string | null;
  /** sha256 of the real file, the `baseHash` a proposal must name. */
  baseHash: string;
  /** How many distinct secret placeholders the text holds. */
  redactedSecrets: number;
}

/** Redact a `workspace.toml` text for the assistant. */
export function redactWorkspaceText(text: string): RedactedWorkspaceText {
  const map = new SecretMap().learn(text);
  const redacted = map.redact(text);
  const count = redacted === null ? 0 : new Set(redacted.match(PLACEHOLDER_PATTERN)).size;
  return { text: redacted, baseHash: hashWorkspaceText(text), redactedSecrets: count };
}
