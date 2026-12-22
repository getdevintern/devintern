/**
 * The link between queued `webhook_events` rows and the provider delivery they
 * came from, so a redelivery or a restart does not run the same work twice. The
 * `WebhookQueue` delivery methods delegate here.
 */

import type { Database } from "bun:sqlite";

import type { WebhookDeliveryRef } from "./webhook-queue-event-reads";

/** Whether any queued row, failed ones included, still belongs to the delivery. */
export function hasDeliveryRows(db: Database, delivery: WebhookDeliveryRef): boolean {
  const row = db
    .query(`SELECT 1 FROM webhook_events WHERE delivery_source = ? AND delivery_id = ?`)
    .get(delivery.source, delivery.externalId);
  return row !== null && row !== undefined;
}

/** Remove every queued row that belongs to the delivery. */
export function deleteDeliveryRows(db: Database, delivery: WebhookDeliveryRef): void {
  db.run(`DELETE FROM webhook_events WHERE delivery_source = ? AND delivery_id = ?`, [
    delivery.source,
    delivery.externalId,
  ]);
}
