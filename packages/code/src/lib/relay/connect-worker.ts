/**
 * Connect outcomes and the per-worker identity step every relay connect
 * target runs first (see `worker-identity.ts`).
 */

import type { PendingGitHubPairing } from "./github-pairing";
import { jiraConnectMode } from "./jira-oauth";
import { linearConnectMode } from "./linear-oauth";
import { ensureRelayToken, RelayDeniedError, RelayOwnershipConflictError } from "./state";
import type { RelayConnectDeps, RelayOwnershipConflict } from "./state";
import {
  describeRegistrationRef,
  describeWorkerConflicts,
  registerRelayWorker,
  takeoverHint,
} from "./worker-identity";

/** What a Jira connect reports about its credential. */
export interface JiraConnectedInfo {
  credentialKind: "oauth" | "api-token";
  siteUrl?: string;
  siteName?: string;
  cloudId?: string;
  accountId?: string;
  accountName?: string;
  /** OAuth: the dynamic webhook; `failed` means the worker keeps polling. */
  webhook?: {
    status: "registered" | "replaced" | "unchanged" | "failed";
    /** ISO time Atlassian stops delivering unless the worker refreshes it. */
    expiresAt?: string;
    error?: string;
  };
}

/** Structured result of one relay connect attempt. */
export type ConnectOutcome =
  | {
      kind: "connected";
      target: string;
      repos?: string[];
      relayUrl?: string;
      /** Jira: which credential serves the connection, and the site and account behind it. */
      jira?: JiraConnectedInfo;
    }
  | { kind: "pending"; target: "github"; pairing: PendingGitHubPairing }
  | {
      /** The relay has no Linear OAuth, so the API key webhook flow runs instead. */
      kind: "linear_api_key_fallback";
      target: "linear";
      notice: string;
    }
  | {
      kind: "linear_pending";
      target: "linear";
      authorizeUrl: string;
      expiresAt: number;
      /** `--no-wait` just started it (exit 2), rather than `--status` finding it unfinished. */
      actionRequired: boolean;
      team?: string;
    }
  | {
      /** The relay has no Jira OAuth (or the site is not Jira Cloud): the API-token flow runs. */
      kind: "jira_api_token_fallback";
      target: "jira";
      notice: string;
    }
  | {
      kind: "jira_pending";
      target: "jira";
      authorizeUrl: string;
      expiresAt: number;
      /** `--no-wait` just started it (exit 2), rather than `--status` finding it unfinished. */
      actionRequired: boolean;
      team?: string;
    }
  | {
      /** The account authorized several sites and none was chosen (`--site`). */
      kind: "jira_site";
      target: "jira";
      sites: Array<{ url: string; name: string; cloudId: string }>;
      team?: string;
    }
  | {
      /** Which credential GitHub API calls, pushes and pull requests use. */
      kind: "github_credential";
      target: "github";
      credential: "oauth" | "pat";
      /** OAuth: the GitHub user pull requests appear as; absent until GitHub has answered. */
      login?: string;
    }
  | {
      kind: "github_authorize_pending";
      target: "github";
      authorizeUrl: string;
      expiresAt: number;
      /** A sign-in just started (exit 2), rather than `--status` finding it unfinished. */
      actionRequired: boolean;
      team?: string;
    }
  | {
      /**
       * The relay has no GitHub sign-in, or could not be asked and the workspace
       * has a credential: a PAT is needed.
       */
      kind: "github_sign_in_unavailable";
      target: "github";
      notice: string;
      /** The relay could not be asked and there is no credential: sign in first. */
      actionRequired?: boolean;
      /** A recorded sign-in can be finished with `--status`. */
      pending?: boolean;
      /** The workspace still has a usable credential (stored sign-in). */
      usableCredential?: boolean;
      /** The stored sign-in's GitHub login, when known. */
      login?: string;
      team?: string;
    }
  | { kind: "disconnected"; target: "jira" }
  | {
      /** Free for public repositories: the relay serves none of these projects. */
      kind: "polling_only";
      target: "gitlab";
      projects: string[];
      /** Other projects of the same run did connect. */
      othersConnected: boolean;
    }
  | { kind: "not_signed_in"; target: string; error: string }
  | {
      kind: "failed";
      target: string;
      error: string;
      code?: string;
      /** Registrations another live worker owns (`registration_owned_by_other_worker`). */
      conflicts?: RelayOwnershipConflict[];
    };

/** Failure outcome for an error, keeping ownership conflicts machine-readable. */
export function failureOutcome(target: string, error: unknown): ConnectOutcome {
  if (error instanceof RelayOwnershipConflictError) {
    return {
      kind: "failed",
      target,
      error: error.message,
      code: error.code,
      conflicts: error.conflicts,
    };
  }
  return {
    kind: "failed",
    target,
    error: (error as Error).message,
    ...(error instanceof RelayDeniedError ? { code: error.code } : {}),
  };
}

/** Inputs of {@link connectWorkerIdentity}. */
export interface ConnectWorkerIdentityDeps {
  workingDir: string;
  accessToken: string;
  /** Deps for minting the relay token when none is stored. */
  relayDeps: RelayConnectDeps;
  relayUrl?: string;
  fetchImpl?: typeof fetch;
  team?: string;
  takeover?: boolean;
  /** `connect linear --api-key` / `--status`, for the takeover command. */
  linearApiKey?: boolean;
  linearStatus?: boolean;
  /** `connect jira --api-token` / `--status`, for the takeover command. */
  jiraApiToken?: boolean;
  jiraStatus?: boolean;
  onOutcome?: (outcome: ConnectOutcome) => void;
}

/** Registration kind a connect target owns, for picking its relevant conflicts. */
function conflictsForTarget(
  target: string,
  team: string | undefined,
  conflicts: RelayOwnershipConflict[],
): RelayOwnershipConflict[] {
  if (target === "status") return [];
  if (target === "github") return conflicts.filter((conflict) => conflict.kind === "repo");
  if (target === "gitlab") return conflicts.filter((conflict) => conflict.kind === "code-host");
  return conflicts.filter(
    (conflict) =>
      conflict.kind === "source" &&
      conflict.key === target &&
      (conflict.team ?? "") === (team ?? ""),
  );
}

/**
 * Register (or reuse) this workspace's relay worker identity before a
 * connect target runs, claiming what the workspace already connected.
 *
 * Registrations of this target that another live worker owns fail the
 * connect with `registration_owned_by_other_worker` unless `--takeover` moved
 * them. A relay without per-worker routing, or a transient registration
 * error, leaves the connect on account-level routing.
 */
export async function connectWorkerIdentity(
  target: string,
  deps: ConnectWorkerIdentityDeps,
): Promise<{ workerId?: string } | { failed: true }> {
  let registration;
  try {
    const { relayToken } = await ensureRelayToken(deps.accessToken, deps.relayDeps);
    registration = await registerRelayWorker({
      relayToken,
      workingDir: deps.workingDir,
      relayUrl: deps.relayUrl,
      fetchImpl: deps.fetchImpl,
      takeover: deps.takeover,
    });
  } catch (error) {
    console.warn(
      `⚠️  Could not register this worker with the relay (${(error as Error).message}); ` +
        "continuing with account-level routing.",
    );
    return {};
  }
  if (registration.kind === "unsupported") return {};
  const { worker, conflicts, claimed } = registration;
  console.log(`🪪 Relay worker: ${worker.label} (${worker.workerId})`);
  if (deps.takeover && claimed.length > 0) {
    console.log(`   Now served by this worker: ${claimed.map(describeRegistrationRef).join(", ")}`);
  }
  const relevant = conflictsForTarget(target, deps.team, conflicts);
  for (const line of describeWorkerConflicts(
    conflicts.filter((conflict) => !relevant.includes(conflict)),
  )) {
    console.warn(`⚠️  ${line}`);
  }
  if (relevant.length > 0) {
    const linearMode =
      target === "linear"
        ? linearConnectMode(deps.workingDir, deps.team, {
            apiKey: deps.linearApiKey,
            status: deps.linearStatus,
          })
        : target === "jira"
          ? jiraConnectMode(deps.workingDir, deps.team, {
              apiToken: deps.jiraApiToken,
              status: deps.jiraStatus,
            })
          : undefined;
    const message =
      `${relevant.map((conflict) => describeRegistrationRef(conflict)).join(", ")} ` +
      `${relevant.length === 1 ? "is" : "are"} served by another worker on this account. ` +
      `Re-run with --takeover to move ${relevant.length === 1 ? "it" : "them"} here: ${takeoverHint(relevant[0]!, linearMode)}`;
    for (const line of describeWorkerConflicts(relevant, linearMode)) console.error(`❌ ${line}`);
    deps.onOutcome?.(failureOutcome(target, new RelayOwnershipConflictError(message, relevant)));
    return { failed: true };
  }
  return { workerId: worker.workerId };
}
