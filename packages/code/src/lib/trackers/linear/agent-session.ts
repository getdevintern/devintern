/**
 * Linear Agent Session access for the worker and its task runs. Activities are
 * posted with the OAuth connection of the app the session belongs to, so a
 * setup with only `LINEAR_API_KEY` has no session access at all.
 */

import { resolveLinearAuth } from "@devintern/task-trackers";
import type {
  LinearAgentActivityContent,
  LinearAgentExternalUrl,
  LinearAgentPrompt,
  LinearClientAuth,
} from "@devintern/task-trackers";

import { LinearTaskTrackerClient } from "./linear-task-tracker-client";

/** Longest one session write may hold up a run. */
const POST_TIMEOUT_MS = 8_000;

export interface AgentSessionApi {
  /**
   * Post an activity. Never throws: a failure is logged and the caller carries on.
   *
   * @param timeoutMs - Wait less than the usual limit for Linear to answer
   */
  post(sessionId: string, content: LinearAgentActivityContent, timeoutMs?: number): Promise<void>;
  /** Replace the session's external links. Never throws, like {@link post}. */
  setExternalUrls(sessionId: string, urls: LinearAgentExternalUrl[]): Promise<void>;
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
    | "createAgentActivity"
    | "setAgentSessionExternalUrls"
    | "getAgentSessionPrompts"
    | "isIssueDelegatedToViewer"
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
  const limitMs = deps.timeoutMs ?? POST_TIMEOUT_MS;
  const bestEffort = async (
    what: string,
    write: () => Promise<void>,
    timeoutMs = limitMs,
  ): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        write(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out")), Math.min(timeoutMs, limitMs));
        }),
      ]);
    } catch (error) {
      console.warn(`⚠️  Could not ${what}: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    post: (sessionId, content, timeoutMs) =>
      bestEffort(
        `post a Linear agent ${content.type} activity`,
        () => client.createAgentActivity(sessionId, content),
        timeoutMs,
      ),
    setExternalUrls: (sessionId, urls) =>
      bestEffort("set the Linear agent session links", () =>
        client.setAgentSessionExternalUrls(sessionId, urls),
      ),
    isDelegated: (issueKey) => client.isIssueDelegatedToViewer(issueKey),
    prompts: (sessionId) => client.getAgentSessionPrompts(sessionId),
  };
}
