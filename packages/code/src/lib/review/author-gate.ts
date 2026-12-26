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

/** Lowercased login without the `[bot]` suffix, so `my-app` and `my-app[bot]` compare equal. */
function normalizeBotLogin(login: string): string {
  return login
    .trim()
    .toLowerCase()
    .replace(/\[bot\]$/, "");
}

/**
 * Extra bot logins trusted to supply feedback (`GITHUB_TRUSTED_BOTS`, comma
 * separated). The worker's own bot identity is always trusted without it.
 */
export function trustedBotAllowlist(): string[] {
  return (process.env.GITHUB_TRUSTED_BOTS ?? "")
    .split(",")
    .map((login) => login.trim())
    .filter(Boolean);
}

/**
 * Whether feedback by `login` came from a bot account, including one that
 * `GITHUB_TRUSTED_BOTS` lists without the `[bot]` suffix.
 */
export function isBotFeedbackAuthor(login: string): boolean {
  if (isBotLogin(login)) return true;
  const bare = normalizeBotLogin(login);
  return trustedBotAllowlist().some((trusted) => normalizeBotLogin(trusted) === bare);
}

/** Feedback could not be attributed to an author with confidence; retry the run. */
export class AuthorLookupError extends Error {
  constructor(login: string, label: string, cause: unknown) {
    // Deliberately omits the cause's message: a "(404)" in it would make the
    // webhook layer classify this retryable failure as permanent.
    super(`Could not verify write access for @${login} on ${label}; retry later`, { cause });
    this.name = "AuthorLookupError";
  }
}

export class AuthorGate {
  private readonly verdicts = new Map<string, Promise<AuthorVerdict>>();

  /**
   * @param check - Resolves whether the author has write access; may throw
   * @param label - Where the gate is used, for the warning on a failed lookup
   * @param ownBotNames - The worker's own bot identity (and aliases); trusted
   * together with `GITHUB_TRUSTED_BOTS`. Every other bot is denied.
   */
  constructor(
    private readonly check: (login: string) => Promise<boolean>,
    private readonly label: string,
    ownBotNames: string[] = [],
  ) {
    this.trustedBots = new Set(
      [...ownBotNames, ...trustedBotAllowlist()].map((login) => normalizeBotLogin(login)),
    );
  }

  private readonly trustedBots: Set<string>;
  private readonly failures = new Map<string, unknown>();

  /**
   * Look the author up once; later calls reuse the first result, including an
   * "unknown" one (a transient failure is retried on the next poll or delivery).
   */
  verdict(login: string): Promise<AuthorVerdict> {
    const key = login.toLowerCase();
    let pending = this.verdicts.get(key);
    if (!pending) {
      pending = this.lookup(login);
      this.verdicts.set(key, pending);
    }
    return pending;
  }

  /**
   * Whether the author may steer the run. A denied author is `false`; a failed
   * lookup throws {@link AuthorLookupError} so the caller fails retryably
   * instead of continuing without that author's input.
   */
  async authorizeOrThrow(login: string): Promise<boolean> {
    const verdict = await this.verdict(login);
    if (verdict === "unknown") {
      throw new AuthorLookupError(login, this.label, this.failures.get(login.toLowerCase()));
    }
    return verdict === "authorized";
  }

  /** Convenience: only a confirmed authorization passes. */
  async isAuthorized(login: string): Promise<boolean> {
    return (await this.verdict(login)) === "authorized";
  }

  private async lookup(login: string): Promise<AuthorVerdict> {
    // Bots have no repository permission to look up: trusted by identity only.
    if (isBotLogin(login)) {
      if (this.trustedBots.has(normalizeBotLogin(login))) return "authorized";
      console.log(`⛔ Ignoring input from bot @${login} on ${this.label}: not a trusted bot`);
      return "denied";
    }
    try {
      return (await this.check(login)) ? "authorized" : "denied";
    } catch (error) {
      this.failures.set(login.toLowerCase(), error);
      console.warn(
        `⚠️  Could not verify write access for @${login} on ${this.label}: ` +
          `${(error as Error).message}; ignoring their input (fail closed)`,
      );
      return "unknown";
    }
  }
}
