import type { JiraIssue } from "../../types/jira";
import type { Task } from "../../types/task-tracker";
import { buildPrBody, stackedOnFromDescription } from "./pr-body";
import { parsePrAttribution } from "./shared";
import type { PRInfo, PRResult } from "./shared";

export abstract class PRClient {
  protected token: string;
  protected baseUrl: string;

  /**
   * @param token - Platform API token
   * @param baseUrl - REST API base URL
   */
  constructor(token: string, baseUrl: string) {
    this.token = token;
    this.baseUrl = baseUrl;
  }

  /** Create a pull request on the target platform. */
  abstract createPullRequest(prInfo: PRInfo): Promise<PRResult>;

  /**
   * Build a standard PR title from task metadata.
   *
   * @param taskKey - Task tracker issue key
   * @param taskSummary - Issue summary line
   */
  protected createPRTitle(taskKey: string, taskSummary: string): string {
    return `[${taskKey}] ${taskSummary}`;
  }

  /**
   * Build the structured PR body template from task tracker details.
   *
   * @param task - Source task (JIRA issue or generic Task)
   * @param implementationSummary - Optional agent implementation summary
   */
  protected createPRBody(task: Task | JiraIssue, implementationSummary?: string): string {
    const key = (task as Task).key || (task as JiraIssue).key;
    const summary = (task as Task).summary || (task as JiraIssue).fields?.summary || "Unknown";

    return buildPrBody({
      taskKey: key,
      taskSummary: summary,
      implementationSummary,
      stackedOn: stackedOnFromDescription((task as Task).description),
      attribution: parsePrAttribution(process.env.PR_ATTRIBUTION),
    });
  }
}
