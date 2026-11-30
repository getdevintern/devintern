/** PR-body settings shared by `[defaults]` and `[[repos]]` entries. */

import { readOptionalBoolean, readStringList } from "./config-readers";

/** `pr_labels` and `pr_attribution`, already resolved for inheritance. */
export interface PrBodySettings {
  prLabels?: string[];
  prAttribution?: boolean;
}

/**
 * Read the PR keys from one table, falling back to the inherited values.
 *
 * @param table - `[defaults]` or a `[[repos]]` entry
 * @param label - TOML path used in validation errors
 * @param inherited - Values from `[defaults]` (empty for the defaults table)
 * @param errors - Validation error sink
 */
export function readPrBodySettings(
  table: Record<string, unknown>,
  label: string,
  inherited: PrBodySettings,
  errors: string[],
): PrBodySettings {
  return {
    prLabels:
      table.pr_labels === undefined
        ? inherited.prLabels
        : readStringList(table, "pr_labels", label, errors),
    prAttribution:
      table.pr_attribution === undefined
        ? inherited.prAttribution
        : readOptionalBoolean(table, "pr_attribution", label, errors),
  };
}
