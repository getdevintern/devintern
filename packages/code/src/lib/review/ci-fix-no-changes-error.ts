import { tagOutcomeClass } from "../state/run-outcome";

/** Outcome reason of a CI-fix run that changed nothing (the advisor counts these). */
export const CI_FIX_NO_CHANGES_REASON = "CI fix agent made no changes";

/**
 * The CI fix agent finished without committing or leaving any change. That is
 * the agent's outcome (classed `agent`), not a DevIntern defect, so it opts out
 * of error tracking while the run still records as failed.
 */
export class CiFixNoChangesError extends Error {
  readonly reportToErrorTracking = false;

  constructor() {
    super(CI_FIX_NO_CHANGES_REASON);
    this.name = "CiFixNoChangesError";
    tagOutcomeClass(this, "agent");
  }
}
