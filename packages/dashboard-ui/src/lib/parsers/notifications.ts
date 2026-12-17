/** Parsers for the notification center's read endpoints. */

import type {
  NotificationLink,
  NotificationListResponse,
  NotificationMute,
  NotificationMutesResponse,
  NotificationRecord,
  NotificationUnreadResponse,
} from "@/lib/api-notifications";
import { count, flag, list, must, num, object, or, response, str, tag, text } from "@/lib/parse";

const link = object<NotificationLink>({ label: must(str), url: str, runId: num, taskKey: str });

const notification = object<NotificationRecord>({
  id: must(num),
  kind: must(tag()),
  severity: or(tag(), () => "normal"),
  groupKey: text,
  count: or(num, () => 1),
  runId: num,
  repo: str,
  subject: str,
  title: text,
  body: str,
  links: list(link),
  createdAt: count,
  updatedAt: count,
  readAt: num,
  resolvedAt: num,
  muted: flag,
});

export const parseNotificationListResponse = response(
  object<NotificationListResponse>({
    notifications: list(notification),
    total: count,
    limit: count,
    offset: count,
  }),
);

export const parseNotificationUnreadResponse = response(
  object<NotificationUnreadResponse>({ unread: count, unreadHigh: count }),
);

export const parseNotificationMutesResponse = response(
  object<NotificationMutesResponse>({
    mutes: list(object<NotificationMute>({ groupKey: must(str), mutedAt: count })),
  }),
);
