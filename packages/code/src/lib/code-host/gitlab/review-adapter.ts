import type { ChangeRequestIdentity } from "../index";
import type { ReviewAdapter } from "../review-provider";
import { WorkerState } from "../../state/worker-state";
import type {
  ProcessedReviewComment,
  ProcessedReviewFeedback,
  ProcessedConversationComment,
  ThreadMessage,
} from "../../../types/github-webhooks";
import { GitLabReviewsClient } from "./reviews";
import { resolveGitLabCodeHostConfig } from "../index";
import { extractAgentSummary } from "../../review/formatter";
import {
  dashboardConversationComment,
  dashboardFeedbackReply,
  feedbackCallerLabel,
  feedbackOriginLabel,
} from "../../review/dashboard-feedback";
import {
  FEEDBACK_REPLY_MARKER,
  dashboardOutcome,
  isChanged,
  renderReplies,
  renderUnstructuredReply,
  resultsToAnswer,
  unreportedResolution,
  withoutOutcomeBlock,
} from "../../review/feedback-outcomes";
import type { FeedbackResolution, FeedbackResult } from "../../review/feedback-outcomes";
import { cleanAgentReply } from "../../review/agent-text";
import type { DashboardFeedbackTrigger } from "../../review/mention-trigger";

/** Post one MR note. The work is done, so a failure must not fail (or repeat) the run. */
async function tryPostNote(
  client: GitLabReviewsClient,
  mr: { projectId: number; iid: number },
  what: string,
  body: string,
): Promise<void> {
  try {
    await client.postMergeRequestNote(mr.projectId, mr.iid, body);
  } catch (error) {
    console.warn(`   ⚠️  Could not post ${what}: ${(error as Error).message}`);
  }
}

/** The reply to discussions whose feedback was changed, with a summary unless it is confidential. */
function addressedReply(agentOutput: string, confidential: boolean): string {
  const summary = confidential
    ? undefined
    : cleanAgentReply(extractAgentSummary(withoutOutcomeBlock(agentOutput)));
  return [
    "✅ Addressed this feedback in the latest commit.",
    ...(summary ? [summary] : []),
    FEEDBACK_REPLY_MARKER,
  ].join("\n\n");
}

/** Reply once per discussion, logging how many replies landed. */
async function postDiscussionReplies(
  client: GitLabReviewsClient,
  mr: { projectId: number; iid: number },
  replies: Array<{ discussionIds: string[]; body: string }>,
): Promise<void> {
  let replied = 0;
  const failures: string[] = [];
  for (const { discussionIds, body } of replies) {
    const result = await client.replyToDiscussions(mr.projectId, mr.iid, discussionIds, body);
    replied += result.replied;
    failures.push(...result.failures);
  }
  console.log(`   Replied to ${replied} discussion(s); left them unresolved.`);
  if (failures.length > 0) {
    console.warn(
      `   ⚠️  Could not reply to ${failures.length} discussion(s): ${failures.join("; ")}`,
    );
  }
}

export async function createGitLabReviewAdapter(
  identity: ChangeRequestIdentity,
  /** Text typed in the dashboard or a Linear agent session, addressed as feedback itself. */
  dashboard?: DashboardFeedbackTrigger,
): Promise<ReviewAdapter> {
  const config = resolveGitLabCodeHostConfig(identity.instanceUrl);
  if (!config.ok) throw new Error(config.message);
  const gitlabClient = new GitLabReviewsClient(config.token, config.instanceUrl, {
    caFile: config.caFile,
    proxy: config.proxy,
  });
  const prNumber = identity.number;
  const prUrl = identity.webUrl;
  console.log("\n📋 Fetching MR details...");
  const gitlabContext = await gitlabClient.getReviewContext(identity.projectPath, prNumber);
  const pr = {
    title: gitlabContext.mergeRequest.title,
    body: gitlabContext.mergeRequest.description,
    state: gitlabContext.mergeRequest.state,
    head: { ref: gitlabContext.mergeRequest.source_branch, sha: gitlabContext.mergeRequest.sha },
  };
  let processedComments: ProcessedReviewComment[] = [];
  let processedConversationComments: ProcessedConversationComment[] = [];
  const stateKey = `gitlab:${identity.instanceUrl}:${gitlabContext.projectPath}`;
  const mr = { projectId: gitlabContext.projectId, iid: prNumber };

  /** Record the notes as handled, so no later run processes them again. */
  const markHandled = (): void => {
    const workerState = new WorkerState();
    try {
      workerState.markCommentsAddressed(
        stateKey,
        "review",
        processedComments.map((comment) => comment.id),
      );
      workerState.markCommentsAddressed(
        stateKey,
        "conversation",
        processedConversationComments.map((comment) => comment.id),
      );
    } finally {
      workerState.close();
    }
  };

  /** Mark the feedback handled first, so a retry posts nothing twice, then answer it. */
  const settle = async (resolution: FeedbackResolution, agentOutput: string): Promise<void> => {
    markHandled();
    const discussionOf = (noteId: number) => gitlabContext.discussionByNoteId[noteId];
    const changedNoteIds = [
      ...processedComments.filter((note) => isChanged(resolution, "review", note.id)),
      ...processedConversationComments.filter((note) =>
        isChanged(resolution, "conversation", note.id),
      ),
    ].map((note) => note.id);
    const changedDiscussions = [...new Set(changedNoteIds.map(discussionOf))].filter(
      (discussionId): discussionId is string => Boolean(discussionId),
    );
    const byDiscussion = new Map<string, FeedbackResult[]>();
    for (const result of resultsToAnswer(resolution)) {
      const discussionId = discussionOf(result.item.sourceId);
      if (!discussionId) continue;
      byDiscussion.set(discussionId, [...(byDiscussion.get(discussionId) ?? []), result]);
    }
    const replies = [...byDiscussion].map(([discussionId, results]) => ({
      discussionIds: [discussionId],
      body: renderReplies(results, resolution.confidential, { inThread: true }),
    }));
    if (changedDiscussions.length > 0) {
      const body = addressedReply(agentOutput, resolution.confidential);
      replies.unshift({ discussionIds: changedDiscussions, body });
    }
    if (replies.length > 0) await postDiscussionReplies(gitlabClient, mr, replies);

    const note = renderUnstructuredReply(resolution);
    if (note) await tryPostNote(gitlabClient, mr, "the answer to the feedback", note);
    if (dashboard) {
      const { outcome, answer } = dashboardOutcome(resolution);
      const body = dashboardFeedbackReply(dashboard, outcome, answer);
      await tryPostNote(gitlabClient, mr, "the dashboard feedback reply", body);
    }
  };
  return {
    change: pr,
    async loadFeedback() {
      const workerState = new WorkerState();
      try {
        processedComments = gitlabContext.feedback.comments.filter(
          (comment) => !workerState.isCommentAddressed(stateKey, "review", comment.id),
        );
        processedConversationComments = (gitlabContext.feedback.conversationComments ?? []).filter(
          (comment) => !workerState.isCommentAddressed(stateKey, "conversation", comment.id),
        );
      } finally {
        workerState.close();
      }

      const remainingIds = new Set([
        ...processedComments.map((comment) => comment.id),
        ...processedConversationComments.map((comment) => comment.id),
      ]);

      const withoutPendingNotes = <T extends { thread?: ThreadMessage[] }>(note: T): T =>
        note.thread
          ? { ...note, thread: note.thread.filter((message) => !remainingIds.has(message.id)) }
          : note;
      processedComments = processedComments.map(withoutPendingNotes);
      processedConversationComments = processedConversationComments.map(withoutPendingNotes);

      console.log(`\n📥 Found ${gitlabContext.noteIds.length} human feedback note(s)`);
      const alreadyAddressed = gitlabContext.noteIds.length - remainingIds.size;
      if (alreadyAddressed > 0) {
        console.log(`   ${alreadyAddressed} already addressed (skipping)`);
      }
      console.log(`   ${remainingIds.size} remaining to address`);
      if (remainingIds.size === 0 && !dashboard) {
        console.log("\n✅ All unresolved GitLab feedback has been addressed already.");
        console.log(`   View MR: ${prUrl}`);
        return null;
      }

      // Not in `processedConversationComments`: that list gets addressed marks.
      const conversationComments = dashboard
        ? [dashboardConversationComment(dashboard), ...processedConversationComments]
        : processedConversationComments;
      const feedback: ProcessedReviewFeedback = {
        ...gitlabContext.feedback,
        // With no pending note, the person who asked is the only reviewer.
        ...(dashboard && remainingIds.size === 0
          ? { reviewer: feedbackCallerLabel(dashboard.actor) }
          : {}),
        comments: processedComments,
        conversationComments: conversationComments.length > 0 ? conversationComments : undefined,
      };
      const requested = dashboard
        ? ` (requested from ${feedbackOriginLabel(dashboard.actor)})`
        : "";

      return {
        feedback,
        stageSummary: `addressing ${remainingIds.size} GitLab feedback note(s) from ${feedback.reviewer}${requested}`,
        stageDetail: {
          provider: "gitlab",
          reviewers: feedback.reviewer,
          reviewComments: processedComments.length,
          conversationComments: processedConversationComments.length,
          // The full request stays on the run record; the MR note never quotes Linear text.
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
    },
    async beforePush() {
      console.log("\n🔒 Revalidating GitLab MR head before push...");
      await gitlabClient.assertHeadSha(
        gitlabContext.projectId,
        prNumber,
        gitlabContext.mergeRequest.sha,
      );
    },
    async acknowledge(output, resolution = unreportedResolution(true)) {
      console.log("\n💬 Replying to GitLab discussions...");
      await settle(resolution, output);
    },
    async reportNoChanges(resolution = unreportedResolution(false)) {
      await settle(resolution, "");
    },
  };
}
