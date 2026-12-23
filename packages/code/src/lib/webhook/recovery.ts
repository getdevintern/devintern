/**
 * Startup recovery: requeue the events a previous run left pending or in flight,
 * skipping work that is already recorded as handled.
 */

import type { WebhookEvent, WebhookQueue } from "../state/webhook-queue";
import type {
  IssueCommentEvent,
  PullRequestReviewEvent,
  WebhookServerConfig,
} from "../../types/github-webhooks";

import {
  gitLabDeliverySettler,
  isGitLabTargetHandled,
  processGitLabWithPersistence,
} from "./gitlab-webhook";
import type { GitLabSettle, QueuedGitLabWebhook } from "./gitlab-webhook";
import {
  processIssueCommentWithPersistence,
  processReviewWithPersistence,
} from "./review-pipeline";
import { reviewQueue } from "./runtime";

interface RecoveredGitLabEvent {
  event: WebhookEvent;
  payload: QueuedGitLabWebhook;
}

/**
 * Requeue every recoverable event. Each event's delivery is claimed here, before
 * the server listens, so a redelivery that arrives during the recovered run is
 * answered as in progress, and success records the delivery as handled.
 *
 * @param queue - The server's webhook queue
 * @param config - Resolved server configuration
 */
export function recoverQueuedEvents(queue: WebhookQueue, config: WebhookServerConfig): void {
  const pendingEvents = queue.getPendingEvents();
  if (pendingEvents.length === 0) return;
  console.log(`\n🔄 Recovering ${pendingEvents.length} pending event(s) from previous run...`);

  // One GitLab delivery can own several rows, which settle together.
  const gitlabDeliveries = new Map<string, RecoveredGitLabEvent[]>();

  for (const event of pendingEvents) {
    const { delivery } = event;
    if (delivery && queue.hasProcessed(delivery.source, delivery.externalId)) {
      console.log(`   Removing: event ${event.id} (its delivery was already handled)`);
      queue.markCompleted(event.id);
      continue;
    }
    try {
      if (event.eventType.startsWith("gitlab:")) {
        const payload = JSON.parse(event.payload) as QueuedGitLabWebhook;
        if (!payload.target) throw new Error("no target merge request");
        if (!delivery) {
          requeueGitLab({ event, payload });
          continue;
        }
        const key = JSON.stringify([delivery.source, delivery.externalId]);
        const group = gitlabDeliveries.get(key) ?? [];
        group.push({ event, payload });
        gitlabDeliveries.set(key, group);
        continue;
      }
      requeueGitHub(queue, config, event);
    } catch (error) {
      console.error(`   ⚠️  Failed to parse event ${event.id}: ${(error as Error).message}`);
      queue.markFailed(event.id, `Failed to parse: ${(error as Error).message}`);
    }
  }

  for (const group of gitlabDeliveries.values()) {
    requeueGitLabDelivery(queue, group);
  }
}

function requeueGitHub(
  queue: WebhookQueue,
  config: WebhookServerConfig,
  event: WebhookEvent,
): void {
  const { delivery } = event;
  let run: () => Promise<void>;
  if (event.eventType === "issue_comment") {
    const payload = JSON.parse(event.payload) as IssueCommentEvent;
    console.log(
      `   Requeueing: PR comment #${payload.issue.number} (${payload.repository.full_name})`,
    );
    run = () => processIssueCommentWithPersistence(event.id, payload, config, delivery);
  } else {
    const payload = JSON.parse(event.payload) as PullRequestReviewEvent;
    console.log(
      `   Requeueing: PR #${payload.pull_request.number} (${payload.repository.full_name})`,
    );
    run = () => processReviewWithPersistence(event.id, payload, config, delivery);
  }
  if (delivery) queue.beginDelivery(delivery.source, delivery.externalId);
  addRecovered(event.id, run);
}

function requeueGitLabDelivery(queue: WebhookQueue, group: RecoveredGitLabEvent[]): void {
  const delivery = group[0]!.event.delivery!;
  const unfinished = group.filter(({ event, payload }) => {
    if (!isGitLabTargetHandled(queue, delivery, payload.target)) return true;
    queue.markCompleted(event.id);
    return false;
  });
  if (unfinished.length === 0) {
    if (!queue.hasDeliveryEvents(delivery)) {
      queue.completeDelivery(delivery.source, delivery.externalId);
    }
    return;
  }
  queue.beginDelivery(delivery.source, delivery.externalId);
  const settle = gitLabDeliverySettler(queue, delivery, unfinished.length);
  for (const recovered of unfinished) requeueGitLab(recovered, settle);
}

function requeueGitLab({ event, payload }: RecoveredGitLabEvent, settle?: GitLabSettle): void {
  console.log(
    `   Requeueing: GitLab MR !${payload.target.changeNumber} (${payload.target.projectPath})`,
  );
  addRecovered(event.id, () => processGitLabWithPersistence(event.id, payload, settle));
}

function addRecovered(eventId: string, run: () => Promise<void>): void {
  reviewQueue.add(run).catch((error) => {
    console.error(`❌ Error processing recovered event ${eventId}:`, error);
  });
}
