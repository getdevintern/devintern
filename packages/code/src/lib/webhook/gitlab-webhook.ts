import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { WorkerState } from "../state/worker-state";
import type { AgentPr, AgentPrMergeDetails } from "../state/worker-state";
import type { WebhookQueue } from "../state/webhook-queue";
import {
  gitLabWebhookDeliveryId,
  matchesRegisteredGitLabChange,
  normalizeGitLabWebhook,
  verifyGitLabWebhookSignature,
  verifyGitLabWebhookToken,
} from "../code-host/gitlab/webhook";
import type { GitLabWebhookEvent } from "../code-host/gitlab/webhook";
import { normalizeCodeHostUrl, resolveGitLabCodeHostConfig } from "../code-host";
import { GitLabReviewsClient } from "../code-host/gitlab/reviews";
import type { GitLabCiFailure, GitLabCiSnapshot } from "../code-host/gitlab/reviews";
import { runCiFixViaCli } from "../acquirers/ci-failure-watcher";
import {
  runAddressReviewUrlViaCli,
  runResolveConflictsUrlViaCli,
} from "../acquirers/review-polling";
import { isWorkerComment } from "../review/mention-trigger";
import type { WebhookServerConfig } from "../../types/github-webhooks";

import { jsonResponse, rateLimiter, reviewQueue, runtime } from "./runtime";
import type { WebhookDeliveryRef } from "./runtime";
import { deferIfProviderBlocked, throwIfChainNetworkBlocked } from "./provider-block-defer";
import { classifyWebhookError } from "./webhook-errors";
import { listenerMayAct } from "./public-access";

/** Delay before retrying a deferred event while a harness is still usable. */
const DEFERRED_RETRY_MS = 60_000;

/**
 * The CLI child could not run now: every harness is limited, or another job
 * holds the MR's worktree. `runWithFailover` already recorded any usage limit
 * on the harness that hit it, so this must not be reported as another one. A
 * network block is a `ProviderBlockedError` instead.
 */
class ChildRunDeferredError extends Error {
  constructor() {
    super("GitLab run deferred");
    this.name = "ChildRunDeferredError";
  }
}

export interface QueuedGitLabWebhook {
  event: GitLabWebhookEvent;
  target: AgentPr;
}

/** Called once per target when its attempt ends, after its row is updated. */
export type GitLabSettle = (outcome: "handled" | "transient") => void;

/** Dedupe ledger source for the finished targets of a GitLab delivery. */
const TARGET_SOURCE = "gitlab:webhook-target";

function targetKey(delivery: WebhookDeliveryRef, target: AgentPr): string {
  return `${delivery.externalId}#${target.instanceUrl}:${target.projectPath}!${target.changeNumber}`;
}

/** Whether an earlier attempt at this delivery already finished the target. */
export function isGitLabTargetHandled(
  queue: WebhookQueue,
  delivery: WebhookDeliveryRef,
  target: AgentPr,
): boolean {
  return queue.hasProcessed(TARGET_SOURCE, targetKey(delivery, target));
}

/**
 * One delivery can fan out to several target rows. Settle its claim once
 * `outstanding` targets have finished: handled when none of its rows remain,
 * otherwise (a transient failure) left abandoned so a redelivery can retry what
 * is left.
 */
export function gitLabDeliverySettler(
  queue: WebhookQueue,
  delivery: WebhookDeliveryRef,
  outstanding: number,
): GitLabSettle {
  let remaining = outstanding;
  return () => {
    remaining -= 1;
    if (remaining > 0) return;
    if (queue.hasDeliveryEvents(delivery)) {
      queue.abandonDelivery(delivery.source, delivery.externalId);
    } else {
      queue.completeDelivery(delivery.source, delivery.externalId);
    }
  };
}

/** Record the row's target as finished, so a redelivery does not run it again. */
function markTargetHandled(eventId: string | undefined, target: AgentPr): void {
  const queue = runtime.queue;
  const delivery = eventId ? queue?.getEvent(eventId)?.delivery : undefined;
  if (delivery) queue?.markProcessed(TARGET_SOURCE, targetKey(delivery, target));
}

/** Authenticate, scope, deduplicate, and durably enqueue one GitLab delivery. */
export async function handleGitLabWebhook(
  request: Request,
  config: WebhookServerConfig,
): Promise<Response> {
  const clientIp =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown";
  if (!rateLimiter.isAllowed(clientIp)) {
    return jsonResponse({ error: "Rate limit exceeded" }, 429);
  }
  if (!config.gitlabWebhookSecret && !config.gitlabWebhookSigningToken) {
    return jsonResponse({ error: "GitLab webhooks are not configured" }, 503);
  }
  if (!runtime.queue) {
    return jsonResponse({ error: "Webhook queue is not available" }, 503);
  }
  const queue = runtime.queue;

  let payload: Record<string, unknown>;
  const rawBody = await request.text();
  const signature = request.headers.get("webhook-signature");
  const authenticated = signature
    ? verifyGitLabWebhookSignature(
        signature,
        request.headers.get("webhook-id"),
        request.headers.get("webhook-timestamp"),
        rawBody,
        config.gitlabWebhookSigningToken ?? "",
      )
    : verifyGitLabWebhookToken(
        request.headers.get("x-gitlab-token"),
        config.gitlabWebhookSecret ?? "",
      );
  if (!authenticated) {
    return jsonResponse({ error: "Invalid GitLab webhook signature" }, 401);
  }
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }
  const event = normalizeGitLabWebhook(request.headers.get("x-gitlab-event"), payload);
  if (!event) return jsonResponse({ error: "Unsupported GitLab event type" }, 400);

  const deliveryId = gitLabWebhookDeliveryId(request.headers, rawBody, event.eventName);
  const delivery = { source: "gitlab:webhook", externalId: deliveryId };
  const claim = queue.beginDelivery(delivery.source, delivery.externalId);
  if (claim === "handled") {
    return jsonResponse({ success: true, message: "Duplicate delivery", deliveryId });
  }
  if (claim === "inFlight") {
    // Do not acknowledge a redelivery as done while the original is running.
    return jsonResponse(
      { success: false, message: "Delivery already in progress", deliveryId },
      409,
    );
  }

  if (event.kind === "ignored") {
    queue.completeDelivery(delivery.source, delivery.externalId);
    return jsonResponse({ success: true, message: "GitLab event does not require processing" });
  }

  const configuredInstanceUrl = normalizeCodeHostUrl(
    process.env.GITLAB_CODE_HOST_URL || "https://gitlab.com",
  );
  const resolved = resolveGitLabCodeHostConfig(configuredInstanceUrl);
  if (!resolved.ok) {
    // Missing credentials are transient: release the claim so a redelivery can
    // process the event once configuration is fixed.
    queue.abandonDelivery(delivery.source, delivery.externalId);
    return jsonResponse({ error: resolved.message }, 503);
  }
  const instanceUrl = normalizeCodeHostUrl(resolved.instanceUrl);
  const state = new WorkerState();
  let targets: AgentPr[];
  try {
    targets = state
      .listOpenAgentChangeRequests()
      .filter((change) => matchesRegisteredGitLabChange(event, change, instanceUrl));
  } catch (error) {
    queue.abandonDelivery(delivery.source, delivery.externalId);
    throw error;
  } finally {
    state.close();
  }
  if (targets.length === 0) {
    queue.completeDelivery(delivery.source, delivery.externalId);
    return jsonResponse({ success: true, message: "No registered GitLab MR matched" });
  }

  const unfinished = targets.filter((target) => !isGitLabTargetHandled(queue, delivery, target));
  if (unfinished.length === 0) {
    queue.completeDelivery(delivery.source, delivery.externalId);
    return jsonResponse({ success: true, message: "Duplicate delivery", deliveryId });
  }

  const queued = unfinished.map((target): QueuedGitLabWebhook => ({ event, target }));
  const eventIds = queue.enqueueDelivery(
    delivery,
    queued.map((payload) => ({ eventType: `gitlab:${event.kind}`, payload })),
  );
  const settle = gitLabDeliverySettler(queue, delivery, queued.length);
  queued.forEach((payload, index) => {
    reviewQueue
      .add(() => processGitLabWithPersistence(eventIds[index], payload, settle))
      .catch((error) => {
        console.error("❌ Error processing GitLab webhook:", error);
      });
  });
  return jsonResponse({
    success: true,
    message: "GitLab event processing started",
    eventIds,
    matchedMergeRequests: targets.length,
  });
}

export async function processGitLabWithPersistence(
  eventId: string | undefined,
  queued: QueuedGitLabWebhook,
  settle?: GitLabSettle,
): Promise<void> {
  if (eventId && runtime.queue) runtime.queue.markProcessing(eventId);
  try {
    // A held event is acknowledged like a handled one, without any work.
    const { provider, projectPath, instanceUrl } = queued.target;
    if (await listenerMayAct({ provider, projectPath, instanceUrl })) {
      await processGitLabEvent(queued);
    }
    markTargetHandled(eventId, queued.target);
    if (eventId && runtime.queue) runtime.queue.markCompleted(eventId);
    settle?.("handled");
  } catch (error) {
    const rerun = () => processGitLabWithPersistence(eventId, queued, settle);
    if (deferIfProviderBlocked(error, eventId, rerun)) return;
    if (error instanceof ChildRunDeferredError) {
      if (eventId && runtime.queue) runtime.queue.requeuePending(eventId);
      const retry = (): void => {
        reviewQueue.add(rerun).catch((cause) => {
          console.error("❌ Error reprocessing deferred GitLab webhook:", cause);
        });
      };
      // An exhausted chain pauses the queue, which then holds the retry until a
      // harness is back. Otherwise (busy worktree) wait instead of spinning.
      runtime.failover?.refreshQuotas();
      if (reviewQueue.isPaused) retry();
      else setTimeout(retry, DEFERRED_RETRY_MS);
      return;
    }
    const permanent = classifyWebhookError(error) === "permanent";
    if (permanent) markTargetHandled(eventId, queued.target);
    if (eventId && runtime.queue) {
      if (permanent) {
        runtime.queue.markCompleted(eventId);
      } else {
        runtime.queue.markFailed(eventId, (error as Error).message);
      }
    }
    settle?.(permanent ? "handled" : "transient");
    throw error;
  }
}

/**
 * Merge facts from a merge-request hook payload: the target branch, and the
 * merge time when the payload carries one. Missing fields stay `undefined`.
 */
function lifecycleMergeDetails(payload: Record<string, unknown>): AgentPrMergeDetails {
  const attributes = payload.object_attributes;
  if (typeof attributes !== "object" || attributes === null) return {};
  const { target_branch: targetBranch, merged_at: mergedAtRaw } = attributes as Record<
    string,
    unknown
  >;
  const mergedAt = typeof mergedAtRaw === "string" ? Date.parse(mergedAtRaw) : Number.NaN;
  return {
    mergedAt: Number.isFinite(mergedAt) ? mergedAt : undefined,
    mergedInto: typeof targetBranch === "string" && targetBranch !== "" ? targetBranch : undefined,
  };
}

/**
 * Gate a note delivery: only a Developer-or-higher member may start a run. An
 * outsider is logged and ignored, with no comment or reaction. A failed lookup
 * throws (fail closed): the delivery stays retryable and is evaluated again.
 */
export async function noteAuthorMayTrigger(
  payload: Record<string, unknown>,
  target: AgentPr,
): Promise<boolean> {
  const user = (payload.user ?? {}) as { id?: unknown; username?: unknown };
  const label = `${target.projectPath}!${target.changeNumber}`;
  const username = typeof user.username === "string" ? user.username : "unknown";
  const { note } = (payload.object_attributes ?? {}) as { note?: unknown };
  if (typeof note === "string" && isWorkerComment(note)) {
    console.log(`⏭️  Ignoring note on ${label}: written by the worker itself`);
    return false;
  }
  if (typeof user.id !== "number") {
    console.log(`⛔ Ignoring note on ${label}: the payload names no author`);
    return false;
  }
  const resolved = resolveGitLabCodeHostConfig(target.instanceUrl);
  if (!resolved.ok) throw new Error(resolved.message);
  const client = new GitLabReviewsClient(resolved.token, resolved.instanceUrl, {
    caFile: resolved.caFile,
    proxy: resolved.proxy,
  });
  let level: number | null;
  try {
    level = await client.getMemberAccessLevelOrThrow(
      target.projectId ?? target.projectPath,
      user.id,
    );
  } catch (error) {
    console.warn(
      `⚠️  Could not verify access for @${username} on ${label}: ${(error as Error).message}; ` +
        "not starting a run (will be evaluated again on redelivery)",
    );
    throw error;
  }
  if (level === null || level < 30) {
    console.log(`⛔ Ignoring note on ${label} by @${username}: not a Developer-or-higher member`);
    return false;
  }
  return true;
}

/** A failed conflict run fails the event; one the network blocked is held. */
function throwIfResolveUnfinished(result: { outcome: string; message: string }): void {
  if (result.outcome === "deferred") throwIfChainNetworkBlocked();
  if (result.outcome === "failed") throw new Error(result.message);
}

/**
 * A deferred CLI child is a network block (already recorded; hold the event)
 * or else a {@link ChildRunDeferredError}.
 */
function throwDeferredRun(): never {
  throwIfChainNetworkBlocked();
  throw new ChildRunDeferredError();
}

async function processGitLabEvent({ event, target }: QueuedGitLabWebhook): Promise<void> {
  const serializationKey = `${target.instanceUrl}:${target.projectPath}!${target.changeNumber}`;
  if (event.kind === "lifecycle") {
    const state = new WorkerState();
    try {
      state.markAgentChangeRequestClosed(
        {
          provider: target.provider,
          instanceUrl: target.instanceUrl,
          projectId: target.projectId,
          projectPath: target.projectPath,
          number: target.changeNumber,
          webUrl: target.webUrl,
        },
        event.state === "closed" ? "closed" : "merged",
        event.state === "closed" ? undefined : lifecycleMergeDetails(event.payload),
      );
    } finally {
      state.close();
    }
    return;
  }

  if (event.kind === "feedback") {
    if (!(await noteAuthorMayTrigger(event.payload, target))) return;
    const result = await runAddressReviewUrlViaCli(target.webUrl, serializationKey, {
      cwd: process.cwd(),
      env: process.env,
    });
    if (result === "deferred") throwDeferredRun();
    if (!result) throw new Error("GitLab feedback run failed");
    return;
  }

  const resolved = resolveGitLabCodeHostConfig(target.instanceUrl);
  if (!resolved.ok) throw new Error(resolved.message);
  const client = new GitLabReviewsClient(resolved.token, resolved.instanceUrl, {
    caFile: resolved.caFile,
    proxy: resolved.proxy,
  });
  const current = await client.getChangeRequest(target.projectPath, target.changeNumber);
  if (current.state !== "opened") return;
  if (event.headSha && event.headSha !== current.head.sha) return;

  if (event.kind === "sync") {
    const result = await runResolveConflictsUrlViaCli(target.webUrl, serializationKey, {
      cwd: process.cwd(),
      env: process.env,
      expectedHeadSha: current.head.sha,
      expectedBaseSha: current.base.sha || undefined,
    });
    throwIfResolveUnfinished(result);
    return;
  }

  if (event.kind === "ci") {
    const snapshot = await client.getCiSnapshot(target.projectPath, current.head.sha);
    if (snapshot.state !== "failure" || snapshot.failures.length === 0) return;
    // Several deliveries can report the same failures: a branch pipeline and
    // an MR pipeline for one push, or a Job Hook followed by its Pipeline
    // Hook. The repair reads the whole snapshot for the head SHA, so run it
    // once per (MR, head SHA, set of failed job names). Names, not job ids:
    // the two pipelines run separate jobs with the same names, and the
    // snapshot is taken at processing time, so it can already include the
    // other pipeline's copy of a failure. Only a newly failing job name at
    // the same SHA runs again, or a retried job that failed again (see
    // {@link hasRetriedFailure}). Skipping while CI is still pending is not
    // an option: only failed deliveries become `ci` events, so the last one
    // may arrive while another pipeline is running and none would follow it.
    const ledger = runtime.queue;
    const baseKey = ciRepairKey(serializationKey, current.head.sha, snapshot.failures);
    let repairKey = baseKey;
    if (ledger?.hasProcessed(CI_REPAIR_SOURCE, baseKey)) {
      if (!hasRetriedFailure(ledger, baseKey, snapshot.failures)) return;
      repairKey = `${baseKey}#retry:${JSON.stringify(failedJobIds(snapshot.failures))}`;
    }
    if (ledger) {
      const claim = ledger.beginDelivery(CI_REPAIR_SOURCE, repairKey);
      if (claim === "handled") return;
      // Defensive guard only: `reviewQueue` runs one job at a time, so an
      // earlier repair has already completed or released this claim before
      // the next delivery is processed. If concurrency is ever raised, this
      // keeps two repairs for one key from running at once. Throwing does not
      // retry the delivery in this process: GitLab already got its 200, and
      // the event row only goes back to pending for the next startup
      // recovery. If the in-flight repair then fails, a later delivery or a
      // restart has to start the retry.
      if (claim === "inFlight") throw new Error("GitLab CI repair already in progress");
    }
    let outcome: GitLabCiRepairOutcome | undefined;
    try {
      outcome = await runGitLabCiRepair(client, target, serializationKey, current.head, snapshot);
    } finally {
      // A failed or deferred repair stays retryable by a later delivery. A
      // superseded one is settled for this head SHA (the key names it, and
      // the head has moved), but no repair ran, so its failed jobs are not
      // recorded as covered.
      if (ledger && outcome === "repaired") {
        for (const jobId of failedJobIds(snapshot.failures)) {
          ledger.markProcessed(CI_REPAIR_SOURCE, ciRepairJobKey(baseKey, jobId));
        }
        ledger.completeDelivery(CI_REPAIR_SOURCE, repairKey);
      } else if (ledger && outcome === "superseded") {
        ledger.completeDelivery(CI_REPAIR_SOURCE, repairKey);
      } else if (ledger) ledger.abandonDelivery(CI_REPAIR_SOURCE, repairKey);
    }
  }
}

/** Dedupe ledger source for webhook CI repairs, keyed by {@link ciRepairKey}. */
export const CI_REPAIR_SOURCE = "gitlab:ci-repair";

/** One CI repair per MR, head SHA, and set of distinct failed job/status names. */
export function ciRepairKey(
  serializationKey: string,
  headSha: string,
  failures: ReadonlyArray<{ name: string }>,
): string {
  const names = [...new Set(failures.map((failure) => failure.name))].sort();
  return `${serializationKey}@${headSha}:${JSON.stringify(names)}`;
}

/** Ledger key recording that a completed repair for `baseKey` covered `jobId`. */
function ciRepairJobKey(baseKey: string, jobId: number): string {
  return `${baseKey}#job:${jobId}`;
}

function failedJobIds(failures: ReadonlyArray<GitLabCiFailure>): number[] {
  return [
    ...new Set(failures.flatMap((failure) => (failure.jobId === undefined ? [] : [failure.jobId]))),
  ].sort((a, b) => a - b);
}

/**
 * Whether a job was retried and failed again since the last completed repair
 * for these failure names. The snapshot excludes retried jobs, so a retry
 * replaces the covered job id with a new one: some failing name then has no
 * job a completed repair covered. The other pipeline's copy of a failure
 * leaves the covered job in place, so it does not count. Commit statuses
 * carry no job id and never count as retried.
 */
function hasRetriedFailure(
  ledger: { hasProcessed(source: string, externalId: string): boolean },
  baseKey: string,
  failures: ReadonlyArray<GitLabCiFailure>,
): boolean {
  const jobsByName = new Map<string, number[]>();
  for (const failure of failures) {
    if (failure.jobId === undefined) continue;
    jobsByName.set(failure.name, [...(jobsByName.get(failure.name) ?? []), failure.jobId]);
  }
  return [...jobsByName.values()].some((jobIds) =>
    jobIds.every((jobId) => !ledger.hasProcessed(CI_REPAIR_SOURCE, ciRepairJobKey(baseKey, jobId))),
  );
}

/**
 * How a GitLab CI repair ended without throwing: `"repaired"` when the fix
 * run completed, `"superseded"` when it never started because the MR head
 * moved past the failing SHA.
 */
type GitLabCiRepairOutcome = "repaired" | "superseded";

async function runGitLabCiRepair(
  client: GitLabReviewsClient,
  target: AgentPr,
  serializationKey: string,
  head: { sha: string; ref: string },
  snapshot: GitLabCiSnapshot,
): Promise<GitLabCiRepairOutcome> {
  const rawLogs = await client.getJobTraces(target.projectPath, snapshot.jobIds);
  const { truncateCiLogs } = await import("../acquirers/ci-failure-watcher");
  const feedbackDir = mkdtempSync(join(tmpdir(), "devintern-gitlab-webhook-ci-"));
  const feedbackPath = join(feedbackDir, "ci-feedback.json");
  writeFileSync(
    feedbackPath,
    JSON.stringify({
      repository: target.projectPath,
      prNumber: target.changeNumber,
      branch: head.ref,
      headSha: head.sha,
      failures: snapshot.failures.map((failure) => ({
        name: failure.name,
        conclusion: failure.conclusion,
        detailsUrl: failure.detailsUrl,
      })),
      logs: truncateCiLogs(rawLogs),
    }),
  );
  try {
    const ok = await runCiFixViaCli(target.projectPath, target.changeNumber, feedbackPath, {
      cwd: process.cwd(),
      env: process.env,
      webUrl: target.webUrl,
      serializationKey,
      expectedHeadSha: head.sha,
    });
    if (ok === "deferred") throwDeferredRun();
    if (ok === "superseded") {
      console.log(
        `⏭️  GitLab CI repair for ${target.projectPath}!${target.changeNumber}: head moved; skipping the stale repair`,
      );
      return "superseded";
    }
    if (!ok) throw new Error("GitLab CI repair did not complete");
    return "repaired";
  } finally {
    rmSync(feedbackDir, { recursive: true, force: true });
  }
}
