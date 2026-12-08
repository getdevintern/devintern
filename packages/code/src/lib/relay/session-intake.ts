/**
 * The first contact with a Linear agent session: record it, then greet it,
 * ask for a delegation, or say why no source can take it.
 */

import type { AgentSessionApi } from "../trackers/linear/agent-session";
import type { RelayEnvelope } from "./acquirer";
import { connectSession } from "./delegation-types";
import type { DelegationHandlerOptions } from "./delegation-types";
import { createSessionActivities } from "./session-activities";

/** Leaves room to post within the 10 seconds Linear allows for a first activity. */
const DELEGATE_CHECK_TIMEOUT_MS = 4_000;

class DelegateCheckTimeout extends Error {}

/** `api` with a delegate check that gives up after `timeoutMs`. */
function withBoundedCheck(api: AgentSessionApi, timeoutMs: number): AgentSessionApi {
  return {
    ...api,
    isDelegated: async (issueKey) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          api.isDelegated(issueKey),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new DelegateCheckTimeout("timed out")), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function createSessionIntake(options: DelegationHandlerOptions) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const { answer, progress, closeReplaced } = createSessionActivities(store);
  const checkTimeoutMs = options.delegateCheckTimeoutMs ?? DELEGATE_CHECK_TIMEOUT_MS;
  const checking = `Received by DevIntern on ${options.workerLabel}; checking this issue.`;

  /**
   * Say whether the session leads to work. A mention opens a session too, and
   * only a delegated issue is implemented.
   *
   * @returns Whether to go on with the session
   */
  const greet = async (api: AgentSessionApi, sessionId: string, taskKey: string) => {
    const delegated = await api.isDelegated(taskKey);
    const session = store.get(sessionId);
    if (session?.status !== "pending") return false;
    if (!delegated) {
      await answer(
        api,
        sessionId,
        "elicitation",
        "DevIntern only starts work on issues delegated to it. Delegate this issue to have it " +
          "implemented.",
      );
      return false;
    }
    // Any other note means the session has already heard how the work stands.
    if (!session.note || session.note === checking) {
      const body = `Picked up by DevIntern on ${options.workerLabel}; starting shortly.`;
      await progress(api, sessionId, body);
    }
    return true;
  };

  /** No single source owns the delegation: say why, in the log and the session. */
  const refuseUnowned = async (envelope: RelayEnvelope, task: string, sessionId: string) => {
    const matches = options.sources(envelope.team);
    if (matches.length < 2) {
      console.warn(
        `⚠️  [relay] ignoring delegation of ${task}: no Linear OAuth connection for it. ` +
          "Run `devintern worker connect linear`.",
      );
      return;
    }
    const why =
      "several Linear teams are configured and the event names none of them. " +
      "Run `devintern worker connect linear --team <name>`.";
    console.warn(`⚠️  [relay] ignoring delegation of ${task}: ${why}`);
    const api = matches.map((source) => source.api()).find((candidate) => candidate !== null);
    const replaced = api && store.open(sessionId, task, "", now());
    if (!api || !replaced) return;
    await answer(api, sessionId, "error", `DevIntern cannot start ${task}: ${why}`);
    await closeReplaced(api, replaced);
  };

  /** Record the session and post its first activity. Never rejects. */
  const acknowledgeDelegation = async (envelope: RelayEnvelope): Promise<void> => {
    const { task, agentSession } = envelope.ref;
    if (envelope.source !== "linear" || !task || !agentSession) return;
    try {
      const connection = connectSession(options, envelope.team);
      if (!connection) return await refuseUnowned(envelope, task, agentSession);
      const replaced = store.open(agentSession, task, connection.source.team, now());
      if (!replaced) return;
      // A failed delegate check is retried by `delegateTask`, which greets then.
      const api = withBoundedCheck(connection.api, checkTimeoutMs);
      await greet(api, agentSession, task).catch(async (error: unknown) => {
        console.warn(`⚠️  [relay] could not check the delegate of ${task}: ${String(error)}`);
        if (!(error instanceof DelegateCheckTimeout)) return;
        if (store.get(agentSession)?.status !== "pending") return;
        await progress(connection.api, agentSession, checking);
      });
      await closeReplaced(connection.api, replaced);
    } catch (error) {
      console.warn(
        `⚠️  [relay] could not acknowledge delegation of ${task}: ${(error as Error).message}`,
      );
    }
  };

  return { greet, acknowledgeDelegation };
}
