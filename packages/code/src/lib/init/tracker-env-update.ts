/** Saving re-entered tracker settings into an existing env file. */

import { parseEnvContent } from "@devintern/task-trackers";
import type { LogFn } from "@devintern/task-trackers";
import { upsertEnvVars } from "@devintern/utils";

import { writeSecretFile } from "../utils/secret-file";

/**
 * Write the answered and changed values to the env file, after asking when
 * they replace saved ones.
 *
 * @returns The values written, or `{}` when the replacement was declined
 */
export async function saveTrackerUpdates(
  options: {
    envPath: string;
    log: LogFn;
    confirmOverwrite?: (changedKeys: string[]) => Promise<boolean>;
  },
  originalContent: string,
  values: Record<string, string>,
  merged: Record<string, string>,
): Promise<Record<string, string>> {
  const { envPath, log } = options;
  const existing = parseEnvContent(originalContent);
  const updates = Object.fromEntries(
    Object.entries(merged).filter(([key, value]) => key in values || existing[key] !== value),
  );
  const replaced = Object.keys(updates).filter(
    (key) => existing[key] !== undefined && existing[key] !== updates[key],
  );
  if (
    replaced.length > 0 &&
    options.confirmOverwrite &&
    !(await options.confirmOverwrite(replaced))
  ) {
    log(`   Left ${envPath} unchanged.`);
    return {};
  }

  writeSecretFile(envPath, upsertEnvVars(originalContent, updates));
  log(`\n✅ Updated ${envPath}`);
  return updates;
}
