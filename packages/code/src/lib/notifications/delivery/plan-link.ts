/** Reads which plan a stored plan notification is about, for delivered links. */

import type { Notification, NotificationKind } from "../types";

const PLAN_KINDS: ReadonlySet<NotificationKind> = new Set([
  "plan_question",
  "plan_blocked",
  "plan_report",
]);

/** Subjects that name the plan; a question's subject names the question instead. */
const PLAN_SUBJECT = /^(?:plan|plan-report):(.+)$/;

/** Plan id of a dashboard plan URL (`<any origin>/#/plans/<id>`). */
function planIdFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const id = new URL(url).hash.match(/^#\/plans\/(.+)$/)?.[1];
    return id ? decodeURIComponent(id) : undefined;
  } catch {
    // Not a URL, or a malformed escape in the id.
    return undefined;
  }
}

/** The plan a plan notification is about; undefined for other kinds or when it names none. */
export function notificationPlanId(
  notification: Pick<Notification, "kind" | "links" | "subject">,
): string | undefined {
  if (!PLAN_KINDS.has(notification.kind)) return undefined;
  for (const link of notification.links) {
    const id = planIdFromUrl(link.url);
    if (id) return id;
  }
  return notification.subject?.match(PLAN_SUBJECT)?.[1];
}
