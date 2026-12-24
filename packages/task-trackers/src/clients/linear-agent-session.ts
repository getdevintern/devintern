/**
 * Linear Agent Session GraphQL, used by `LinearClient`.
 *
 * https://linear.app/developers/agent-interaction
 */

/**
 * Content of an activity an agent posts into its session. `action` activities
 * have their own fields; the other types carry a markdown `body`.
 */
export type LinearAgentActivityContent =
  | { type: "thought" | "response" | "error" | "elicitation"; body: string }
  | {
      type: "action";
      action: string;
      parameter: string;
      result?: string;
      /** Replaced by the session's next activity. */
      ephemeral?: boolean;
    };

/** A message a user wrote into an Agent Session. */
export interface LinearAgentPrompt {
  id: string;
  body: string;
  createdAt: string;
  /** `stop` when the user asked the agent to stop. */
  signal?: string;
  /** Display name of the user who wrote it. */
  author?: string;
}

type LinearRequest = <T>(query: string, variables?: Record<string, unknown>) => Promise<T>;

export async function createLinearAgentActivity(
  request: LinearRequest,
  agentSessionId: string,
  activity: LinearAgentActivityContent,
): Promise<void> {
  // `ephemeral` belongs to the activity input, not to its content.
  const { ephemeral, ...content }: Record<string, unknown> & { ephemeral?: boolean } = activity;
  const data = await request<{ agentActivityCreate: { success: boolean } }>(
    `mutation AgentActivityCreate($input: AgentActivityCreateInput!) {
      agentActivityCreate(input: $input) { success }
    }`,
    { input: { agentSessionId, content, ...(ephemeral ? { ephemeral } : {}) } },
  );
  if (!data.agentActivityCreate.success) {
    throw new Error("Linear agent activity creation did not succeed");
  }
}

/** A link Linear shows on the session, e.g. the pull request. */
export interface LinearAgentExternalUrl {
  label: string;
  url: string;
}

/** Replaces the session's whole list of external links. */
export async function setLinearAgentSessionExternalUrls(
  request: LinearRequest,
  agentSessionId: string,
  externalUrls: LinearAgentExternalUrl[],
): Promise<void> {
  const data = await request<{ agentSessionUpdate: { success: boolean } }>(
    `mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) {
      agentSessionUpdate(id: $id, input: $input) { success }
    }`,
    { id: agentSessionId, input: { externalUrls } },
  );
  if (!data.agentSessionUpdate.success) {
    throw new Error("Linear agent session update did not succeed");
  }
}

/** One step of the checklist Linear shows on a session. */
export interface LinearAgentPlanStep {
  content: string;
  status: "pending" | "inProgress" | "completed" | "canceled";
}

/** Replaces the session's whole plan. A technology preview in Linear's API. */
export async function setLinearAgentSessionPlan(
  request: LinearRequest,
  agentSessionId: string,
  plan: LinearAgentPlanStep[],
): Promise<void> {
  const data = await request<{ agentSessionUpdate: { success: boolean } }>(
    `mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) {
      agentSessionUpdate(id: $id, input: $input) { success }
    }`,
    { id: agentSessionId, input: { plan } },
  );
  if (!data.agentSessionUpdate.success) {
    throw new Error("Linear agent session update did not succeed");
  }
}

/** Whether the issue's delegate is the token's own (app) user. */
export async function isLinearIssueDelegatedToViewer(
  request: LinearRequest,
  issueId: string,
): Promise<boolean> {
  const data = await request<{
    viewer: { id: string };
    issue: { delegate: { id: string } | null };
  }>(
    `query IssueDelegate($id: String!) {
      viewer { id }
      issue(id: $id) { delegate { id } }
    }`,
    { id: issueId },
  );
  return data.issue.delegate?.id === data.viewer.id;
}

export async function listLinearAgentPrompts(
  request: LinearRequest,
  agentSessionId: string,
): Promise<LinearAgentPrompt[]> {
  const data = await request<{
    agentSession: {
      activities: {
        nodes: Array<{
          id: string;
          createdAt: string;
          signal: string | null;
          user: { name: string } | null;
          content: { __typename: string; body?: string };
        }>;
      };
    };
  }>(
    `query AgentSessionPrompts($id: String!) {
      agentSession(id: $id) {
        activities(first: 50) {
          nodes {
            id createdAt signal
            user { name }
            content { __typename ... on AgentActivityPromptContent { body } }
          }
        }
      }
    }`,
    { id: agentSessionId },
  );
  return data.agentSession.activities.nodes
    .filter((node) => node.content.__typename === "AgentActivityPromptContent")
    .map((node) => ({
      id: node.id,
      body: node.content.body ?? "",
      createdAt: node.createdAt,
      ...(node.signal ? { signal: node.signal } : {}),
      ...(node.user ? { author: node.user.name } : {}),
    }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
