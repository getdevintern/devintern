/** How an opportunity's state moves between evaluations, and which are shown. Pure. */

import { MAX_SHOWN_OPPORTUNITIES } from "./types";
import type { AdvisorOpportunity, OpportunityDraft } from "./types";

/** Whether `key` is `id` itself, or the key of a subject of the check with that id. */
export function isKeyOf(key: string, id: string): boolean {
  return key === id || key.startsWith(`${id}:`);
}

/** What an evaluation could not tell: the stored opportunities it matches keep their state. */
interface UnknownOpportunities {
  /** Full opportunity keys, from the packs and the checks. */
  keys: ReadonlySet<string>;
  /** Ids of checks that threw, matched by {@link isKeyOf}. */
  checks: ReadonlySet<string>;
}

export function matchesUnknown(key: string, { keys, checks }: UnknownOpportunities): boolean {
  return keys.has(key) || [...checks].some((id) => isKeyOf(key, id));
}

/**
 * Merge an evaluation into the stored opportunities. A dismissed one stays
 * dismissed for good, also while its evidence is gone; any other that is no
 * longer reported is resolved, and opens again when it returns.
 *
 * @param isUnknown - Whether it could not be told for a key: that one keeps its state
 */
export function mergeOpportunities(
  drafts: readonly OpportunityDraft[],
  stored: readonly AdvisorOpportunity[],
  now: number,
  isUnknown: (key: string) => boolean = () => false,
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
        prior.status === "dismissed" || isUnknown(prior.key)
          ? prior
          : { ...prior, status: "resolved" },
      ),
  ];
}

const isPack = ({ key }: AdvisorOpportunity) => isKeyOf(key, "pack");

/**
 * The open opportunities to show: one per repository first, then a second each,
 * and packs before the others, also ones kept because they could not be judged.
 */
export function selectShown(opportunities: readonly AdvisorOpportunity[]): {
  shown: AdvisorOpportunity[];
  more: number;
} {
  const perRepo = new Map<string, number>();
  const open = opportunities
    .filter((opportunity) => opportunity.status === "open")
    .sort((a, b) => Number(isPack(b)) - Number(isPack(a)))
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
