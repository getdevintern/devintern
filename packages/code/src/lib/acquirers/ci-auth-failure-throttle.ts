/**
 * Credential-failure throttle for the CI failure watcher. A rejected or
 * under-scoped GitHub credential fails identically on every CI read, so the
 * watcher warns at most once per repo per rolling hour and announces recovery
 * only after a tick that fetched every CI stream for the repo without an auth
 * failure.
 */

import { describeGitHubAuthFailure } from "../code-host/github/github-errors";

/** One credential warning per repo per rolling hour. */
const AUTH_WARN_INTERVAL_MS = 60 * 60 * 1000;

interface CiAuthFailureEntry {
  repo: string;
  lastWarnAt: number | null;
  active: boolean;
}

function authKey(repo: string): string {
  return repo.toLowerCase();
}

/** Per-repo throttle state for permanent CI-read credential failures. */
export class CiAuthFailureThrottle {
  private entries = new Map<string, CiAuthFailureEntry>();
  /** Repos whose CI read failed authentication during the current tick. */
  private tickFailedRepos = new Set<string>();

  /**
   * @param label - Acquirer name used as the log prefix
   * @param now - Clock (the watcher's, so scheduling tests stay deterministic)
   */
  constructor(
    private readonly label: string,
    private readonly now: () => number,
  ) {}

  /** Start a polling cycle: no repo has failed authentication in it yet. */
  beginTick(): void {
    this.tickFailedRepos.clear();
  }

  /** Drop throttle state for repos with no watched change left. */
  forgetUnwatched(watchedRepos: Set<string>): void {
    for (const [key, entry] of this.entries) {
      if (!watchedRepos.has(entry.repo)) this.entries.delete(key);
    }
  }

  /** Record an auth failure for one PR poll; warns unless warned within the hour. */
  warn(repo: string, prNumber: number, error: Error): void {
    const key = authKey(repo);
    this.tickFailedRepos.add(repo);
    const entry = this.entries.get(key) ?? {
      repo,
      lastWarnAt: null,
      active: false,
    };
    entry.active = true;
    const now = this.now();
    if (entry.lastWarnAt !== null && now - entry.lastWarnAt < AUTH_WARN_INTERVAL_MS) {
      this.entries.set(key, entry);
      return;
    }
    entry.lastWarnAt = now;
    this.entries.set(key, entry);
    console.warn(
      `⚠️  [${this.label}] GitHub rejected the credential while polling ${repo}#${prNumber}: ` +
        `${error.message} ${describeGitHubAuthFailure(error, "ci")} ` +
        "See docs/code/pr-follow-up.md#ci-failures-on-the-agents-prs.",
    );
  }

  /**
   * Close a polling cycle. Only a tick where every CI stream was fetched
   * proves polling works again; a metadata-only success (fork PR, missing head
   * SHA) must not clear a CI throttle it never re-tested.
   *
   * @param ciQueriedRepos - Repos with at least one PR whose CI streams were all fetched
   */
  endTick(ciQueriedRepos: Iterable<string>): void {
    for (const repo of ciQueriedRepos) {
      if (!this.tickFailedRepos.has(repo)) {
        this.noteRecovery(repo);
      }
    }
  }

  /** Announce CI polling recovery and rearm its throttle. */
  private noteRecovery(repo: string): void {
    const key = authKey(repo);
    const entry = this.entries.get(key);
    if (!entry?.active) return;
    this.entries.delete(key);
    console.log(
      `✅ [${this.label}] GitHub credential accepted again for ${repo}; CI polling recovered`,
    );
  }
}
