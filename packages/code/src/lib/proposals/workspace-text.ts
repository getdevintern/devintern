/**
 * The raw `workspace.toml` text as the configuration assistant sees it.
 *
 * The assistant edits the whole file, so it needs the raw text, but the file
 * can hold secrets inline (`[repos.env]`, `[teams.env]`, `[error_monitors.env]`
 * tables and `user:token@` URL credentials). Those values are swapped for
 * numbered placeholders (`"__DEVINTERN_SECRET_1__"`) before the text leaves
 * the process (env keys known to be plain settings stay as written, see
 * `plain-env-keys.ts`), and swapped back when a proposal is stored. Restoring needs the
 * exact base text the placeholders were numbered against, which is why a
 * proposal must name the `baseHash` of the file it edited.
 */

import { createHash } from "crypto";
import { readFileSync } from "fs";

import { parseToml } from "../workspace/toml";
import { isPlainEnvValue } from "./plain-env-keys";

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
  /**
   * Where the secret is used: `env:<table path>.<key>` for an env value,
   * `url:<scheme>//<host>` for URL credentials. A restored edit may not use
   * the secret anywhere else (see {@link SecretMap.relocated}).
   */
  locations: Set<string>;
}

/** Numbered secret occurrences shared by every text redacted with it. */
export class SecretMap {
  private readonly entries: SecretEntry[] = [];
  /** Env values shown as written, kept so {@link relocated} sees their use. */
  private readonly plain: { value: string; location: string }[] = [];

  /** Learn the secrets in `text` (env table values and URL credentials). */
  learn(text: string): this {
    for (const { value, location, plain } of envValues(text)) {
      if (plain) {
        this.plain.push({ value, location });
        continue;
      }
      for (const raw of quotedForms(value)) {
        if (text.includes(raw)) this.add(raw, value, true, location);
      }
    }
    for (const { userinfo, location } of urlUserinfo(text)) {
      this.add(userinfo, userinfo, false, location);
    }
    return this;
  }

  private add(raw: string, value: string, quoted: boolean, location: string): void {
    const existing = this.entries.find((entry) => entry.raw === raw);
    if (existing) {
      existing.locations.add(location);
      return;
    }
    const name = `__DEVINTERN_SECRET_${this.entries.length + 1}__`;
    const placeholder = quoted ? `"${name}"` : name;
    this.entries.push({ raw, value, quoted, placeholder, locations: new Set([location]) });
  }

  /**
   * Every location a value is used at: secrets across their occurrence forms,
   * plus env values shown as written.
   */
  private locationsByValue(): Map<string, Set<string>> {
    const byValue = new Map<string, Set<string>>();
    const record = (value: string, location: string): void => {
      byValue.set(value, (byValue.get(value) ?? new Set<string>()).add(location));
    };
    for (const entry of this.entries) {
      for (const location of entry.locations) record(entry.value, location);
    }
    for (const { value, location } of this.plain) record(value, location);
    return byValue;
  }

  /** Replace every learned secret form with its placeholder. */
  private substitute(text: string): string {
    let redacted = text;
    // Longest first, so a token never matches inside a longer one.
    const ordered = [...this.entries].sort((a, b) => b.raw.length - a.raw.length);
    for (const entry of ordered) redacted = redacted.split(entry.raw).join(entry.placeholder);
    return redacted;
  }

  /** Secrets whose value would still show after {@link substitute}. */
  private leaking(redacted: string): SecretEntry[] {
    return this.entries.filter(
      (entry) => entry.value.length >= 4 && redacted.includes(entry.value),
    );
  }

  /**
   * Replace every learned secret with its placeholder.
   *
   * @returns The redacted text, or null when a secret value would still show
   *   (a form this redaction does not understand, such as a multi-line string).
   */
  redact(text: string): string | null {
    const redacted = this.substitute(text);
    return this.leaking(redacted).length > 0 ? null : redacted;
  }

  /**
   * Where the secrets that make {@link redact} withhold `text` are set: env key
   * paths or URL hosts, never a value.
   */
  withheldBy(text: string): string[] {
    const places = this.leaking(this.substitute(text)).flatMap((entry) =>
      [...entry.locations].map((location) =>
        location.startsWith("env:")
          ? location.slice("env:".length)
          : `credentials of a ${location.slice("url:".length)} URL`,
      ),
    );
    // A path holds entry names, which can themselves contain a secret value.
    const masked = places.map((place) =>
      this.entries.reduce(
        (label, { value }) => (value.length >= 4 ? label.split(value).join("***") : label),
        place,
      ),
    );
    return [...new Set(masked)];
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

  /**
   * Placeholders whose secret `text` uses somewhere it was not used before:
   * URL credentials on another host (or scheme), or an env secret under
   * another key or table. Restoring such an edit would hand the real
   * credential to a destination nobody chose, for example pushing with a
   * GitHub token to another host, so it must be refused.
   */
  relocated(text: string): string[] {
    const secrets = new Set(this.entries.map((entry) => entry.value));
    const before = this.locationsByValue();
    const after = new SecretMap().learn(text).locationsByValue();
    const moved = new Set<string>();
    for (const [value, locations] of after) {
      const allowed = before.get(value);
      if (!secrets.has(value) || !allowed) continue;
      if ([...locations].every((location) => allowed.has(location))) continue;
      for (const entry of this.entries) if (entry.value === value) moved.add(entry.placeholder);
    }
    return [...moved];
  }
}

/** Path label of an array item: its `name` or `id` when it has one, else its index. */
function itemLabel(item: unknown, index: number): string {
  if (item !== null && typeof item === "object" && !Array.isArray(item)) {
    const { name, id } = item as Record<string, unknown>;
    if (typeof name === "string") return `[name=${name}]`;
    if (typeof id === "string") return `[id=${id}]`;
  }
  return `[${index}]`;
}

/** One string in an `env` table. */
interface EnvValue {
  value: string;
  /** `env:<table path>.<key>`. */
  location: string;
  /** Whether it may be shown as written. */
  plain: boolean;
}

/** String values of every `env` table anywhere in the document, with their key path. */
function envValues(text: string): EnvValue[] {
  let document: Record<string, unknown>;
  try {
    document = parseToml(text);
  } catch {
    return [];
  }
  const values: EnvValue[] = [];
  // `key` is set only for a direct entry of an env table.
  const walk = (node: unknown, path: string, depth: number, key?: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}${itemLabel(item, index)}`, depth));
      return;
    }
    if (node === null || typeof node !== "object") {
      if (depth > 0 && typeof node === "string" && node !== "") {
        const plain = key !== undefined && isPlainEnvValue(key, node);
        values.push({ value: node, location: `env:${path}`, plain });
      }
      return;
    }
    for (const [name, child] of Object.entries(node)) {
      const childPath = path ? `${path}.${name}` : name;
      // depth: 0 outside env, 1 in an env table, 2 or more nested below one.
      const childDepth = depth > 0 ? depth + 1 : name === "env" ? 1 : 0;
      walk(child, childPath, childDepth, depth === 1 ? name : undefined);
    }
  };
  walk(document, "", 0);
  return values;
}

/** How a string value can appear in TOML source: a basic or a literal string. */
function quotedForms(value: string): string[] {
  const forms = [JSON.stringify(value)];
  if (!value.includes("'") && !value.includes("\n")) forms.push(`'${value}'`);
  return forms;
}

/** Credential-bearing URL userinfo (`user:password@`, any userinfo on http(s)). */
function urlUserinfo(text: string): { userinfo: string; location: string }[] {
  const found: { userinfo: string; location: string }[] = [];
  for (const match of text.matchAll(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s"']+)@([^/\s"'?#]*)/gi)) {
    const [, scheme = "", userinfo = "", host = ""] = match;
    if (userinfo.includes(":") || /^https?:/i.test(scheme)) {
      found.push({ userinfo, location: `url:${scheme.toLowerCase()}${host.toLowerCase()}` });
    }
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
  /** Where the secrets that withheld the text are set (empty when it is shown). */
  withheldBy: string[];
}

/** Redact a `workspace.toml` text for the assistant. */
export function redactWorkspaceText(text: string): RedactedWorkspaceText {
  const map = new SecretMap().learn(text);
  const redacted = map.redact(text);
  const count = redacted === null ? 0 : new Set(redacted.match(PLACEHOLDER_PATTERN)).size;
  return {
    text: redacted,
    baseHash: hashWorkspaceText(text),
    redactedSecrets: count,
    withheldBy: redacted === null ? map.withheldBy(text) : [],
  };
}
