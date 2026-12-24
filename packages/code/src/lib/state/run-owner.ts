/** The process recorded as owning a new run, for dead-run detection. */
import { currentProcessStartedAt } from "../utils/process-liveness";
import type { RunMeta } from "./run-types";

/** Owning-process pid and start time recorded for a new run. */
export function ownerProcessColumns(meta: RunMeta): {
  ownerPid: number;
  ownerStartedAt: number | undefined;
} {
  const ownerPid = meta.ownerPid ?? process.pid;
  if (meta.ownerStartedAt !== undefined) {
    return { ownerPid, ownerStartedAt: meta.ownerStartedAt };
  }
  return {
    ownerPid,
    ownerStartedAt: ownerPid === process.pid ? currentProcessStartedAt() : undefined,
  };
}
