/**
 * Relayed Sentry integration events. Envelopes name an organization, project,
 * and issue only: an `issue.*` event makes the matching error monitor poll
 * Sentry now (with local credentials), and `installation.deleted` flags the
 * stored authorization so it is not used again. Interval polling stays the
 * fallback for anything that never arrives.
 */

import { isSentryCloudUrl } from "../observability/sentry-auth";
import { markSentryInstallationRemoved } from "../observability/sentry-oauth-store";
import type { RelayEnvelope } from "./acquirer";

/** One enabled Sentry `[[error_monitors]]` entry that can be polled on demand. */
export interface SentryPollTarget {
  id: string;
  organization: string;
  project: string;
  baseUrl?: string;
  requestPoll(): void;
}

export interface SentryEventHandlerOptions {
  workspaceDir: string;
  targets: SentryPollTarget[];
  verbose?: boolean;
}

/** Build the relay handler for `source: "sentry"` envelopes. */
export function createSentryEventHandler(
  options: SentryEventHandlerOptions,
): (envelope: RelayEnvelope) => Promise<void> {
  const { workspaceDir, targets, verbose } = options;

  const pollMatching = (org: string, project: string): void => {
    // The integration only exists on sentry.io, so a self-hosted organization
    // with the same slug is a different one.
    const matches = targets.filter(
      (target) =>
        isSentryCloudUrl(target.baseUrl) &&
        target.organization.toLowerCase() === org.toLowerCase() &&
        target.project.toLowerCase() === project.toLowerCase(),
    );
    if (matches.length === 0 && verbose) {
      console.log(`   [relay] ignoring Sentry event for unwatched project ${org}/${project}`);
    }
    for (const target of matches) {
      if (verbose) {
        console.log(`   [relay] Sentry event for ${org}/${project}; polling "${target.id}"`);
      }
      target.requestPoll();
    }
  };

  return async (envelope) => {
    const { org, project, installation } = envelope.ref;
    if (envelope.eventType.startsWith("issue.")) {
      if (typeof org === "string" && typeof project === "string") pollMatching(org, project);
      return;
    }
    if (envelope.eventType !== "installation.deleted") return;
    const installationId = typeof installation === "string" ? installation : undefined;
    const orgSlug = typeof org === "string" ? org : undefined;
    if (!installationId && !orgSlug) return;
    const removed = await markSentryInstallationRemoved(workspaceDir, {
      installationId,
      orgSlug,
      removedAt: envelope.ts,
    });
    if (removed) {
      console.warn(
        `🔒 [relay] The DevIntern integration was uninstalled from Sentry organization ` +
          `"${removed.orgSlug}". Run \`devintern worker connect sentry --org ${removed.orgSlug}\` ` +
          "to install it again.",
      );
    }
  };
}
