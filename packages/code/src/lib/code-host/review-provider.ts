import type { DashboardFeedbackTrigger } from "../review/mention-trigger";
import type { ProcessedReviewFeedback } from "../../types/github-webhooks";

export interface ReviewAdapter {
  change: { title: string; state: string; head: { ref: string; sha: string } };
  gitAuthor?: { name: string; email: string };
  loadFeedback(): Promise<{
    feedback: ProcessedReviewFeedback;
    stageSummary: string;
    stageDetail: Record<string, unknown>;
    /** Set when the run addresses feedback typed in the dashboard (recorded as run lineage). */
    dashboardRequest?: DashboardFeedbackTrigger;
  } | null>;
  beforePush(): Promise<void>;
  acknowledge(agentOutput: string): Promise<void>;
  /** The agent changed nothing; tell whoever asked (dashboard requests only). */
  reportNoChanges?(): Promise<void>;
}
