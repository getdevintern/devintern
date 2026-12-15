/**
 * Linear Agent API state of the fake Linear server (`fake-linear.ts`): the app
 * user, issue delegates, session activities, plans, external URLs, and the
 * prompts a user wrote into a session.
 *
 * The product calls `AgentActivityCreate`, `AgentSessionUpdate` (plan or
 * external URLs), `IssueDelegate`, and `AgentSessionPrompts`. Everything is
 * recorded in the order received, with the receipt time, so a test can assert
 * what a session was told and in which order.
 */

/** Content of one activity, as the worker posted it (never credentials). */
export interface FakeAgentActivity {
  sessionId: string;
  /** Activity `content` exactly as received (`type`, `body`, `action`, ...). */
  content: Record<string, unknown>;
  ephemeral: boolean;
  /** Wall-clock receipt time (epoch ms). */
  receivedAt: number;
}

export interface FakeAgentPlanUpdate {
  sessionId: string;
  plan: Array<{ content: string; status: string }>;
  receivedAt: number;
}

export interface FakeAgentUrlsUpdate {
  sessionId: string;
  urls: Array<{ label: string; url: string }>;
  receivedAt: number;
}

/** A message a user wrote into a session, as Linear lists it. */
export interface FakeAgentPromptInput {
  body: string;
  /** `stop` when the user asked the agent to stop. */
  signal?: string;
  author?: string;
  /** Defaults to the current time. */
  createdAt?: string;
}

interface FakeAgentPrompt extends FakeAgentPromptInput {
  id: string;
  createdAt: string;
}

/** `data` for a GraphQL answer, or why the request is invalid. */
export type FakeAgentAnswer = { data: Record<string, unknown> } | { error: string };

/** The app user the OAuth token acts as, and every agent write it made. */
export class FakeLinearAgentSessions {
  /** Linear user id of the app (`viewer { id }`). */
  readonly viewerId = "fake-app-user";
  readonly activityLog: FakeAgentActivity[] = [];
  readonly planUpdates: FakeAgentPlanUpdate[] = [];
  readonly urlUpdates: FakeAgentUrlsUpdate[] = [];

  private readonly delegates = new Map<string, string>();
  private readonly prompts = new Map<string, FakeAgentPrompt[]>();
  private nextPromptId = 1;

  /** Delegate an issue (by its id) to the app, as a user does in Linear. */
  delegateToApp(issueId: string): void {
    this.delegates.set(issueId, this.viewerId);
  }

  /** Append a user message to a session; returns its activity id. */
  addPrompt(sessionId: string, input: FakeAgentPromptInput): string {
    const id = `prompt-${this.nextPromptId++}`;
    const list = this.prompts.get(sessionId) ?? [];
    list.push({ ...input, id, createdAt: input.createdAt ?? new Date().toISOString() });
    this.prompts.set(sessionId, list);
    return id;
  }

  /** Activities posted into a session, oldest first. */
  activities(sessionId: string): FakeAgentActivity[] {
    return this.activityLog.filter((activity) => activity.sessionId === sessionId);
  }

  /** `content.type` of every activity of a session, oldest first. */
  activityTypes(sessionId: string): string[] {
    return this.activities(sessionId).map((activity) => String(activity.content.type));
  }

  /** The last plan written to a session, or undefined before any. */
  lastPlan(sessionId: string): FakeAgentPlanUpdate["plan"] | undefined {
    return this.planUpdates.filter((update) => update.sessionId === sessionId).at(-1)?.plan;
  }

  /** The external URLs the session currently has (the last update replaces all). */
  externalUrls(sessionId: string): FakeAgentUrlsUpdate["urls"] {
    return this.urlUpdates.filter((update) => update.sessionId === sessionId).at(-1)?.urls ?? [];
  }

  /**
   * Answer one agent operation, or return undefined for any other.
   *
   * @param issueIdOf - Resolves an issue id or identifier to the issue's id
   */
  answer(
    operation: string | undefined,
    variables: Record<string, unknown>,
    issueIdOf: (value: string) => string | undefined,
  ): FakeAgentAnswer | undefined {
    switch (operation) {
      case "Viewer": // `connect linear` reads the app user and its organization
        return {
          data: {
            viewer: { id: this.viewerId, organization: { id: "e2e-org", name: "E2E Org" } },
          },
        };
      case "AgentActivityCreate":
        return this.activityCreate(variables);
      case "AgentSessionUpdate":
        return this.sessionUpdate(variables);
      case "IssueDelegate":
        return this.issueDelegate(variables, issueIdOf);
      case "AgentSessionPrompts":
        return this.sessionPrompts(variables);
      default:
        return undefined;
    }
  }

  private activityCreate(variables: Record<string, unknown>): FakeAgentAnswer {
    const input = record(variables.input);
    const content = record(input?.content);
    if (typeof input?.agentSessionId !== "string" || !content || typeof content.type !== "string") {
      return {
        error: "AgentActivityCreate requires `input.agentSessionId` and `input.content.type`",
      };
    }
    this.activityLog.push({
      sessionId: input.agentSessionId,
      content,
      ephemeral: input.ephemeral === true,
      receivedAt: Date.now(),
    });
    return { data: { agentActivityCreate: { success: true } } };
  }

  private sessionUpdate(variables: Record<string, unknown>): FakeAgentAnswer {
    const input = record(variables.input);
    const id = variables.id;
    if (typeof id !== "string" || !input) {
      return { error: "AgentSessionUpdate requires string `id` and an `input` object" };
    }
    if (Array.isArray(input.plan)) {
      this.planUpdates.push({
        sessionId: id,
        plan: input.plan as FakeAgentPlanUpdate["plan"],
        receivedAt: Date.now(),
      });
    } else if (Array.isArray(input.externalUrls)) {
      this.urlUpdates.push({
        sessionId: id,
        urls: input.externalUrls as FakeAgentUrlsUpdate["urls"],
        receivedAt: Date.now(),
      });
    } else {
      return { error: "AgentSessionUpdate: expected `input.plan` or `input.externalUrls`" };
    }
    return { data: { agentSessionUpdate: { success: true } } };
  }

  private issueDelegate(
    variables: Record<string, unknown>,
    issueIdOf: (value: string) => string | undefined,
  ): FakeAgentAnswer {
    const id = typeof variables.id === "string" ? issueIdOf(variables.id) : undefined;
    if (!id) return { error: `IssueDelegate: unknown issue "${String(variables.id)}"` };
    const delegate = this.delegates.get(id);
    return {
      data: {
        viewer: { id: this.viewerId },
        issue: { delegate: delegate ? { id: delegate } : null },
      },
    };
  }

  private sessionPrompts(variables: Record<string, unknown>): FakeAgentAnswer {
    if (typeof variables.id !== "string") return { error: "AgentSessionPrompts requires `id`" };
    const nodes = (this.prompts.get(variables.id) ?? []).map((prompt) => ({
      id: prompt.id,
      createdAt: prompt.createdAt,
      signal: prompt.signal ?? null,
      user: prompt.author ? { name: prompt.author } : { name: "E2E Linear User" },
      content: { __typename: "AgentActivityPromptContent", body: prompt.body },
    }));
    return { data: { agentSession: { activities: { nodes } } } };
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
