import type { DashboardFeedbackTrigger } from "../review/mention-trigger";
import type { ProcessedReviewFeedback } from "../../types/github-webhooks";

export interface ReviewAdapter {
  change: { title: string; state: string; head: { ref: string; sha: string } };
  gitAuthor?: { name: string; email: string };
  /**
   * Set when the change's head branch lives in another repository (fork PR).
   * The run clones and pushes branches of the base repository by name, so a
   * fork head of the same name must never be checked out or pushed there.
   */
  forkHeadRepo?: string;
  /** Best-effort explanation on the change itself (used when a run is refused). */
  postRefusal?(message: string): Promise<void>;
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
