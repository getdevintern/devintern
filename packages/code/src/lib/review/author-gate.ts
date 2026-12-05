/**
 * Author permission gate for feedback that can steer an agent run.
 *
 * Only people with write access (GitHub `write`/`maintain`/`admin`, GitLab
 * Developer or higher) may start or supply feedback to a run on the agent's
 * PRs/MRs. The gate caches one lookup per distinct author for its lifetime
 * (create one per poll cycle or per run), and fails closed: a failed lookup is
 * reported as `"unknown"`, never as authorized.
 */

/** Outcome of one author check. */
export type AuthorVerdict = "authorized" | "denied" | "unknown";

/** Whether `login` is a bot account by GitHub naming (`[bot]` suffix). */
export function isBotLogin(login: string): boolean {
  return login.toLowerCase().endsWith("[bot]");
}

export class AuthorGate {
  private readonly verdicts = new Map<string, Promise<AuthorVerdict>>();

  /**
   * @param check - Resolves whether the author has write access; may throw
   * @param label - Where the gate is used, for the warning on a failed lookup
   */
  constructor(
    private readonly check: (login: string) => Promise<boolean>,
    private readonly label: string,
  ) {}

  /** Look the author up once; later calls reuse the first result. */
  verdict(login: string): Promise<AuthorVerdict> {
    const key = login.toLowerCase();
    let pending = this.verdicts.get(key);
    if (!pending) {
      pending = this.lookup(login);
      this.verdicts.set(key, pending);
    }
    return pending;
  }

  /** Convenience: only a confirmed authorization passes. */
  async isAuthorized(login: string): Promise<boolean> {
    return (await this.verdict(login)) === "authorized";
  }

  private async lookup(login: string): Promise<AuthorVerdict> {
    try {
      return (await this.check(login)) ? "authorized" : "denied";
    } catch (error) {
      console.warn(
        `⚠️  Could not verify write access for @${login} on ${this.label}: ` +
          `${(error as Error).message}; ignoring their input (fail closed)`,
      );
      return "unknown";
    }
  }
}
