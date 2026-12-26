/**
 * Tracks the agent CLI's own session across an implementation session: which
 * id it ran under (recorded so a retry of a deferred run can continue it),
 * and the fallback to a fresh session when a recorded one is gone.
 */

import { ProviderBlockedError } from "@devintern/agent-harness";
import type { AgentHarness, AgentRunOptions } from "@devintern/agent-harness";
import { recordRunStage } from "../state/run-recorder";
import { sessionDirectory } from "../state/agent-session-record";
import type { RecordedAgentSession } from "../state/agent-session-record";
import type { AgentProcessExit } from "./agent-process";
import { defersTaskRun } from "./provider-block";

/** A recorded session to continue, and the prompt to continue it with. */
export interface SessionResumeRequest {
  id: string;
  prompt: string;
}

/** The CLI has no session under the id a run tried to resume. */
class AgentSessionMissingError extends Error {
  constructor(readonly sessionId: string) {
    super(`agent session ${sessionId} could not be resumed`);
  }
}

/** Session id bookkeeping for one agent process. */
export class AgentSessionTracker {
  private id: string | undefined;

  constructor(
    private readonly harness: AgentHarness,
    private readonly resumeId?: string,
  ) {
    this.id = resumeId ?? harness.sessionResume?.createSessionId?.();
  }

  /** Session options for the process's harness invocation. */
  runOptions(): Pick<AgentRunOptions, "resumeSessionId" | "newSessionId"> {
    if (this.resumeId !== undefined) return { resumeSessionId: this.resumeId };
    return this.id === undefined ? {} : { newSessionId: this.id };
  }

  /**
   * Take in how the process ended. Call before the exit is classified, so a
   * missing session is not mistaken for an agent or startup failure.
   *
   * @throws {AgentSessionMissingError} when this was a resume and the CLI has no such session
   */
  observe(exit: AgentProcessExit): void {
    if (exit.kind === "spawn_error") return;
    const resume = this.harness.sessionResume;
    if (!resume) return;
    if (
      this.resumeId !== undefined &&
      exit.kind === "exited" &&
      exit.code !== 0 &&
      resume.isSessionMissing(exit, this.resumeId)
    ) {
      throw new AgentSessionMissingError(this.resumeId);
    }
    this.id = resume.readSessionId?.(exit) ?? this.id;
  }

  /** The session this process ran in, when its id is known. */
  session(): RecordedAgentSession | undefined {
    if (!this.harness.sessionResume || this.id === undefined) return undefined;
    return { id: this.id, harness: this.harness.name, cwd: sessionDirectory(process.cwd()) };
  }
}

/**
 * Run an implementation session, continuing `resume` when the harness can.
 * A session the CLI no longer has is replaced by a fresh one with the normal
 * task prompt. A usage limit or provider network block that defers the run is
 * recorded as a deferred `implementation` stage carrying the session, for the
 * retry to pick up.
 *
 * @param input.run - Runs one agent session; `promptOverride` is set only for a resume
 * @param input.startedAt - Epoch ms when the implementation started
 * @returns The session's result and the agent session it ran in, when known
 */
export async function runResumableSession<Result>(input: {
  harness: AgentHarness;
  resume: SessionResumeRequest | undefined;
  startedAt: number;
  run: (tracker: AgentSessionTracker, promptOverride: string | undefined) => Promise<Result>;
}): Promise<{ result: Result; session: RecordedAgentSession | undefined }> {
  const { harness } = input;
  const attempt = async (resume: SessionResumeRequest | undefined) => {
    const tracker = new AgentSessionTracker(harness, resume?.id);
    try {
      const result = await input.run(tracker, resume?.prompt);
      return { result, session: tracker.session() };
    } catch (error) {
      const session = defersTaskRun(error) ? tracker.session() : undefined;
      if (session) {
        const cause =
          error instanceof ProviderBlockedError ? "a provider network block" : "a usage limit";
        recordRunStage("implementation", {
          startedAt: input.startedAt,
          status: "deferred",
          summary: `interrupted by ${cause} with ${harness.displayName}`,
          detail: {
            harness: harness.displayName,
            durationMs: Date.now() - input.startedAt,
            session,
          },
        });
      }
      throw error;
    }
  };

  if (input.resume && harness.sessionResume) {
    console.log(`\n⏯️  Resuming ${harness.displayName} session ${input.resume.id}`);
    try {
      return await attempt(input.resume);
    } catch (error) {
      if (!(error instanceof AgentSessionMissingError)) throw error;
      console.warn(
        `⚠️  ${harness.displayName} no longer has session ${error.sessionId}; starting a fresh session`,
      );
    }
  }
  return attempt(undefined);
}
