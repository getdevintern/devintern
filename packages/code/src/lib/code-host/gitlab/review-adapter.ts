import type { ChangeRequestIdentity } from "../index";
import type { ReviewAdapter } from "../review-provider";
import { WorkerState } from "../../state/worker-state";
import type {
  ProcessedReviewComment,
  ProcessedReviewFeedback,
  ProcessedConversationComment,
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
import type { DashboardFeedbackOutcome } from "../../review/dashboard-feedback";
import type { DashboardFeedbackTrigger } from "../../review/mention-trigger";

/** Leave the worker's note on the MR for a request that has no GitLab note of its own. */
async function postDashboardNote(
  client: GitLabReviewsClient,
  mr: { projectId: number; iid: number },
  request: DashboardFeedbackTrigger,
  outcome: DashboardFeedbackOutcome,
): Promise<void> {
  try {
    await client.postMergeRequestNote(
      mr.projectId,
      mr.iid,
      dashboardFeedbackReply(request, outcome),
    );
  } catch (error) {
    // The change is already pushed; a missing note must not fail the run.
    console.warn(`   ⚠️  Could not post the dashboard feedback reply: ${(error as Error).message}`);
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
    state: gitlabContext.mergeRequest.state,
    head: { ref: gitlabContext.mergeRequest.source_branch, sha: gitlabContext.mergeRequest.sha },
  };
  let processedComments: ProcessedReviewComment[] = [];
  let processedConversationComments: ProcessedConversationComment[] = [];
  let gitlabDiscussionIds: string[] = [];
  const replyNote = async (outcome: DashboardFeedbackOutcome) => {
    if (!dashboard) return;
    const mr = { projectId: gitlabContext.projectId, iid: prNumber };
    await postDashboardNote(gitlabClient, mr, dashboard, outcome);
  };
  return {
    change: pr,
    async loadFeedback() {
      const stateKey = `gitlab:${identity.instanceUrl}:${gitlabContext.projectPath}`;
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
      gitlabDiscussionIds = [
        ...new Set(
          [...remainingIds]
            .map((noteId) => gitlabContext?.discussionByNoteId[noteId])
            .filter((discussionId): discussionId is string => Boolean(discussionId)),
        ),
      ];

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
    async acknowledge(output) {
      console.log("\n💬 Replying to GitLab discussions...");
      const summary = extractAgentSummary(output);
      const replies = await gitlabClient.replyToDiscussions(
        gitlabContext.projectId,
        prNumber,
        gitlabDiscussionIds,
        `✅ Addressed this feedback in the latest commit.\n\n${summary}`,
      );
      const stateKey = `gitlab:${identity.instanceUrl}:${gitlabContext.projectPath}`;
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
      console.log(`   Replied to ${replies.replied} discussion(s); left them unresolved.`);
      if (replies.failures.length > 0) {
        console.warn(
          `   ⚠️  Could not reply to ${replies.failures.length} discussion(s): ${replies.failures.join("; ")}`,
        );
      }
      await replyNote("addressed");
    },
    ...(dashboard ? { reportNoChanges: () => replyNote("no_changes") } : {}),
  };
}
