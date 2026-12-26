/**
 * The direct webhook listener's side of Free for public repositories: it serves
 * one repository, the checkout's `origin`, and acts on an event only when that
 * event belongs to it and it is still confirmed public.
 */

import { basename } from "path";

import type { LicenseCheckResult } from "@devintern/license-check";
import { normalizeCodeHostUrl, parseGitRemoteUrl } from "../code-host";
import type { CodeHostRepository } from "../code-host";
import { PRManager } from "../code-host/manager";
import type { RepositoryVisibility } from "../code-host/shared";
import { setLicenseScope } from "../config/license-scope";
import { UNCOVERED_REASONS } from "../observability/plan-coverage";
import { Utils } from "../utils";
import { parseGitLabHostAliases } from "../code-host/provider";
import { publicReposOnlyMessage, RepoAccess } from "../worker/repo-access";

/** Lookups behind the gate (injected in tests). */
export interface ListenerProbes {
  /** URL of the checkout's `origin`. */
  remoteUrl?: () => Promise<string | undefined>;
  visibility?: (remoteUrl: string) => Promise<RepositoryVisibility | undefined>;
  /** Whether a non-public remote is a GitLab `internal` project. */
  isInternal?: (remoteUrl: string) => Promise<boolean>;
  now?: () => number;
}

/** A repository an event belongs to. */
export interface EventRepository {
  provider: CodeHostRepository["provider"];
  projectPath: string;
  /** Required to tell GitLab instances apart. */
  instanceUrl?: string;
}

interface ListenerGate {
  name: string;
  served: CodeHostRepository;
  access: RepoAccess;
  /** Whether the latest lookup could not tell the served repository's visibility. */
  unknown: () => boolean;
  /** Other repositories already reported, so each is logged once. */
  ignored: Set<string>;
}

/**
 * The served repository's visibility could not be checked. No work may run, but
 * the event is not handled either: it must stay retryable.
 */
export class VisibilityUnknownError extends Error {
  constructor(repo: string) {
    super(publicReposOnlyMessage(repo, UNCOVERED_REASONS.visibility_unknown));
    this.name = "VisibilityUnknownError";
  }
}

/** Set only while the listener runs on the `public-repos` scope. */
let gate: ListenerGate | null = null;

/** Forget the gate (tests). */
export function resetListenerGateForTests(): void {
  gate = null;
}

async function originUrl(): Promise<string | undefined> {
  const result = await Utils.executeGitCommand(["remote", "get-url", "origin"]);
  return result.success ? result.output.trim() || undefined : undefined;
}

function parseRemote(remoteUrl: string): CodeHostRepository | null {
  return parseGitRemoteUrl(remoteUrl, {
    gitlabBaseUrl: process.env.GITLAB_CODE_HOST_URL,
    gitlabHostAliases: parseGitLabHostAliases(process.env.GITLAB_CODE_HOST_ALIASES),
  });
}

/**
 * Record the scope of the listener's license check and, under `public-repos`,
 * turn the result into a denial unless the served repository is confirmed
 * public. Invalid and paid results install no gate.
 *
 * @param result - Outcome of the license check, updated in place
 * @param probes - Repository lookups (tests)
 */
export async function applyListenerLicense(
  result: LicenseCheckResult,
  probes: ListenerProbes = {},
): Promise<void> {
  gate = null;
  if (!result.valid) return;
  setLicenseScope(result.scope);
  if (result.scope !== "public-repos") return;

  const remoteUrl = await (probes.remoteUrl ?? originUrl)();
  const served = remoteUrl ? parseRemote(remoteUrl) : null;
  const name = served?.projectPath ?? basename(process.cwd());
  let reason: string = UNCOVERED_REASONS.visibility_unknown;
  let unknown = true;

  const lookup = async (): Promise<RepositoryVisibility | undefined> => {
    if (!remoteUrl || !served) return undefined;
    reason = UNCOVERED_REASONS.visibility_unknown;
    unknown = true;
    const visibility = await (
      probes.visibility ?? ((url) => new PRManager().getRepositoryVisibility(url))
    )(remoteUrl);
    unknown = visibility === undefined;
    if (visibility === "private") {
      const isInternal = probes.isInternal ?? ((url) => new PRManager().isInternalRepository(url));
      const internal = await isInternal(remoteUrl).catch(() => false);
      reason = internal ? UNCOVERED_REASONS.internal : UNCOVERED_REASONS.private;
    }
    return visibility;
  };

  if (served && (await lookup()) === "public") {
    gate = {
      name,
      served,
      unknown: () => unknown,
      access: new RepoAccess({
        repos: () => [name],
        lookup,
        reason: () => reason,
        now: probes.now,
      }),
      ignored: new Set(),
    };
    return;
  }
  result.valid = false;
  result.source = "none";
  result.message = publicReposOnlyMessage(name, reason);
}

function isServed(served: CodeHostRepository, repo: EventRepository): boolean {
  return (
    served.provider === repo.provider &&
    served.projectPath.toLowerCase() === repo.projectPath.toLowerCase() &&
    (repo.instanceUrl === undefined ||
      normalizeCodeHostUrl(served.instanceUrl) === normalizeCodeHostUrl(repo.instanceUrl))
  );
}

/**
 * Whether the listener may do work for an event of `repo` now. Always true
 * outside the `public-repos` scope. Visibility is looked up again after the
 * worker's cache lifetime, and each change is logged once. A failed lookup is
 * not cached.
 *
 * @throws {VisibilityUnknownError} when the served repository cannot be checked
 */
export async function listenerMayAct(repo: EventRepository): Promise<boolean> {
  if (!gate) return true;
  if (isServed(gate.served, repo)) {
    if (await gate.access.allows(gate.name)) return true;
    if (!gate.unknown()) return false;
    gate.access.forget(gate.name);
    throw new VisibilityUnknownError(gate.name);
  }
  if (!gate.ignored.has(repo.projectPath)) {
    gate.ignored.add(repo.projectPath);
    console.warn(
      `⏸️  Holding ${publicReposOnlyMessage(repo.projectPath, `this listener serves only "${gate.name}"`)}`,
    );
  }
  return false;
}
