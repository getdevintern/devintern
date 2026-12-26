/** Analytics of the automation suggestions that close `devintern worker init`. */

import { CLI_VERSION, track } from "./analytics";
import type { AnalyticsEvent, AnalyticsPropValue } from "./analytics";
import { funnelProps } from "./setup-funnel";

/**
 * Emit once when setup suggests automations. Not a funnel step: setup has
 * completed by then, so these carry the `setup_id` without a `funnel_step`.
 *
 * @param packIds - Ids of bundled packs
 */
export function trackSetupSuggestionsShown(packIds: readonly string[]): Promise<void> {
  return trackAfterSetup("setup_suggestions_shown", {
    pack_ids: [...packIds].sort().join(","),
    pack_count: packIds.length,
  });
}

/** Emit for each suggested automation the person added during setup. */
export function trackSetupPackAdded(packId: string): Promise<void> {
  return trackAfterSetup("setup_pack_added", { pack_id: packId });
}

function trackAfterSetup(
  event: AnalyticsEvent,
  props: Record<string, AnalyticsPropValue>,
): Promise<void> {
  const { setup_id } = funnelProps("completed");
  if (!setup_id) return Promise.resolve();
  return track(event, { cli_version: CLI_VERSION, os: process.platform, setup_id, ...props });
}
