/**
 * Automatic defect report settings in `workspace.toml`.
 *
 * Sending reports is the operator's consent, made once per workspace, so it
 * lives next to the other workspace policies rather than in `.env`:
 *
 * ```toml
 * [reporting]
 * auto_report = true
 * contact_email = "ops@example.com"
 * ```
 *
 * The file is read on every failed run, so an edit applies to the next
 * failure without a worker restart.
 */

import { existsSync, readFileSync } from "fs";

import { isValidContactEmail } from "../report/submission";
import { asTable, readOptionalBoolean } from "./config-readers";
import { resolveWorkspaceDir, workspaceConfigPath } from "./paths";
import { parseToml } from "./toml";

/** Parsed `[reporting]` table. */
export interface ReportingSettings {
  /** Analyse failed task runs and report confirmed DevIntern defects. */
  autoReport: boolean;
  /** Contact address for reports sent while not signed in. */
  contactEmail?: string;
}

const REPORTING_KEYS = new Set(["auto_report", "contact_email"]);

/**
 * Parse the `[reporting]` table of a `workspace.toml` document.
 *
 * @param value - The raw `reporting` value from the parsed TOML document
 * @param errors - Collects every validation problem
 * @returns Settings; reports are off when the table is absent
 */
export function parseReportingSettings(value: unknown, errors: string[]): ReportingSettings {
  const table = asTable(value, "[reporting]", errors);
  for (const key of Object.keys(table)) {
    if (!REPORTING_KEYS.has(key)) {
      errors.push(
        `[reporting].${key} is not supported; known keys: ${[...REPORTING_KEYS].join(", ")}.`,
      );
    }
  }
  const autoReport = readOptionalBoolean(table, "auto_report", "[reporting]", errors) ?? false;
  const rawEmail = table.contact_email;
  if (rawEmail === undefined || rawEmail === null) return { autoReport };
  if (typeof rawEmail !== "string" || !isValidContactEmail(rawEmail)) {
    errors.push("[reporting].contact_email must be an email address.");
    return { autoReport };
  }
  return { autoReport, contactEmail: rawEmail.trim() };
}

/**
 * Read `[reporting]` from the workspace's `workspace.toml`.
 *
 * Never throws: a missing or malformed file (which the worker reports on its
 * own) leaves automatic reports off.
 */
export function loadWorkspaceReportingSettings(
  workspaceDir: string = resolveWorkspaceDir(),
): ReportingSettings {
  const off: ReportingSettings = { autoReport: false };
  const configPath = workspaceConfigPath(workspaceDir);
  if (!existsSync(configPath)) return off;
  let document: Record<string, unknown>;
  try {
    document = parseToml(readFileSync(configPath, "utf8"));
  } catch {
    return off;
  }
  const errors: string[] = [];
  const settings = parseReportingSettings(document.reporting, errors);
  if (errors.length > 0) {
    console.warn(`⚠️  Ignoring [reporting] in ${configPath}:\n- ${errors.join("\n- ")}`);
    return off;
  }
  return settings;
}
