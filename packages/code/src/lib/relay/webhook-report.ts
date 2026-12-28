import type { WebhookSync } from "@devintern/task-trackers";

/**
 * Print what `worker connect` did about a tracker's webhooks.
 *
 * @param subject - What was registered (e.g. `Linear webhook`)
 * @param events - The events it delivers (e.g. `Issue events`)
 * @param removal - Where to delete a webhook, completing "Delete them …"
 */
export function reportWebhookSync(
  sync: WebhookSync,
  { subject, events, removal }: { subject: string; events: string; removal: string },
): void {
  const ids = sync.ids.join(", ");
  if (sync.status === "unchanged") {
    console.log(`✅ ${subject} already registered (${ids}); ${events} relay instantly.`);
  } else {
    const done = sync.status === "created" ? "registered" : "repaired";
    console.log(`✅ ${subject} ${done} (${ids}); ${events} now relay instantly.`);
  }
  if (sync.duplicateIds.length > 0) {
    console.log(
      `   ⚠️  Duplicates that deliver to the same URL: ${sync.duplicateIds.join(", ")}. Delete them ${removal}.`,
    );
  }
}
