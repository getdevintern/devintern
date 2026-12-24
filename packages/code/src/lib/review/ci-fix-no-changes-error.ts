import { tagOutcomeClass } from "../state/run-outcome";

/**
 * The CI fix agent finished without committing or leaving any change. That is
 * the agent's outcome (classed `agent`), not a DevIntern defect, so it opts out
 * of error tracking while the run still records as failed.
 */
export class CiFixNoChangesError extends Error {
  readonly reportToErrorTracking = false;

  constructor() {
    super("CI fix agent made no changes");
    this.name = "CiFixNoChangesError";
    tagOutcomeClass(this, "agent");
  }
}
