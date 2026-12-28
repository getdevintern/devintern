import { forkHeadRepoName } from "../../review/fork-head";
import type { ChangeRequestIdentity } from "../index";
import type { ReviewAdapter } from "../review-provider";
import { WorkerState } from "../../state/worker-state";
import type {
  ProcessedReviewBody,
  ProcessedReviewComment,
  ProcessedReviewFeedback,
  ProcessedConversationComment,
} from "../../../types/github-webhooks";
import { GitHubReviewsClient, resolveGitHubAuthMode } from "./reviews";
import { GitHubAppAuth } from "./app-auth";
import { botMentionCandidates, mentionsAnyBot, mentionsBot } from "../../acquirers/mention-sweep";
import {
  dashboardConversationComment,
  feedbackCallerLabel,
  feedbackOriginLabel,
} from "../../review/dashboard-feedback";
import { unreportedResolution } from "../../review/feedback-outcomes";
import type { FeedbackResolution } from "../../review/feedback-outcomes";
import { isWorkerComment } from "../../review/mention-trigger";
import type {
  CommentMentionTrigger,
  DashboardFeedbackTrigger,
  MentionTrigger,
} from "../../review/mention-trigger";
import { AuthorGate } from "../../review/author-gate";
import { MENTION_KIND_LABEL, loadMention, mentionAuthorized } from "./mention-item";
import type { FeedbackReview, MentionItem } from "./mention-item";
import { hasGitHubCredential } from "./auth";
import {
  agentPrWatchedSince,
  newAgentPrCommentIds,
  otherAgentPrReviewBodies,
  pendingAgentPrReview,
} from "./agent-pr-feedback";
import { postDashboardReply, settleGitHubFeedback } from "./feedback-settlement";
import { attachThreads, isWorkerReplyReview, threadRootId } from "./review-threads";

/** Hidden marker that lets a retried run recognize its own fork-refusal comment. */
const REFUSAL_MARKER = "<!-- devintern:fork-refusal -->";

type RawReview = Awaited<ReturnType<GitHubReviewsClient["getReviews"]>>[number];

/**
 * The PR's reviews by authors with write access. An outsider's newer review
 * must never replace an authorized reviewer's, nor supply instructions.
 */
async function fetchAuthorizedReviews(
  client: GitHubReviewsClient,
  owner: string,
  repo: string,
  prNumber: number,
  gate: AuthorGate,
): Promise<RawReview[]> {
  const kept: RawReview[] = [];
  for (const review of await client.getReviews(owner, repo, prNumber)) {
    if (await gate.authorizeOrThrow(review.user.login)) {
      kept.push(review);
    } else if (review.state === "CHANGES_REQUESTED" || review.state === "COMMENTED") {
      console.log(
        `⛔ Ignoring ${review.state.toLowerCase()} review ${review.id} by @${review.user.login} ` +
          "on this PR: no write access to the repository",
      );
    }
  }
  return kept;
}

/**
 * Get the review a run should act on: the latest `changes_requested` review,
 * or — when no `changes_requested` reviews exist — the latest `commented`
 * review. A `commented` pick is only acted on when the bot is mentioned
 * (the gate runs after the comments are fetched);
 * `changes_requested` reviews are always addressed.
 *
 * A run triggered by a comment @mention passes `changesRequestedOnly`: the
 * mention is the instruction, and an unrelated `commented` review must not
 * ride along (a commented review that mentions the bot triggers its own run).
 *
 * @param reviews - The PR's reviews, already limited to authorized authors
 * @param changesRequestedOnly - Ignore `commented` reviews
 * @returns Review metadata, or `null` if none exist
 */
function getLatestFeedbackReview(
  reviews: RawReview[],
  changesRequestedOnly = false,
): FeedbackReview | null {
  const byNewest = (a: { submitted_at: string }, b: { submitted_at: string }) =>
    new Date(b.submitted_at).getTime() - new Date(a.submitted_at).getTime();

  const changesRequestedReviews = reviews
    .filter((r) => r.state === "CHANGES_REQUESTED")
    .sort(byNewest);

  if (changesRequestedReviews.length > 0) {
    const latest = changesRequestedReviews[0];
    return {
      reviewId: latest.id,
      reviewer: latest.user.login,
      body: latest.body,
      submittedAt: latest.submitted_at,
      state: latest.state,
    };
  }

  if (changesRequestedOnly) {
    return null;
  }

  const commentedReviews = reviews.filter((r) => r.state === "COMMENTED").sort(byNewest);
  if (commentedReviews.length === 0) {
    return null;
  }

  const latest = commentedReviews[0];
  return {
    reviewId: latest.id,
    reviewer: latest.user.login,
    body: latest.body,
    submittedAt: latest.submitted_at,
    state: latest.state,
  };
}

/**
 * Keep comments by trusted bots and by authors with write access (one lookup
 * per author). A failed lookup throws rather than dropping the comments.
 */
async function keepAuthorized<T extends { user: { login: string } }>(
  gate: AuthorGate,
  comments: T[],
): Promise<T[]> {
  const kept: T[] = [];
  for (const comment of comments) {
    if (await gate.authorizeOrThrow(comment.user.login)) {
      kept.push(comment);
    }
  }
  return kept;
}

/**
 * The mention that triggered the run (if any) and the review it acts on.
 * `null` when the mention is gone, written by the bot, or by an outsider.
 * The review is the mention's own review, else the newest changes_requested
 * (or, with no mention, commented) review by an authorized author. `agentPrReviews`
 * holds all authorized reviews when the PR is the worker's own.
 */
async function resolveTriggers(
  client: GitHubReviewsClient,
  gate: AuthorGate,
  pr: {
    owner: string;
    repo: string;
    prNumber: number;
    mention: CommentMentionTrigger | undefined;
    dashboard: boolean;
    agentPr: boolean;
    botNames: string[];
    loadComments: () => Promise<RawReviewComment[]>;
  },
): Promise<{
  mentionItem: MentionItem | null;
  review: FeedbackReview | null;
  agentPrReviews: RawReview[];
} | null> {
  const { owner, repo, prNumber, mention, dashboard, botNames, loadComments } = pr;
  const mentionItem = mention
    ? await loadMention(client, { owner, repo, prNumber }, mention, botNames)
    : null;
  if (mention && !mentionItem) return null;
  if (mentionItem && !(await mentionAuthorized(gate, mentionItem))) return null;
  if (mentionItem?.review) return { mentionItem, review: mentionItem.review, agentPrReviews: [] };
  // Before the reviews: a review submitted in between would otherwise have its
  // comments selected without the body that explains them.
  if (pr.agentPr) await loadComments();
  const reviews = await fetchAuthorizedReviews(client, owner, repo, prNumber, gate);
  const changesRequestedOnly = Boolean(mentionItem) || dashboard;
  const review = getLatestFeedbackReview(
    changesRequestedOnly ? reviews : await withoutWorkerReplies(reviews, loadComments),
    changesRequestedOnly,
  );
  return { mentionItem, review, agentPrReviews: pr.agentPr ? reviews : [] };
}

/** Drop reviews that only wrap the worker's thread replies; they would hide a person's review. */
async function withoutWorkerReplies(
  reviews: RawReview[],
  loadComments: () => Promise<RawReviewComment[]>,
): Promise<RawReview[]> {
  const mayWrapReply = (review: RawReview) => review.state === "COMMENTED" && !review.body?.trim();
  if (!reviews.some(mayWrapReply)) return reviews;
  const comments = await loadComments();
  return reviews.filter(
    (review) => !(mayWrapReply(review) && isWorkerReplyReview(review, comments)),
  );
}

export interface GitHubReviewAdapterOptions {
  /** The @mention that triggered this run; addressed as feedback itself. */
  mention?: MentionTrigger;
  /** The PR is the worker's own: new inline comments need no @mention. */
  agentPr?: boolean;
}

type RawReviewComment = Awaited<
  ReturnType<GitHubReviewsClient["getPullRequestReviewComments"]>
>[number];

/**
 * Pick the review comments this run addresses: the chosen review's own
 * threads, the explicitly requested comments (the mentioned one, or the new
 * ones on the worker's own PR), and any comment that @mentions the bot.
 */
function selectReviewComments(
  unaddressed: RawReviewComment[],
  all: RawReviewComment[],
  review: FeedbackReview | null,
  requestedIds: ReadonlySet<number>,
  botNames: string[],
): ProcessedReviewComment[] {
  const reviewThreadRootIds = new Set(
    review ? all.filter((c) => c.pull_request_review_id === review.reviewId).map((c) => c.id) : [],
  );
  return unaddressed
    .filter((c) => {
      if (reviewThreadRootIds.has(threadRootId(c, all))) return true;
      return requestedIds.has(c.id) || mentionsAnyBot(c.body, botNames);
    })
    .map((c) => ({
      id: c.id,
      path: c.path,
      line: c.line ?? c.original_line,
      side: c.side,
      diffHunk: c.diff_hunk,
      body: c.body,
      reviewer: c.user.login,
      isReply: c.in_reply_to_id !== undefined,
      threadRootId: threadRootId(c, all),
    }));
}

/**
 * Whether a `commented` review (without a mention trigger) mentions the bot
 * anywhere in scope; logs why not. Fails closed without a bot identity.
 */
function commentedReviewMentionsBot(
  sources: Array<string | null>,
  botNames: string[],
  prUrl: string,
  verbose: boolean,
): boolean {
  const matchedBot = botNames.find((name) => sources.some((body) => mentionsBot(body, name)));
  if (matchedBot) {
    if (verbose) {
      console.log(
        `   💬 Bot mention detected (${botNames.map((name) => `@${name}`).join(", ")}); addressing.`,
      );
    }
    return true;
  }
  if (botNames.length === 0) {
    console.log(
      "\n⏭️  Latest review is commented, but no bot identity is configured to verify @mentions — skipping.",
    );
    console.log(
      "   Configure a GitHub App or set GITHUB_BOT_ALIASES (e.g. the relay App's login).",
    );
  } else {
    const names = botNames.map((name) => `@${name}`).join(" or ");
    console.log(`\n⏭️  Latest review is commented and nothing in it mentions ${names} — skipping.`);
  }
  console.log(
    "   Commented reviews are addressed only when they mention the bot; changes_requested reviews are always addressed.",
  );
  console.log(`   View PR: ${prUrl}`);
  return false;
}

/** The inline comment that @mentioned the bot, when that triggered the run. */
function mentionedCommentIds(mentionItem: MentionItem | null): Set<number> {
  const trigger = mentionItem?.trigger;
  return new Set(trigger?.kind === "review_comment" ? [trigger.id] : []);
}

/**
 * Apply the @mention rule for a `commented` review to what was collected.
 *
 * On the worker's own PR the inline comments stand on their own, but plain
 * conversation comments and review bodies still need the mention.
 *
 * @returns The review and conversation comments in scope; `null` to skip the run
 */
function applyMentionGate(input: {
  review: FeedbackReview | null;
  triggered: boolean;
  agentPr: boolean;
  comments: ProcessedReviewComment[];
  allComments: RawReviewComment[];
  conversationComments: ProcessedConversationComment[];
  bodyPending: boolean;
  botNames: string[];
  prUrl: string;
  verbose: boolean;
}): { review: FeedbackReview | null; conversationComments: ProcessedConversationComment[] } | null {
  const { review, comments, botNames } = input;
  const gated = review?.state === "COMMENTED" && !input.triggered;
  const bodies = gated
    ? [review.body, ...[...comments, ...input.conversationComments].map((c) => c.body)]
    : [];
  if (!input.agentPr) {
    if (gated && !commentedReviewMentionsBot(bodies, botNames, input.prUrl, input.verbose)) {
      return null;
    }
    return { review, conversationComments: input.conversationComments };
  }
  const actionable = !gated || bodies.some((body) => mentionsAnyBot(body, botNames));
  const conversationComments = actionable ? input.conversationComments : [];
  return {
    conversationComments,
    review: pendingAgentPrReview({
      review,
      bodyPending: input.bodyPending,
      actionable,
      comments,
      allComments: input.allComments,
      conversationComments: conversationComments.length,
    }),
  };
}

/** Log which review and/or mention drives this run. */
function logFeedbackSources(review: FeedbackReview | null, mentionItem: MentionItem | null): void {
  if (mentionItem) {
    console.log(
      `   Found @mention in a ${MENTION_KIND_LABEL[mentionItem.trigger.kind]} from @${mentionItem.author}`,
    );
  }
  if (review && review !== mentionItem?.review) {
    console.log(`   Found ${review.state.toLowerCase()} review from @${review.reviewer}`);
  }
}

/**
 * Conversation comments in scope: the reviewer's comments posted after the
 * review, plus the mention itself when it is a conversation comment.
 */
async function collectConversationCandidates(
  client: GitHubReviewsClient,
  owner: string,
  repo: string,
  prNumber: number,
  review: FeedbackReview | null,
  mentionItem: MentionItem | null,
): Promise<Array<{ id: number; body: string; user: { login: string }; created_at: string }>> {
  const candidates: Array<{
    id: number;
    body: string;
    user: { login: string };
    created_at: string;
  }> = [];
  if (review) {
    const rawIssueComments = await client.getIssueComments(owner, repo, prNumber);
    const reviewSubmittedAt = new Date(review.submittedAt);
    candidates.push(
      ...rawIssueComments.filter(
        (c): c is typeof c & { user: { login: string } } =>
          c.user?.login === review.reviewer &&
          new Date(c.created_at) >= reviewSubmittedAt &&
          !isWorkerComment(c.body),
      ),
    );
  }
  if (
    mentionItem?.trigger.kind === "issue_comment" &&
    !candidates.some((c) => c.id === mentionItem.trigger.id)
  ) {
    candidates.push({
      id: mentionItem.trigger.id,
      body: mentionItem.body ?? "",
      user: { login: mentionItem.author },
      created_at: mentionItem.createdAt,
    });
  }
  return candidates;
}

/** The review's id while its non-empty body is still unaddressed. */
function pendingReviewBodyId(
  workerState: WorkerState,
  repoSlug: string,
  review: FeedbackReview | null,
): number | undefined {
  if (!review?.body?.trim()) return undefined;
  return workerState.isCommentAddressed(repoSlug, "review_body", review.reviewId)
    ? undefined
    : review.reviewId;
}

/** Whether no review comment, conversation comment or review body remains to address. */
function nothingLeftToAddress(
  comments: readonly unknown[],
  conversationComments: readonly unknown[],
  mentionBodyPending: boolean,
): boolean {
  return comments.length === 0 && conversationComments.length === 0 && !mentionBodyPending;
}

/** Assemble the feedback a run addresses plus its run-record stage. */
function buildFeedbackSelection(input: {
  pr: { title: string; head: { ref: string } };
  prNumber: number;
  repoSlug: string;
  review: FeedbackReview | null;
  mentionItem: MentionItem | null;
  dashboard?: DashboardFeedbackTrigger;
  comments: ProcessedReviewComment[];
  conversationComments: ProcessedConversationComment[];
  reviewBodyId: number | undefined;
  otherReviewBodies: ProcessedReviewBody[];
}): NonNullable<Awaited<ReturnType<ReviewAdapter["loadFeedback"]>>> {
  const { review, mentionItem, dashboard, comments } = input;
  // Not in `conversationComments`: that list is what gets reactions and
  // addressed marks, and a dashboard request has no GitHub comment.
  const conversationComments = dashboard
    ? [dashboardConversationComment(dashboard), ...input.conversationComments]
    : input.conversationComments;
  const reviewer =
    review?.reviewer ??
    mentionItem?.author ??
    (dashboard ? feedbackCallerLabel(dashboard.actor) : (comments[0]?.reviewer ?? "unknown"));
  const feedback: ProcessedReviewFeedback = {
    prNumber: input.prNumber,
    prTitle: input.pr.title,
    repository: input.repoSlug,
    branch: input.pr.head.ref,
    reviewer,
    reviewState: (review?.state.toLowerCase() ??
      "commented") as ProcessedReviewFeedback["reviewState"],
    reviewBody: review?.body ?? null,
    ...(input.reviewBodyId !== undefined ? { reviewBodyId: input.reviewBodyId } : {}),
    otherReviewBodies: input.otherReviewBodies,
    comments,
    conversationComments: conversationComments.length > 0 ? conversationComments : undefined,
  };
  const mentionSummary = dashboard
    ? ` (requested from ${feedbackOriginLabel(dashboard.actor)})`
    : mentionItem
      ? ` (triggered by an @mention in a ${MENTION_KIND_LABEL[mentionItem.trigger.kind]})`
      : "";
  return {
    feedback,
    stageSummary: `addressing ${comments.length} review comment(s) and ${conversationComments.length} conversation comment(s) from @${reviewer}${mentionSummary}`,
    stageDetail: {
      reviewer,
      reviewComments: comments.length,
      conversationComments: conversationComments.length,
      ...(mentionItem
        ? { mention: { kind: mentionItem.trigger.kind, id: mentionItem.trigger.id } }
        : {}),
      // The full request stays on the run record; the PR reply only quotes it.
      ...(dashboard
        ? {
            dashboardRequest: {
              proposalId: dashboard.proposalId,
              actor: dashboard.actor,
              chatId: dashboard.chatId,
              body: dashboard.body,
            },
          }
        : {}),
    },
    ...(dashboard ? { dashboardRequest: dashboard } : {}),
  };
}

export async function createGitHubReviewAdapter(
  identity: ChangeRequestIdentity,
  verbose: boolean,
  options: GitHubReviewAdapterOptions = {},
): Promise<ReviewAdapter> {
  const [owner = "", repo = ""] = identity.projectPath.split("/");
  const repoSlug = identity.projectPath;
  const prNumber = identity.number;
  const prUrl = identity.webUrl;
  const agentPr = options.agentPr === true && !options.mention;
  // A dashboard request is the feedback itself (no GitHub comment to fetch).
  const dashboard = options.mention?.kind === "dashboard" ? options.mention : undefined;
  const mention = options.mention?.kind === "dashboard" ? undefined : options.mention;
  // Get GitHub App author info if available (for commit attribution)
  let gitAuthor: { name: string; email: string } | undefined;
  if (!hasGitHubCredential()) {
    const githubAppAuth = GitHubAppAuth.fromEnvironment();
    if (githubAppAuth) {
      try {
        gitAuthor = await githubAppAuth.getGitAuthor();
        if (verbose) {
          console.log(`🤖 Commits will be authored by: ${gitAuthor.name}`);
        }
      } catch (error) {
        if (verbose) {
          console.warn(`⚠️  Could not get GitHub App author info: ${(error as Error).message}`);
          console.log("   Commits will use local git config instead.");
        }
      }
    }
  }

  console.log("\n📋 Fetching PR details...");
  const githubClient = new GitHubReviewsClient({ authMode: resolveGitHubAuthMode("app-first") });
  const pr = await githubClient.getPullRequest(owner, repo, prNumber);
  if (pr.state !== "open") throw new Error(`PR is ${pr.state}, not open. Cannot address review.`);
  // Only authors with write access may supply feedback; one lookup per author.
  // Resolve the bot identity once: it decides whether a commented review run
  // triggers at all, whether a stray inline comment is an explicit ask, and
  // which bot is trusted as a feedback author. Aliases (GITHUB_BOT_ALIASES)
  // extend the resolvable identity — e.g. the relay App's login, whose private
  // key is not available locally.
  const botNames = botMentionCandidates(await githubClient.getBotUsername(owner, repo));
  const gate = new AuthorGate(
    (login) => githubClient.userHasPushAccessOrThrow(owner, repo, login),
    `${repoSlug}#${prNumber}`,
    botNames,
  );
  let processedComments: ProcessedReviewComment[] = [];
  let processedConversationComments: ProcessedConversationComment[] = [];
  let reviewBodyId: number | undefined;
  let otherReviewBodies: ProcessedReviewBody[] = [];
  const settle = async (resolution: FeedbackResolution): Promise<void> => {
    const feedback = {
      comments: processedComments,
      conversationComments: processedConversationComments,
      reviewBodyIds: [
        ...(reviewBodyId === undefined ? [] : [reviewBodyId]),
        ...otherReviewBodies.map((body) => body.id),
      ],
    };
    const pullRequest = { owner, repo, prNumber };
    await settleGitHubFeedback(githubClient, pullRequest, feedback, resolution);
    if (dashboard) await postDashboardReply(githubClient, pullRequest, dashboard, resolution);
  };
  // `repo` is null for a deleted fork and absent in minimal payloads.
  const headRepo = pr.head.repo;
  const forkHeadRepo = forkHeadRepoName(headRepo, repoSlug);
  return {
    change: pr,
    gitAuthor,
    forkHeadRepo,
    async postRefusal(message: string) {
      // Retried runs must not repeat the refusal: skip if the PR already has it.
      const existing = await githubClient.getIssueComments(owner, repo, prNumber);
      if (existing.some((comment) => comment.body.includes(REFUSAL_MARKER))) return;
      await githubClient.postPullRequestComment(
        owner,
        repo,
        prNumber,
        `${message}\n\n${REFUSAL_MARKER}`,
      );
    },
    async loadFeedback() {
      console.log("\n🔎 Looking for actionable review feedback...");

      // A mention-triggered run addresses the mention itself, even on a PR
      // with no reviews. Both the mention and the review come only from
      // authors with write access.
      let fetchedComments: Promise<RawReviewComment[]> | undefined;
      const loadComments = () =>
        (fetchedComments ??= githubClient.getPullRequestReviewComments(owner, repo, prNumber));
      const triggers = await resolveTriggers(githubClient, gate, {
        owner,
        repo,
        prNumber,
        mention,
        dashboard: Boolean(dashboard),
        agentPr,
        botNames,
        loadComments,
      });
      if (!triggers) return null;
      const { mentionItem, review, agentPrReviews } = triggers;
      // Something asked for this run (an @mention or a dashboard request).
      const triggered = Boolean(mentionItem ?? dashboard);

      if (!review && !triggered && !agentPr) {
        console.log("✅ No pending changes_requested or commented reviews found.");
        return null;
      }

      logFeedbackSources(review, mentionItem);

      // Fetch ALL review comments for the PR (not just from this review)
      console.log("\n📥 Fetching review comments...");
      const rawComments = await loadComments();

      // Local dedupe: which comments this worker already addressed. GitHub
      // reactions are visual feedback only and carry no gating meaning.
      const workerState = new WorkerState();

      // Only authorized authors' comments are candidates: an outsider's
      // comment is excluded even when it mentions the bot.
      // The worker's own replies are never feedback, whichever account wrote them.
      const humanComments = rawComments.filter((comment) => !isWorkerComment(comment.body));
      const unaddressedComments = await keepAuthorized(
        gate,
        humanComments.filter(
          (comment) => !workerState.isCommentAddressed(repoSlug, "review", comment.id),
        ),
      );
      // Scope comments to this run: the chosen review's own threads plus explicit
      // @mentions of the bot. Feedback that was never asked for (a stray comment
      // from another review) stays unactioned until its author mentions the bot
      // or submits their own actionable review. On the worker's own PR every
      // new inline comment is asked for.
      processedComments = selectReviewComments(
        unaddressedComments,
        rawComments,
        // Its inline comments are judged one by one there, not as a review.
        agentPr && review?.state === "COMMENTED" ? null : review,
        agentPr
          ? newAgentPrCommentIds(
              unaddressedComments,
              agentPrWatchedSince(workerState, repoSlug, prNumber),
              botNames,
            )
          : mentionedCommentIds(mentionItem),
        botNames,
      );

      processedComments = await attachThreads(processedComments, rawComments, (comments) =>
        keepAuthorized(gate, comments),
      );

      const totalComments = humanComments.length;
      const alreadyAddressed = totalComments - unaddressedComments.length;
      const outOfScope = unaddressedComments.length - processedComments.length;

      console.log(`   Found ${totalComments} comment(s)`);
      if (alreadyAddressed > 0) {
        console.log(`   ${alreadyAddressed} already addressed (skipping)`);
      }
      if (outOfScope > 0) {
        console.log(
          `   ${outOfScope} unaddressed but out of scope for this run ` +
            "(different review thread and no bot @mention — not actioned)",
        );
      }
      console.log(`   ${processedComments.length} remaining to address`);

      // Conversation comments (issue comments): the reviewer's comments after
      // the review, plus the mention itself when it is a conversation comment.
      console.log("\n💬 Fetching conversation comments...");
      const candidateIssueComments = await collectConversationCandidates(
        githubClient,
        owner,
        repo,
        prNumber,
        review,
        mentionItem,
      );

      processedConversationComments = candidateIssueComments
        .filter((c) => !workerState.isCommentAddressed(repoSlug, "conversation", c.id))
        .map((c) => ({
          id: c.id,
          body: c.body,
          author: c.user.login,
          createdAt: c.created_at,
        }));
      // The review's own body is feedback too, until it is addressed.
      reviewBodyId = pendingReviewBodyId(workerState, repoSlug, review);
      otherReviewBodies = otherAgentPrReviewBodies({
        reviews: agentPrReviews,
        mainReview: review,
        comments: processedComments,
        allComments: rawComments,
        isAddressed: (id) => workerState.isCommentAddressed(repoSlug, "review_body", id),
      });
      workerState.close();

      const totalIssueComments = candidateIssueComments.length;
      const alreadyAddressedIssue = totalIssueComments - processedConversationComments.length;

      console.log(`   Found ${totalIssueComments} conversation comment(s) in scope`);
      if (alreadyAddressedIssue > 0) {
        console.log(`   ${alreadyAddressedIssue} already addressed (skipping)`);
      }
      console.log(`   ${processedConversationComments.length} remaining to address`);

      // A commented review is informational by nature: only act on it when a bot
      // identity is explicitly mentioned — in the review body itself or in one of
      // the comments beneath it. changes_requested reviews are always addressed.
      // A mention-triggered run was already gated on the mention by the worker.
      const scope = applyMentionGate({
        review,
        triggered,
        agentPr,
        comments: processedComments,
        allComments: rawComments,
        conversationComments: processedConversationComments,
        bodyPending: reviewBodyId !== undefined,
        botNames,
        prUrl,
        verbose,
      });
      if (!scope) return null;
      processedConversationComments = scope.conversationComments;
      if (!scope.review) reviewBodyId = undefined;

      // If nothing remains (review comments, conversation comments, or a
      // mentioning review's body), we're done
      if (
        !dashboard &&
        nothingLeftToAddress(
          processedComments,
          processedConversationComments,
          // Without a mention, a review body alone never started a run.
          Boolean(mentionItem?.review) && reviewBodyId !== undefined,
        )
      ) {
        console.log("\n✅ All review and conversation comments have been addressed already.");
        console.log(`   View PR: ${prUrl}`);
        return null;
      }

      return buildFeedbackSelection({
        pr,
        prNumber,
        repoSlug,
        review: scope.review,
        mentionItem,
        dashboard,
        comments: processedComments,
        conversationComments: processedConversationComments,
        reviewBodyId,
        otherReviewBodies,
      });
    },
    async beforePush() {},
    async acknowledge(_agentOutput, resolution = unreportedResolution(true)) {
      console.log("\n💬 Marking comments as addressed...");
      await settle(resolution);
    },
    async reportNoChanges(resolution = unreportedResolution(false)) {
      await settle(resolution);
    },
  };
}
