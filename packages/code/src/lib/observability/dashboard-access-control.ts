/**
 * Per-request access control for the dashboard server: resolve the caller,
 * look up its level under the live `[dashboard.access]`, and check it against
 * the route's declared level.
 */

import { AccessTokenStore } from "../state/access-tokens";
import type { AccessTokenVerification } from "../state/access-tokens";
import {
  dashboardAccessLevel,
  defaultDashboardAccessSettings,
  requiredDashboardLevel,
  requireLevel,
} from "./dashboard-access";
import type {
  DashboardAccessLevel,
  DashboardAccessSettings,
  DashboardCaller,
  DashboardPageChatLevel,
} from "./dashboard-access";
import { resolveDashboardCaller } from "./dashboard-access-identity";
import type { DashboardCallerResult, DashboardTokenVerifier } from "./dashboard-access-identity";
import type { DashboardAllowedOrigin } from "./dashboard-origins";

export type DashboardAuthorization =
  | {
      ok: true;
      caller: DashboardCaller;
      level: DashboardAccessLevel | null;
      pageChatLevel: DashboardPageChatLevel;
    }
  | {
      ok: false;
      /** `host`: an unknown Host (worth a Tailscale re-detection before refusing). */
      reason: Extract<DashboardCallerResult, { ok: false }>["reason"] | "level";
      status: number;
      body: { error: string; requiredLevel?: DashboardAccessLevel };
    };

export interface DashboardAccessControlOptions {
  /** Workspace DB holding `dashboard_access_tokens`. */
  queueDbPath: string;
  /** Live `[dashboard.access]` (re-read per request, so edits apply without a restart). */
  settings?: () => DashboardAccessSettings;
  /** Token checker override (tests). */
  verifyToken?: DashboardTokenVerifier;
}

/**
 * Verify a token against the workspace DB, recording its use. Opens the DB
 * read-only (a missing DB or table means no tokens exist) and writes only to
 * refresh `last_used_at`, at most once a minute per token.
 */
export function verifyWorkspaceAccessToken(
  queueDbPath: string,
  value: string,
): AccessTokenVerification {
  const store = AccessTokenStore.openForVerify(queueDbPath);
  if (!store) return { ok: false, reason: "invalid" };
  let result: AccessTokenVerification;
  let recordUse = false;
  try {
    result = store.verify(value);
    recordUse = result.ok && store.needsUseRecorded(result.token);
  } finally {
    store.close();
  }
  if (recordUse && result.ok) {
    try {
      const writer = new AccessTokenStore(queueDbPath);
      try {
        writer.recordUse(result.token.id);
      } finally {
        writer.close();
      }
    } catch (error) {
      // Last-used bookkeeping never fails the request.
      console.warn(`⚠️  Could not record access token use: ${(error as Error).message}`);
    }
  }
  return result;
}

export class DashboardAccessControl {
  private readonly settings: () => DashboardAccessSettings;
  private readonly verifyToken: DashboardTokenVerifier;

  constructor(options: DashboardAccessControlOptions) {
    const defaults = defaultDashboardAccessSettings();
    this.settings = options.settings ?? (() => defaults);
    this.verifyToken =
      options.verifyToken ?? ((value) => verifyWorkspaceAccessToken(options.queueDbPath, value));
  }

  /**
   * Authorize one `/api` request.
   *
   * @param request - Incoming request
   * @param pathname - Its URL path
   * @param allowedOrigins - Current trusted origins (explicit and detected)
   */
  authorize(
    request: Request,
    pathname: string,
    allowedOrigins: readonly DashboardAllowedOrigin[],
  ): DashboardAuthorization {
    const resolved = resolveDashboardCaller(request, {
      allowedOrigins,
      verifyToken: this.verifyToken,
    });
    if (!resolved.ok) {
      return {
        ok: false,
        reason: resolved.reason,
        status: resolved.status,
        body: { error: resolved.error },
      };
    }
    const settings = this.settings();
    const level = dashboardAccessLevel(resolved.caller, settings);
    const required = requiredDashboardLevel(request.method, pathname);
    if (required !== "public") {
      const denied = requireLevel(resolved.caller, required, settings);
      if (denied) return { ok: false, reason: "level", ...denied };
    }
    return { ok: true, caller: resolved.caller, level, pageChatLevel: settings.pageChatLevel };
  }
}
