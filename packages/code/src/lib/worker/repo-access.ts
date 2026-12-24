/**
 * Per-repository enforcement of Free for public repositories: under the
 * `public-repos` scope the worker only polls and runs repositories that are
 * confirmed public. Private, internal, unknown, and failed lookups are held.
 */

import type { RepositoryVisibility } from "../code-host/shared";
import { isPublicReposScope } from "../config/license-scope";
import { JobNotStartedError } from "./supervisor";
import type { ScheduleRequest, TaskSupervisor } from "./supervisor";

/** How long one visibility answer is trusted before it is looked up again. */
export const VISIBILITY_TTL_MS = 5 * 60_000;

/**
 * Why a repository is not run under the `public-repos` scope.
 *
 * @param repo - Repository name
 * @param reason - What is wrong with this repository, when the caller knows
 */
export function publicReposOnlyMessage(repo: string, reason?: string): string {
  return (
    `"${repo}" needs a Solo or Team license: Free for public repositories covers only ` +
    `repositories confirmed public${reason ? ` (${reason})` : ""}. See https://devintern.com/pricing`
  );
}

const REPOLESS_WORK = "work without a repository";

/** A job was not started because its repository is held. */
export class RepoHeldError extends JobNotStartedError {
  constructor(repo: string | undefined) {
    super(publicReposOnlyMessage(repo ?? REPOLESS_WORK));
  }
}

export interface RepoAccessOptions {
  /** Live repository names the worker serves. */
  repos: () => string[];
  /** Visibility of a configured repository; `undefined` when it cannot be told. */
  lookup: (repo: string) => Promise<RepositoryVisibility | undefined>;
  /** Show (`held`) or clear a repository's visible "needs a license" state. */
  onState?: (repo: string, state: { held: true; message: string } | { held: false }) => void;
  /** Why the latest lookup did not find the repository public, for the message. */
  reason?: (repo: string) => string | undefined;
  now?: () => number;
  ttlMs?: number;
}

/** Cached visibility verdicts for the worker's repositories. */
export class RepoAccess {
  private readonly verdicts = new Map<string, { isPublic: boolean; checkedAt: number }>();
  private readonly pending = new Map<string, Promise<boolean>>();
  private readonly held = new Set<string>();
  private readonly repolessNotices = new Set<string>();

  constructor(private readonly options: RepoAccessOptions) {}

  /**
   * Whether a run may start on `repo` now. Looks the visibility up again once
   * the cached answer is older than the TTL.
   */
  async allows(repo: string | undefined): Promise<boolean> {
    if (!isPublicReposScope()) return true;
    if (!repo) return this.holdRepoless();
    const cached = this.verdicts.get(repo);
    if (cached && !this.isStale(cached.checkedAt)) return cached.isPublic;
    return this.lookUp(repo);
  }

  /** Drop the cached verdict, so the next {@link allows} looks it up again. */
  forget(repo: string): void {
    this.verdicts.delete(repo);
  }

  /** One lookup per repository at a time. */
  private lookUp(repo: string): Promise<boolean> {
    let lookup = this.pending.get(repo);
    if (!lookup) {
      lookup = this.check(repo).finally(() => this.pending.delete(repo));
      this.pending.set(repo, lookup);
    }
    return lookup;
  }

  /**
   * Synchronous form for pollers and queue drains: the last known verdict. A
   * repository not looked up yet counts as held, and a lookup starts in the
   * background.
   */
  isHeld(repo: string | undefined, work?: string): boolean {
    if (!isPublicReposScope()) return false;
    if (!repo) return !this.holdRepoless(work);
    // A name the workspace no longer has fails where it is used instead.
    if (!this.options.repos().includes(repo)) return false;
    const cached = this.verdicts.get(repo);
    if (!cached || this.isStale(cached.checkedAt)) void this.allows(repo);
    return !cached?.isPublic;
  }

  /** Look every repository up again, whatever its age, or clear the held states once access is full. */
  async refresh(): Promise<void> {
    const repos = this.options.repos();
    if (isPublicReposScope()) {
      await Promise.all(repos.map((repo) => this.lookUp(repo)));
      return;
    }
    // Includes states a previous worker left behind.
    for (const repo of repos) this.report(repo, { held: false });
    this.held.clear();
    this.verdicts.clear();
  }

  /** Work tied to no repository cannot be on a public one. */
  private holdRepoless(work = REPOLESS_WORK): false {
    if (!this.repolessNotices.has(work)) {
      this.repolessNotices.add(work);
      console.warn(`⏸️  Holding ${publicReposOnlyMessage(work)}`);
    }
    return false;
  }

  private isStale(checkedAt: number): boolean {
    return this.now() - checkedAt >= (this.options.ttlMs ?? VISIBILITY_TTL_MS);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private async check(repo: string): Promise<boolean> {
    let visibility: RepositoryVisibility | undefined;
    try {
      visibility = await this.options.lookup(repo);
    } catch (error) {
      console.warn(`⚠️  Could not check the visibility of "${repo}": ${(error as Error).message}`);
    }
    const isPublic = visibility === "public";
    this.verdicts.set(repo, { isPublic, checkedAt: this.now() });
    if (!isPublic && !this.held.has(repo)) {
      this.held.add(repo);
      const message = publicReposOnlyMessage(repo, this.options.reason?.(repo));
      console.warn(`⏸️  Holding ${message}`);
      this.report(repo, { held: true, message });
    } else if (isPublic) {
      if (this.held.delete(repo)) console.log(`▶️  "${repo}" is public; running it again.`);
      this.report(repo, { held: false });
    }
    return isPublic;
  }

  private report(repo: string, state: Parameters<NonNullable<RepoAccessOptions["onState"]>>[1]) {
    this.options.onState?.(repo, state);
  }
}

let current: RepoAccess | null = null;

/** Register the running worker's gate (`null` on shutdown and in tests). */
export function setRepoAccess(access: RepoAccess | null): void {
  current = access;
}

/** Whether pollers and queue drains must leave `repo` alone right now. */
export function isRepoHeld(repo: string | undefined, work?: string): boolean {
  return current?.isHeld(repo, work) ?? false;
}

/** Fresh enough verdict on whether a run may start on `repo`. */
export async function allowsRepo(repo: string | undefined): Promise<boolean> {
  return (await current?.allows(repo)) ?? true;
}

/**
 * Check the repository of every job as it starts, so task, review, conflict,
 * CI-fix, auto-merge, and scheduled runs share one gate. A held job rejects
 * with {@link RepoHeldError}, which callers treat as not started.
 */
export function gateSupervisor(supervisor: TaskSupervisor): TaskSupervisor {
  const schedule = <T>(request: ScheduleRequest<T>): Promise<T> => {
    if (!current || !isPublicReposScope()) return supervisor.schedule(request);
    return supervisor.schedule({
      ...request,
      run: async (signal) => {
        if (!(await allowsRepo(request.repo))) throw new RepoHeldError(request.repo);
        return request.run(signal);
      },
    });
  };
  return { ...supervisor, schedule };
}
