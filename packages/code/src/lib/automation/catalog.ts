/**
 * Bundled automation catalog.
 *
 * A versioned, shareable set of named automation packs ships with the package
 * under `catalog/`: a `catalog.json` index plus one directory per pack holding
 * `pack.json` and `prompt.md`. Packs are generic maintenance recipes for the
 * user's own repositories, not DevIntern self-monitoring. This module loads and
 * validates that catalog. It never writes to the workspace — see
 * `install.ts` for `devintern automations add`.
 *
 * Validation is intentionally pure filesystem work so `devintern doctor` can
 * report broken entries (missing prompt files, duplicate ids, invalid
 * schedules) and orphaned pack directories (present but unlisted) without
 * touching the network.
 */

import { existsSync, readFileSync, readdirSync } from "fs";
import { dirname, isAbsolute, join, relative, resolve } from "path";
import { fileURLToPath } from "url";

import { isSignalId, SIGNAL_IDS } from "../advisor/signals";
import type { SignalId } from "../advisor/signals";
import { parseCronOrIntervalSchedule } from "./config";

export const CATALOG_INDEX_FILE = "catalog.json";
export const CATALOG_PACKS_DIR = "packs";
export const PACK_MANIFEST_FILE = "pack.json";
export const PACK_PROMPT_FILE = "prompt.md";

/** Cron-or-interval schedule for a pack (same grammar as `[[automations]]`). */
export interface CatalogSchedule {
  cron?: string;
  interval?: string;
}

/** A fully resolved catalog pack, with its prompt text inlined. */
export interface CatalogPack {
  id: string;
  name: string;
  description: string;
  schedule: CatalogSchedule;
  openPr: boolean;
  /** Pack revision, bumped when the prompt or schedule changes meaningfully. */
  version: number;
  /** Whether a run that changes nothing is a success (`allow_no_changes`). */
  allowNoChanges: boolean;
  /**
   * Advisor signals that must all hold for the pack to be suggested for a
   * repository. Without it the pack is installable but never suggested.
   */
  usefulWhen?: SignalId[];
  /** Resolved prompt body (the contents of `prompt.md`). */
  prompt: string;
  /** Pack-relative prompt file name. */
  promptFile: string;
  /** Absolute pack directory. */
  dir: string;
}

/** Lightweight pack listing entry (no prompt body). */
export interface CatalogPackSummary {
  id: string;
  name: string;
  description: string;
  schedule: CatalogSchedule;
  openPr: boolean;
  allowNoChanges: boolean;
}

/** One catalog problem. Broken entries are errors; orphaned ones are warnings. */
export interface CatalogIssue {
  level: "error" | "warn";
  packId: string;
  message: string;
}

export interface CatalogValidation {
  packs: CatalogPack[];
  issues: CatalogIssue[];
}

/**
 * Resolve the bundled `catalog/` directory relative to this module.
 *
 * Handles both the source layout (`src/lib/automation/` → `../../../catalog`)
 * and the bundled dist layout (`dist/index.js` → `../catalog`), mirroring the
 * prompt catalog loader.
 */
export function defaultCatalogDir(metaUrl: string = import.meta.url): string {
  const moduleDir = dirname(fileURLToPath(metaUrl));
  const isBundle = moduleDir.endsWith("/dist") || moduleDir.endsWith("\\dist");
  return isBundle ? join(moduleDir, "catalog") : join(moduleDir, "..", "..", "..", "catalog");
}

function readJsonFile(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${(error as Error).message}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and validate the `catalog.json` index into its declared pack ids. */
export function parseCatalogIndex(value: unknown, sourceLabel: string): string[] {
  if (!isRecord(value)) {
    throw new Error(`${sourceLabel} must be a JSON object.`);
  }
  const packs = value.packs;
  if (!Array.isArray(packs) || packs.some((id) => typeof id !== "string" || !id.trim())) {
    throw new Error(`${sourceLabel}.packs must be an array of non-empty pack id strings.`);
  }
  return (packs as string[]).map((id) => id.trim());
}

/** Reject pack-relative paths that escape the pack directory. */
function resolveInsidePack(packDir: string, relPath: string): string | null {
  if (isAbsolute(relPath)) return null;
  const resolved = resolve(packDir, relPath);
  const rel = relative(packDir, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return resolved;
}

/** Read a required non-empty string field, recording an error when missing. */
function requiredPackString(
  manifest: Record<string, unknown>,
  key: string,
  id: string,
  issues: CatalogIssue[],
): string {
  const value = manifest[key];
  if (typeof value === "string" && value.trim()) return value.trim();
  issues.push({ level: "error", packId: id, message: `Pack "${id}": ${key} is required.` });
  return "";
}

/** Parse and validate a pack's cron-or-interval schedule. */
function parsePackSchedule(
  manifest: Record<string, unknown>,
  id: string,
  issues: CatalogIssue[],
): CatalogSchedule | undefined {
  const scheduleErrors: string[] = [];
  const schedule = parseCronOrIntervalSchedule(
    isRecord(manifest.schedule) ? manifest.schedule : {},
    { label: `Pack "${id}" schedule` },
    scheduleErrors,
  );
  for (const message of scheduleErrors) {
    issues.push({ level: "error", packId: id, message });
  }
  if (!schedule) {
    issues.push({
      level: "error",
      packId: id,
      message: `Pack "${id}": schedule must set exactly one of cron or interval.`,
    });
    return undefined;
  }
  return { cron: schedule.cron, interval: schedule.interval };
}

/** Parse an optional boolean manifest field (defaults to false). */
function parsePackBoolean(
  manifest: Record<string, unknown>,
  key: "openPr" | "allowNoChanges",
  id: string,
  issues: CatalogIssue[],
): boolean {
  const value = manifest[key];
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    issues.push({ level: "error", packId: id, message: `Pack "${id}": ${key} must be a boolean.` });
    return false;
  }
  return value;
}

/** Parse the optional positive-integer `version` (defaults to 1). */
function parsePackVersion(
  manifest: Record<string, unknown>,
  id: string,
  issues: CatalogIssue[],
): number {
  const value = manifest.version;
  if (value === undefined) return 1;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    issues.push({
      level: "error",
      packId: id,
      message: `Pack "${id}": version must be a positive integer.`,
    });
    return 1;
  }
  return value;
}

/** Parse the optional `usefulWhen`: at least one signal id, all known to the advisor. */
function parsePackUsefulWhen(
  manifest: Record<string, unknown>,
  id: string,
  issues: CatalogIssue[],
): SignalId[] | undefined {
  const value = manifest.usefulWhen;
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.length > 0 && value.every(isSignalId)) return value;
  const unknown = Array.isArray(value) ? value.filter((signal) => !isSignalId(signal)) : [];
  const problem =
    unknown.length > 0
      ? `usefulWhen has unknown signal ${unknown.map((signal) => JSON.stringify(signal)).join(", ")}`
      : "usefulWhen must be a non-empty array of signal ids";
  issues.push({
    level: "error",
    packId: id,
    message: `Pack "${id}": ${problem} (known: ${SIGNAL_IDS.join(", ")}).`,
  });
  return undefined;
}

/** Resolve a pack's prompt file and read its body. */
function parsePackPrompt(
  packDir: string,
  manifest: Record<string, unknown>,
  id: string,
  issues: CatalogIssue[],
): { prompt: string; promptFile: string } {
  const promptFile =
    typeof manifest.prompt === "string" && manifest.prompt.trim()
      ? manifest.prompt.trim()
      : PACK_PROMPT_FILE;
  const promptPath = resolveInsidePack(packDir, promptFile);
  if (!promptPath) {
    issues.push({
      level: "error",
      packId: id,
      message: `Pack "${id}": prompt file "${promptFile}" must stay inside the pack directory.`,
    });
    return { prompt: "", promptFile };
  }
  if (!existsSync(promptPath)) {
    issues.push({
      level: "error",
      packId: id,
      message: `Pack "${id}": prompt file "${promptFile}" does not exist.`,
    });
    return { prompt: "", promptFile };
  }
  try {
    return { prompt: readFileSync(promptPath, "utf8"), promptFile };
  } catch (error) {
    issues.push({
      level: "error",
      packId: id,
      message: `Pack "${id}": cannot read prompt file "${promptFile}": ${(error as Error).message}`,
    });
    return { prompt: "", promptFile };
  }
}

/**
 * Parse one `pack.json` and resolve its prompt.
 *
 * @param packDir - Absolute pack directory
 * @param expectedId - Id from the catalog index the manifest must match
 */
function parsePackManifest(
  packDir: string,
  expectedId: string,
): { pack?: CatalogPack; issues: CatalogIssue[] } {
  const issues: CatalogIssue[] = [];
  const fail = (message: string): { issues: CatalogIssue[] } => {
    issues.push({ level: "error", packId: expectedId, message });
    return { issues };
  };

  let manifest: unknown;
  try {
    manifest = readJsonFile(join(packDir, PACK_MANIFEST_FILE));
  } catch (error) {
    return fail(`Pack "${expectedId}": ${(error as Error).message}`);
  }
  if (!isRecord(manifest)) {
    return fail(`Pack "${expectedId}": ${PACK_MANIFEST_FILE} must be a JSON object.`);
  }

  const id = manifest.id;
  if (typeof id !== "string" || !id.trim()) {
    return fail(`Pack "${expectedId}": ${PACK_MANIFEST_FILE}.id must be a non-empty string.`);
  }
  if (id !== expectedId) {
    return fail(
      `Pack "${expectedId}": ${PACK_MANIFEST_FILE}.id "${id}" does not match its directory name.`,
    );
  }

  const usefulWhen = parsePackUsefulWhen(manifest, id, issues);
  const pack: CatalogPack = {
    id,
    name: requiredPackString(manifest, "name", id, issues),
    description: requiredPackString(manifest, "description", id, issues),
    schedule: parsePackSchedule(manifest, id, issues) ?? {},
    version: parsePackVersion(manifest, id, issues),
    openPr: parsePackBoolean(manifest, "openPr", id, issues),
    allowNoChanges: parsePackBoolean(manifest, "allowNoChanges", id, issues),
    ...(usefulWhen ? { usefulWhen } : {}),
    ...parsePackPrompt(packDir, manifest, id, issues),
    dir: packDir,
  };

  if (issues.some((issue) => issue.level === "error")) {
    return { issues };
  }
  return { pack, issues };
}

/**
 * Load and validate every pack in the catalog.
 *
 * Returns the valid packs plus every problem found. `error` issues are broken
 * entries (unusable); `warn` issues are orphaned directories (reported but
 * non-fatal).
 */
export function validateCatalog(dir: string = defaultCatalogDir()): CatalogValidation {
  const issues: CatalogIssue[] = [];
  const packs: CatalogPack[] = [];

  const indexPath = join(dir, CATALOG_INDEX_FILE);
  if (!existsSync(indexPath)) {
    issues.push({
      level: "error",
      packId: "",
      message: `Catalog index ${indexPath} is missing.`,
    });
    return { packs, issues };
  }

  let declaredIds: string[];
  try {
    declaredIds = parseCatalogIndex(readJsonFile(indexPath), indexPath);
  } catch (error) {
    issues.push({ level: "error", packId: "", message: (error as Error).message });
    return { packs, issues };
  }

  const declared = new Set<string>();
  for (const id of declaredIds) {
    if (declared.has(id)) {
      issues.push({
        level: "error",
        packId: id,
        message: `Duplicate pack id "${id}" in ${CATALOG_INDEX_FILE}.`,
      });
      continue;
    }
    declared.add(id);
  }

  for (const id of declared) {
    const packDir = join(dir, CATALOG_PACKS_DIR, id);
    const manifestPath = join(packDir, PACK_MANIFEST_FILE);
    if (!existsSync(packDir)) {
      issues.push({
        level: "error",
        packId: id,
        message: `Pack "${id}" is listed in ${CATALOG_INDEX_FILE} but its directory is missing.`,
      });
      continue;
    }
    if (!existsSync(manifestPath)) {
      issues.push({
        level: "error",
        packId: id,
        message: `Pack "${id}" is missing ${PACK_MANIFEST_FILE}.`,
      });
      continue;
    }
    const parsed = parsePackManifest(packDir, id);
    issues.push(...parsed.issues);
    if (parsed.pack) packs.push(parsed.pack);
  }

  const packsRoot = join(dir, CATALOG_PACKS_DIR);
  if (existsSync(packsRoot)) {
    for (const entry of readdirSync(packsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || declared.has(entry.name)) continue;
      issues.push({
        level: "warn",
        packId: entry.name,
        message: `Pack directory "${entry.name}" exists but is not listed in ${CATALOG_INDEX_FILE} (orphaned).`,
      });
    }
  }

  return { packs, issues };
}

/** Summaries of every valid pack in the catalog. */
export function listCatalogPacks(dir: string = defaultCatalogDir()): {
  packs: CatalogPackSummary[];
  issues: CatalogIssue[];
} {
  const { packs, issues } = validateCatalog(dir);
  return {
    packs: packs.map(({ id, name, description, schedule, openPr, allowNoChanges }) => ({
      id,
      name,
      description,
      schedule,
      openPr,
      allowNoChanges,
    })),
    issues,
  };
}

/**
 * Load one pack by id.
 *
 * @throws When the pack is missing or fails validation.
 */
export function loadCatalogPack(id: string, dir: string = defaultCatalogDir()): CatalogPack {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new Error(`Unknown automation pack "${id}". Run \`devintern automations list\`.`);
  }
  const packDir = join(dir, CATALOG_PACKS_DIR, id);
  if (!existsSync(packDir)) {
    throw new Error(`Unknown automation pack "${id}". Run \`devintern automations list\`.`);
  }
  const { pack, issues } = parsePackManifest(packDir, id);
  if (!pack) {
    const detail = issues.map((issue) => issue.message).join("; ");
    throw new Error(`Invalid automation pack "${id}": ${detail}`);
  }
  return pack;
}
