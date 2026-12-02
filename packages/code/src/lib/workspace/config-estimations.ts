// Parses `[[estimations]]` and checks each sweep's tracker supports `--estimate`.
import { supportsEstimate, trackersSupportingEstimate } from "../trackers/capabilities";
import { parseEstimationEntries } from "../automation/estimation-config";
import type { EstimationConfig } from "../automation/estimation-config";
import type { TeamConfig } from "./config-types";

/**
 * Parse `[[estimations]]` and check each sweep's tracker supports `--estimate`.
 *
 * An entry with `team` runs against that team's tracker (resolved after
 * {@link applyTeamDefaults}); an entry without one uses `[defaults].tracker`.
 */
export function parseEstimationsSection(
  document: Record<string, unknown>,
  tracker: string | undefined,
  teams: TeamConfig[],
  errors: string[],
): EstimationConfig[] {
  const estimationResult = parseEstimationEntries(document.estimations);
  errors.push(...estimationResult.errors);
  // Estimation sweeps run the one-shot `--estimate` engine, so only trackers
  // with estimate support can serve them; fail the job at startup otherwise.
  const unsupported = (estimationId: string, source: string): string =>
    `Estimation "${estimationId}" requires a tracker that supports --estimate ` +
    `(supported: ${trackersSupportingEstimate().join(", ")}); ${source} does not.`;

  const defaultsEstimations = estimationResult.estimations.filter((item) => !item.team);
  if (defaultsEstimations.length > 0 && !tracker) {
    errors.push(
      "[[estimations]] uses [defaults].tracker; configure it explicitly in a multi-team workspace " +
        "or set team on the estimation.",
    );
  } else if (tracker && !supportsEstimate(tracker)) {
    for (const estimation of defaultsEstimations) {
      errors.push(unsupported(estimation.id, `[defaults].tracker "${tracker}"`));
    }
  }

  for (const estimation of estimationResult.estimations) {
    if (!estimation.team) continue;
    const requested = estimation.team.toLowerCase();
    const team = teams.find((item) => item.name.toLowerCase() === requested);
    if (!team) {
      errors.push(
        teams.length > 0
          ? `Estimation "${estimation.id}".team "${estimation.team}" does not match any [[teams]] name.`
          : `Estimation "${estimation.id}".team "${estimation.team}" is set but no [[teams]] are configured.`,
      );
      continue;
    }
    // Canonicalize so runtime lookups (`findTeam`) and run attribution use
    // the declared spelling.
    estimation.team = team.name;
    // An empty tracker already produced a "needs a tracker" team error.
    if (team.tracker && !supportsEstimate(team.tracker)) {
      errors.push(unsupported(estimation.id, `team "${team.name}" tracker "${team.tracker}"`));
    }
  }
  return estimationResult.estimations;
}
