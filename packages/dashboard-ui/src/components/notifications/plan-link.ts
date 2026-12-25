/**
 * Recognizes the plan behind a plan notification, so its links open the plan
 * in the dashboard the person is already using. The worker stores plan links
 * with its own `http://localhost:<port>` origin, which is wrong on any other
 * device; only the fragment is trusted.
 */

import type { NotificationKind, NotificationRecord } from "@/lib/api-notifications";
import { parseHash, planHash } from "@/lib/routes";
import { safeHref } from "@/views/run-detail/lineage-labels";

const PLAN_KINDS: ReadonlySet<NotificationKind> = new Set([
  "plan_question",
  "plan_blocked",
  "plan_report",
]);

/** Subjects that name the plan; a question's subject names the question instead. */
const PLAN_SUBJECT = /^(?:plan|plan-report):(.+)$/;

/** In-app hash of a plan notification's link, or null when the link is not a plan page. */
export function planLinkHash(kind: NotificationKind, url: string | undefined): string | null {
  const href = PLAN_KINDS.has(kind) ? safeHref(url) : undefined;
  if (!href) return null;
  const route = parseHash(new URL(href).hash);
  return route.view === "plan" ? planHash(route.id) : null;
}

/** In-app hash of the plan a notification is about, or null when it names none. */
export function notificationPlanHash(
  notification: Pick<NotificationRecord, "kind" | "links" | "subject">,
): string | null {
  const { kind, links, subject } = notification;
  if (!PLAN_KINDS.has(kind)) return null;
  for (const link of links) {
    const hash = planLinkHash(kind, link.url);
    if (hash) return hash;
  }
  const id = subject?.match(PLAN_SUBJECT)?.[1];
  return id ? planHash(id) : null;
}
