/**
 * Who changed an issue's text and when: the body's last edit plus the label and
 * title events of its timeline, read through GitHub's GraphQL API (REST has no
 * body edit time).
 */

export interface GitHubIssueTextHistory {
  /** When the body was last edited, or `null` when it never was. */
  bodyEditedAt: string | null;
  /** Label applications, oldest first; `actor` is `null` for a deleted account. */
  labeled: Array<{ label: string; actor: string | null; at: string }>;
  /** Title changes, oldest first; `actor` is `null` for a deleted account. */
  renamed: Array<{ actor: string | null; at: string }>;
}

export const ISSUE_TEXT_HISTORY_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      lastEditedAt
      timelineItems(last: 100, itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT]) {
        nodes {
          __typename
          ... on LabeledEvent { createdAt label { name } actor { __typename login } }
          ... on RenamedTitleEvent { createdAt actor { __typename login } }
        }
      }
    }
  }
}`;

interface TimelineNode {
  __typename?: string;
  createdAt?: string;
  label?: { name?: string } | null;
  actor?: { __typename?: string; login?: string } | null;
}

export interface GitHubIssueTextHistoryResponse {
  data?: {
    repository?: {
      issue?: {
        lastEditedAt?: string | null;
        timelineItems?: { nodes?: Array<TimelineNode | null> };
      } | null;
    } | null;
  };
  errors?: Array<{ message?: string }>;
}

/** GraphQL names bots without the `[bot]` suffix REST uses. */
function actorLogin(actor: TimelineNode["actor"]): string | null {
  if (!actor?.login) return null;
  return actor.__typename === "Bot" ? `${actor.login}[bot]` : actor.login;
}

/**
 * @throws When the response carries errors or lacks the issue, so a partial
 *   answer is never read as "nothing changed".
 */
export function parseIssueTextHistory(
  response: GitHubIssueTextHistoryResponse,
): GitHubIssueTextHistory {
  const issue = response.data?.repository?.issue;
  const nodes = issue?.timelineItems?.nodes;
  if (response.errors?.length || !issue || !nodes || issue.lastEditedAt === undefined) {
    const detail = response.errors?.map((error) => error.message).join("; ") || "no issue returned";
    throw new Error(`GitHub GraphQL error reading the issue history: ${detail}`);
  }
  const history: GitHubIssueTextHistory = {
    bodyEditedAt: issue.lastEditedAt,
    labeled: [],
    renamed: [],
  };
  for (const node of nodes) {
    if (!node?.createdAt) continue;
    if (node.__typename === "LabeledEvent" && node.label?.name) {
      history.labeled.push({
        label: node.label.name,
        actor: actorLogin(node.actor),
        at: node.createdAt,
      });
    } else if (node.__typename === "RenamedTitleEvent") {
      history.renamed.push({ actor: actorLogin(node.actor), at: node.createdAt });
    }
  }
  return history;
}
