/**
 * Whose issue text reaches the agent on a public repository.
 *
 * Anyone can open and comment on an issue there, so only text from people with
 * write access (and trusted bots) is passed on. A trigger label they apply
 * endorses an outsider's issue as it read at that moment; a later edit holds
 * the run until the label is applied again. Issue templates and triage users
 * can label too, so anyone else's application endorses nothing. Private repositories are not
 * filtered. An unknown visibility or a failed permission lookup counts against
 * the text.
 */

import type {
  GitHubClient,
  GitHubClientToken,
  GitHubIssueTextHistory,
} from "@devintern/task-trackers";

import { botMentionCandidates } from "../../acquirers/mention-sweep";
import { GitHubReviewsClient } from "../../code-host/github/reviews";
import { AuthorGate } from "../../review/author-gate";

/** A run that must not start until a maintainer applies the trigger label again. */
export interface IssueEditHold {
  reason: string;
  /** Time of the unconfirmed change, so one hold is announced only once. */
  changedAt: string;
}

export class PublicRepoTrust {
  private publicRepo?: Promise<boolean>;
  private authorGate?: Promise<AuthorGate>;

  constructor(
    private readonly client: () => GitHubClient,
    private readonly token: GitHubClientToken,
    private readonly owner: string,
    private readonly repo: string,
  ) {}

  /** Looked up once; anything but a confirmed private repository is public. */
  isPublic(): Promise<boolean> {
    this.publicRepo ??= this.client()
      .getRepositoryVisibility()
      .then((visibility) => visibility !== "private")
      .catch((error: unknown) => {
        console.warn(
          `⚠️  Could not check whether ${this.owner}/${this.repo} is public, ` +
            `treating it as public: ${(error as Error).message}`,
        );
        return true;
      });
    return this.publicRepo;
  }

  /** Whether this author may steer the agent; one lookup per author. */
  async isTrusted(login: string): Promise<boolean> {
    this.authorGate ??= this.createGate();
    return (await this.authorGate).isAuthorized(login);
  }

  private async createGate(): Promise<AuthorGate> {
    // A token getter is the stored connection, which the client resolves itself.
    const reviews = new GitHubReviewsClient({
      authMode: "token-only",
      ...(typeof this.token === "string" ? { token: this.token } : {}),
    });
    const botNames = botMentionCandidates(await reviews.getBotUsername(this.owner, this.repo));
    return new AuthorGate(
      (login) => reviews.userHasPushAccessOrThrow(this.owner, this.repo, login),
      `${this.owner}/${this.repo} issues`,
      botNames,
    );
  }

  /**
   * Whether an outsider's issue lacks a needed endorsement, or changed since one.
   *
   * @param issueNumber - Issue number.
   * @param author - Issue author's login, when the issue still has one.
   * @param triggerLabels - Labels whose application by a trusted account
   * endorses the text.
   * @param requireEndorsement - Also hold an unedited issue that never had a
   * trigger label. One labeled only by untrusted accounts is always held.
   * @throws When the issue history cannot be read.
   */
  async editHold(
    issueNumber: number,
    author: string | undefined,
    triggerLabels: string[],
    requireEndorsement = false,
  ): Promise<IssueEditHold | null> {
    if (!(await this.isPublic())) return null;
    if (author && (await this.isTrusted(author))) return null;

    const history = await this.client().getIssueTextHistory(issueNumber);
    const names = new Set(triggerLabels.map((label) => label.toLowerCase()));
    const applications = history.labeled.filter((event) => names.has(event.label.toLowerCase()));
    const endorsement = await this.lastTrusted(applications);
    if (!endorsement && (requireEndorsement || applications.length > 0)) {
      return {
        changedAt: history.bodyEditedAt ?? "",
        reason:
          "issue author does not have write access, and the trigger label was never applied " +
          `by someone with write access; apply the "${triggerLabels[0]}" label to accept the ` +
          "current text (remove it first if it is already on the issue)",
      };
    }
    const changedSince = (at: string): boolean =>
      !endorsement || !(Date.parse(at) < Date.parse(endorsement.at));
    const hold = (what: string, changedAt: string): IssueEditHold => ({
      changedAt,
      reason: endorsement
        ? `issue ${what} changed after the "${endorsement.label}" label was applied, and its ` +
          "author does not have write access; remove and re-apply the label to confirm the new text"
        : `issue ${what} was edited, and its author does not have write access; ` +
          `apply the "${triggerLabels[0]}" label to confirm the current text`,
    });

    if (history.bodyEditedAt && changedSince(history.bodyEditedAt)) {
      return hold("description", history.bodyEditedAt);
    }
    // Newest first, so the announced hold is for the latest unconfirmed title.
    for (let i = history.renamed.length - 1; i >= 0; i -= 1) {
      const rename = history.renamed[i]!;
      if (!changedSince(rename.at)) break;
      if (!rename.actor || !(await this.isTrusted(rename.actor))) {
        return hold("title", rename.at);
      }
    }
    return null;
  }
  /** The latest of these label applications made by a trusted account. */
  private async lastTrusted(
    applications: GitHubIssueTextHistory["labeled"],
  ): Promise<GitHubIssueTextHistory["labeled"][number] | undefined> {
    for (let i = applications.length - 1; i >= 0; i -= 1) {
      const event = applications[i]!;
      if (event.actor && (await this.isTrusted(event.actor))) return event;
    }
    return undefined;
  }
}
