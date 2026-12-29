/** The `worker doctor` warning for a monitor token that no saved env layer has. */

import type { ErrorMonitorToken } from "../workspace/error-monitor-file";
import type { ReadinessCheck } from "./readiness";

/**
 * Warn that a monitor's token works from this shell only. It is a row of its
 * own, so the row that validated the token stays as it is.
 *
 * @param options.elsewhere - What a worker started without the variable does.
 * @param options.saveCommand - Stores the token from the environment for the monitor.
 */
export function shellOnlyTokenCheck(options: {
  row: Pick<ReadinessCheck, "id" | "label">;
  monitorId: string;
  key: ErrorMonitorToken["key"];
  elsewhere?: string;
  saveCommand: string;
}): ReadinessCheck {
  const { row, monitorId, key, saveCommand } = options;
  const elsewhere = options.elsewhere ?? "will not have it";
  return {
    ...row,
    status: "warn",
    detail:
      `monitor ${monitorId}: ${key} is set only in this shell's environment; ` +
      `a worker started elsewhere, for example as a service, ${elsewhere}`,
    hint: `To save it, run \`${saveCommand}\` in this shell, or add ${key} to the monitor's env_file`,
  };
}
