import type { IncomingMessage, ServerResponse } from "http";
import PQueue from "p-queue";
import type { ResolvedHarness, UsageLimitError } from "@devintern/agent-harness";
import { ensureWorkerFailover } from "../worker/failover";
import type { WorkerFailover } from "../worker/failover";
import { DEFAULT_AUTO_REVIEW_ITERATIONS } from "../review/auto-review-config";
import { RateLimiter } from "../code-host/github/webhook";
import type { WebhookServerConfig } from "../../types/github-webhooks";
import type { WebhookQueue } from "../state/webhook-queue";

export type { WebhookDeliveryRef } from "../state/webhook-queue";

export const DEFAULT_CONFIG: WebhookServerConfig = {
  port: parseInt(process.env.WEBHOOK_PORT || "3000", 10),
  host: process.env.WEBHOOK_HOST || "0.0.0.0",
  webhookSecret: process.env.WEBHOOK_SECRET || "",
  gitlabWebhookSecret: process.env.GITLAB_WEBHOOK_SECRET || "",
  gitlabWebhookSigningToken: process.env.GITLAB_WEBHOOK_SIGNING_TOKEN || "",
  autoReview: process.env.WEBHOOK_AUTO_REVIEW === "true",
  // Placeholder replaced in startWebhookServer with the unified cap resolved
  // from AUTO_REVIEW_ITERATIONS (or the deprecated webhook-only alias) when
  // auto-review is enabled or an explicit override was provided.
  autoReviewMaxIterations: DEFAULT_AUTO_REVIEW_ITERATIONS,
  validateIp: process.env.WEBHOOK_VALIDATE_IP === "true",
  debug: process.env.WEBHOOK_DEBUG === "true",
};

// Rate limiter instance
export const rateLimiter = new RateLimiter(60000, 30); // 30 requests per minute

// Review processing queue - ensures sequential processing to avoid race conditions
export const reviewQueue = new PQueue({ concurrency: 1 });

// Mutable singleton state shared across webhook modules. One object (rather
// than mutable exports) lets reads and writes cross module boundaries.
export const runtime = {
  queue: null as WebhookQueue | null,
  failover: null as WorkerFailover | null,
};

setInterval(() => rateLimiter.cleanup(), 60000);
// Note: We use a single reusable worktree, so no periodic cleanup needed

/**
 * Lazily build the failover state from the `AGENT_HARNESS` chain.
 *
 * Startup always initializes with installability checks; this fallback covers
 * direct module use before `startWebhookServer` runs (e.g. in tests).
 */
function ensureFailover(): WorkerFailover {
  if (runtime.failover) {
    return runtime.failover;
  }
  runtime.failover = ensureWorkerFailover();
  return runtime.failover;
}

/** Name of the agent harness currently driving this server (e.g. `claude-code`). */
export function currentHarnessName(): string {
  return ensureFailover().activeName;
}

/**
 * Resolve the active harness and its executable path for an agent spawn.
 *
 * Per-harness env overrides (`<HARNESS>_CLI_PATH`) were already applied when
 * the chain was resolved, so every spawn uses the right CLI for whichever
 * harness failover selected. `AGENT_MODEL` is read at spawn time and applies
 * to the active harness (the string is harness-specific by nature).
 *
 * @returns The resolved harness and executable path to spawn.
 */
export function resolveActiveHarness(): ResolvedHarness {
  return ensureFailover().resolvedHarness();
}

/**
 * Handle a usage-limit report from an in-process agent run.
 *
 * With a multi-harness `AGENT_HARNESS` chain, fail over to the highest-priority
 * harness whose limit window has elapsed and keep processing — the queue only
 * pauses when every harness in the chain is limited (which is also the exact
 * behavior of a single-harness configuration). The window is persisted per
 * harness and the failback timer armed, so the worker returns to the primary
 * harness as soon as its window ends.
 *
 * @param error - The limit, with how it was detected: a structured (`event`)
 *   one is trusted until its stated reset, a text one is first rechecked. It is
 *   charged to `error.harness`: a window can end during the run, so the harness
 *   active now may not be the limited one. Without it, the active one is charged
 */
export function handleUsageLimit(error: UsageLimitError): void {
  const { resetHint, period, source, harness } = error;
  ensureFailover().reportFromHint(
    {
      ...(resetHint ? { resetsAt: resetHint } : {}),
      ...(period ? { period } : {}),
      source,
    },
    harness,
  );
}

/**
 * Log a debug message when debug mode is enabled.
 *
 * @param config - Server configuration
 * @param message - Message to print
 */
export function debugLog(config: WebhookServerConfig, message: string): void {
  if (config.debug) {
    console.log(`[DEBUG] ${message}`);
  }
}

/**
 * Build a JSON HTTP response.
 *
 * @param data - Response body object
 * @param status - HTTP status code
 */
export function jsonResponse(data: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Build a 200 response for an event that was delivered but needs no work. */
export function skipResponse(message: string, reason: string): Response {
  return jsonResponse({ success: true, message, reason });
}

/** Return JSON health payload including webhook queue stats and failover state. */
export function handleHealthCheck(): Response {
  const queueStats = runtime.queue?.getStats() || {
    pending: 0,
    processing: 0,
    failed: 0,
  };
  const manager = runtime.failover;
  return jsonResponse({
    status: "ok",
    timestamp: new Date().toISOString(),
    version: "1.0.0",
    queue: queueStats,
    harness: {
      active: manager?.activeName ?? currentHarnessName(),
      chain: manager?.describeChain() ?? currentHarnessName(),
      rateLimitedUntil: manager?.windows() ?? {},
    },
  });
}

/**
 * Largest webhook request body accepted. GitHub caps webhook payloads at 25 MB
 * and GitLab payloads are smaller, so 25 MiB admits every legitimate delivery.
 */
export const MAX_WEBHOOK_BODY_BYTES = 25 * 1024 * 1024;

/** A request body declared or grew larger than the reader's limit. */
export class PayloadTooLargeError extends Error {
  constructor(
    readonly limitBytes: number,
    /** Bytes that had been buffered when the body was rejected (never above the limit). */
    readonly bufferedBytes: number,
  ) {
    super(`Request body exceeds ${limitBytes} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

/**
 * Read the request body from a Node.js `IncomingMessage`, up to `maxBytes`.
 *
 * On overflow the stream is paused and left open so the caller can still
 * answer on its socket; the caller must destroy it after responding.
 *
 * @param req - HTTP incoming message
 * @param maxBytes - Largest body to accept, in bytes
 * @throws {PayloadTooLargeError} When the declared or streamed size exceeds `maxBytes`
 */
export function readBody(
  req: IncomingMessage,
  maxBytes: number = MAX_WEBHOOK_BODY_BYTES,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"]) > maxBytes) {
      reject(new PayloadTooLargeError(maxBytes, 0));
      return;
    }
    const chunks: Buffer[] = [];
    let bufferedBytes = 0;
    const onData = (chunk: Buffer): void => {
      if (bufferedBytes + chunk.length > maxBytes) {
        req.off("data", onData);
        req.pause();
        chunks.length = 0;
        reject(new PayloadTooLargeError(maxBytes, bufferedBytes));
        return;
      }
      bufferedBytes += chunk.length;
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Write a Web `Response` to a Node.js `ServerResponse`.
 *
 * @param res - Node HTTP server response
 * @param response - Web API response to send
 */
export async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  const body = await response.text();
  res.writeHead(response.status, {
    "Content-Type": response.headers.get("Content-Type") || "application/json",
  });
  res.end(body);
}
