/**
 * Linear Agent Session access for the worker and its task runs. Activities are
 * posted with the OAuth connection of the app the session belongs to, so a
 * setup with only `LINEAR_API_KEY` has no session access at all.
 */

import { resolveLinearAuth } from "@devintern/task-trackers";
import type {
  LinearAgentActivityContent,
  LinearAgentPrompt,
  LinearClientAuth,
} from "@devintern/task-trackers";

import { LinearTaskTrackerClient } from "./linear-task-tracker-client";

/** Longest one activity post may hold up a run. */
const POST_TIMEOUT_MS = 8_000;

export interface AgentSessionApi {
  /** Post an activity. Never throws: a failure is logged and the caller carries on. */
  post(sessionId: string, content: LinearAgentActivityContent): Promise<void>;
  /** Whether the issue is delegated to this app. */
  isDelegated(issueKey: string): Promise<boolean>;
  /** The session's user messages, oldest first. */
  prompts(sessionId: string): Promise<LinearAgentPrompt[]>;
}

export interface AgentSessionApiDeps {
  /** Injected for tests. */
  createClient?: (
    auth: LinearClientAuth,
  ) => Pick<
    LinearTaskTrackerClient,
    "createAgentActivity" | "getAgentSessionPrompts" | "isIssueDelegatedToViewer"
  >;
  timeoutMs?: number;
}

/**
 * Session access for an environment (`DEVINTERN_WORKSPACE_DIR` /
 * `DEVINTERN_WORKSPACE_TEAM` pick the connection), or `null` without an OAuth
 * connection.
 */
export function createAgentSessionApi(
  env: Record<string, string | undefined>,
  deps: AgentSessionApiDeps = {},
): AgentSessionApi | null {
  const auth = resolveLinearAuth(env);
  if (auth?.kind !== "oauth") return null;
  const client = (deps.createClient ?? ((a) => new LinearTaskTrackerClient(a)))(auth.clientAuth);
  return {
    async post(sessionId, content) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          client.createAgentActivity(sessionId, content),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("timed out")),
              deps.timeoutMs ?? POST_TIMEOUT_MS,
            );
          }),
        ]);
      } catch (error) {
        console.warn(
          `⚠️  Could not post a Linear agent ${content.type} activity: ${(error as Error).message}`,
        );
      } finally {
        clearTimeout(timer);
      }
    },
    isDelegated: (issueKey) => client.isIssueDelegatedToViewer(issueKey),
    prompts: (sessionId) => client.getAgentSessionPrompts(sessionId),
  };
}
