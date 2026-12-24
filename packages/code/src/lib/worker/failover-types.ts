import type { HarnessSandboxProbeResult, ResolvedHarnessChain } from "@devintern/agent-harness";

import type { WebhookQueue } from "../state/webhook-queue";

/** Why no harness in the chain can run ({@link WorkerFailover.exhaustionCause}). */
export type HarnessExhaustionCause = "usage_limit" | "start_failure" | "mixed";

export interface WorkerFailoverOptions {
  /** Queue used to persist windows and the active harness across restarts. */
  queue?: WebhookQueue | null;
  /**
   * Probe installability at startup (default true). Tests that do not want
   * PATH checks pass false, matching webhook-server's lazy fallback.
   */
  checkInstalled?: boolean;
  /** Override `AGENT_HARNESS` (tests). */
  raw?: string;
  /** Called when every chain entry is limited (pause new agent work). */
  onPause?: (info: {
    untilMs: number;
    harness: string;
    resetHint?: string;
    reason?: "quota";
  }) => void;
  /** Called when a window elapses and at least one harness is available. */
  onResume?: () => void;
  log?: (message: string) => void;
  /** Pre-resolved chain (tests/async startup); otherwise resolved internally. */
  chain?: ResolvedHarnessChain;
  /** Sandbox readiness probe override (tests). */
  probeSandbox?: (entry: {
    name: string;
    path: string;
  }) => HarnessSandboxProbeResult | Promise<HarnessSandboxProbeResult>;
  /** Effective sandbox name override (tests). Defaults to `AGENT_SANDBOX`. */
  sandboxName?: string;
  /** Clock for usage-limit windows (tests). */
  now?: () => number;
  /** Stop new runs within this percent of a quota limit (`0` disables). */
  quotaReservePercent?: number | (() => number);
}
