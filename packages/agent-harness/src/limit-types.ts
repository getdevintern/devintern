/**
 * Types for per-harness usage-limit classification and for running a harness
 * with its typed event output (see `task-events/`).
 */

import type { UsageLimitResult } from "./detect-usage-limit.js";
import type { AgentStreamUsage } from "./types.js";

/** One subscription rate-limit window, as the CLI last reported it. */
export interface AgentQuotaWindow {
  /** Fraction of the window used, 0 to 1 (can exceed 1). */
  utilization?: number;
  /** When the window resets, epoch ms. */
  resetsAtMs?: number;
  /** The provider's status for the window, e.g. `allowed` or `rejected`. */
  status?: string;
}

/** Account quota a run reported, keyed by the provider's window name (`five_hour`). */
export interface AgentQuotaSnapshot {
  /** When the provider emitted this snapshot, epoch ms, when known. */
  observedAtMs?: number;
  windows: Readonly<Record<string, AgentQuotaWindow>>;
}

/**
 * What a run's CLI reported about its own model and token use. Fields the CLI
 * did not report are absent: absent is unknown, not zero.
 */
export interface AgentRunUsage {
  /** Model id the CLI says it ran. */
  model?: string;
  /** Token counts in the CLI's own meaning; at least one count is set. */
  tokens?: AgentStreamUsage;
}

/**
 * A typed event that can decide whether a run hit a usage limit. Assistant
 * text and tool output never become one.
 */
export type AgentLimitEvent =
  | {
      type: "rate-limit";
      /** `allowed`, `allowed_warning` or `rejected`. */
      status: string;
      /** The subscription window the status is about (`five_hour`, `seven_day`, ...). */
      window?: string;
      resetsAtMs?: number;
      /** Requests are being paid for with usage credits, past the window. */
      isUsingOverage?: boolean;
    }
  | { type: "turn-succeeded" }
  | {
      type: "turn-failed";
      /** The CLI's own error message. */
      message: string;
      /** HTTP status of the failed model request, when reported. */
      apiStatus?: number;
      /** The CLI's error code, e.g. `usage_limit_reached`, when reported. */
      code?: string;
    };

/** What a run with typed event output produced besides its plain text. */
export interface AgentTaskEvents {
  events: readonly AgentLimitEvent[];
  /** End of what the CLI itself wrote to stdout outside the event stream. */
  rawStdout: string;
  /** End of what the CLI itself wrote to stderr, without the rendered transcript. */
  rawStderr: string;
  /**
   * The CLI's message when it could not authenticate before the agent did any
   * work. See {@link TaskEventDecoder.signedOut}.
   */
  signedOut?: string;
}

/** A finished agent process, as given to {@link AgentHarness.classifyLimit}. */
export interface HarnessLimitExit {
  /** Exit code, or null when the process was killed by a signal. */
  exitCode: number | null;
  /** Captured plain-text stdout. */
  stdout: string;
  /** Captured plain-text stderr. */
  stderr: string;
  /**
   * Present when the run used the harness's event output and the CLI emitted
   * events. Absent for plain-text runs, including a CLI that printed none.
   */
  events?: AgentTaskEvents;
  /** Whether stdout is a complete result; see `classifyUsageLimitAtExit`. */
  isComplete?: (stdout: string) => boolean;
}

/** Decides whether a finished process hit a usage limit. */
export type ClassifyLimit = (exit: HarnessLimitExit) => UsageLimitResult;

/** Where a decoder writes the plain text it rebuilds from events. */
export interface TaskEventOutput {
  stdout(text: string): void;
  stderr(text: string): void;
}

/** What a decoder or observer knows about the run it reads. */
export interface TaskEventContext {
  args: readonly string[];
  cwd: string;
  /** Environment the CLI runs with. */
  env: Readonly<Record<string, string | undefined>>;
  now(): number;
}

/** Turns one parsed event into plain text and limit events. */
export interface TaskEventDecoder {
  /**
   * Handle one stdout line that parsed as JSON.
   *
   * @returns False when the value is not one of this CLI's events, so the line
   *   is passed through as plain output.
   */
  event(value: unknown): boolean;
  /** Called once, after the last line. */
  end(): void;
  limitEvents(): readonly AgentLimitEvent[];
  quota(): AgentQuotaSnapshot | undefined;
  /** Model and tokens reported so far; undefined when the CLI reported neither. */
  usage(): AgentRunUsage | undefined;
  /**
   * The sign-in error of a run whose agent did no work at all, for CLIs whose
   * events mark it. Undefined once the agent wrote a reply or used a tool.
   */
  signedOut?(): string | undefined;
}

/** What a CLI's own session log says about one finished run. */
export interface SessionLogResult {
  /** Empty when the log does not say how the run ended. */
  events: readonly AgentLimitEvent[];
  quota?: AgentQuotaSnapshot;
  usage?: AgentRunUsage;
}

/** Follows a run whose typed events are in a file the CLI writes. */
export interface SessionLogObserver {
  /** A stderr chunk of the running process, unmodified. */
  stderr(text: string): void;
  /** The session id, when the CLI's event stream names it instead of stderr. */
  session?(id: string): void;
  /**
   * Read what the log holds now; undefined when it says nothing usable. The
   * result is final once the process has closed.
   */
  read(): SessionLogResult | undefined;
}

/** How a harness gets typed events for a task run. */
export type TaskEventSupport = StdoutTaskEventSupport | SessionLogTaskEventSupport;

/** Events are read from the session log; the CLI's argv and output are untouched. */
export interface SessionLogTaskEventSupport {
  source: "session-log";
  createObserver(context: TaskEventContext): SessionLogObserver;
}

/** Events replace the CLI's stdout and are decoded back into plain text. */
export interface StdoutTaskEventSupport {
  source: "stdout";
  /**
   * The argv that makes the CLI emit events, or undefined when this invocation
   * should stay as it is (it already picks an output format).
   */
  withEventArgs(args: readonly string[]): string[] | undefined;
  createDecoder(output: TaskEventOutput, context: TaskEventContext): TaskEventDecoder;
}
