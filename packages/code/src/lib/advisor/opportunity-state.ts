/** How an opportunity's state moves between evaluations, and which are shown. Pure. */

import { MAX_SHOWN_OPPORTUNITIES } from "./types";
import type { AdvisorOpportunity, OpportunityDraft } from "./types";

/** The check part of an opportunity's key; `pack` for a pack. */
export function opportunityCheckId(key: string): string {
  return key.slice(0, Math.max(0, key.indexOf(":")));
}

/**
 * Merge an evaluation into the stored opportunities. A dismissed one stays
 * dismissed for good, also while its evidence is gone; any other that is no
 * longer reported is resolved, and opens again when it returns.
 *
 * @param unknownChecks - Checks that could not tell: theirs keep their state
 */
export function mergeOpportunities(
  drafts: readonly OpportunityDraft[],
  stored: readonly AdvisorOpportunity[],
  now: number,
  unknownChecks: ReadonlySet<string> = new Set(),
): AdvisorOpportunity[] {
  const priorByKey = new Map(stored.map((opportunity) => [opportunity.key, opportunity]));
  const reported = new Set(drafts.map((draft) => draft.key));
  return [
    ...drafts.map((draft): AdvisorOpportunity => {
      const prior = priorByKey.get(draft.key);
      return {
        ...draft,
        status: prior?.status === "dismissed" ? "dismissed" : "open",
        firstSeenAt: prior?.firstSeenAt ?? now,
        lastSeenAt: now,
        ...(prior?.dismissedReason ? { dismissedReason: prior.dismissedReason } : {}),
      };
    }),
    ...stored
      .filter(({ key }) => !reported.has(key))
      .map((prior): AdvisorOpportunity =>
        prior.status === "dismissed" || unknownChecks.has(opportunityCheckId(prior.key))
          ? prior
          : { ...prior, status: "resolved" },
      ),
  ];
}

/** The open opportunities to show: one per repository first, then a second each. */
export function selectShown(opportunities: readonly AdvisorOpportunity[]): {
  shown: AdvisorOpportunity[];
  more: number;
} {
  const perRepo = new Map<string, number>();
  const open = opportunities
    .filter((opportunity) => opportunity.status === "open")
    .map((opportunity) => {
      const round = perRepo.get(opportunity.repo) ?? 0;
      perRepo.set(opportunity.repo, round + 1);
      return { opportunity, round };
    })
    .sort((a, b) => a.round - b.round);
  return {
    shown: open.slice(0, MAX_SHOWN_OPPORTUNITIES).map(({ opportunity }) => opportunity),
    more: Math.max(0, open.length - MAX_SHOWN_OPPORTUNITIES),
  };
}
