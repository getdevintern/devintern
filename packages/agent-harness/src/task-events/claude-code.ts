/**
 * Task runs of Claude Code with `--output-format stream-json --verbose`.
 *
 * Plain print mode writes only the text of each `result` event, ended with a
 * newline unless it already ends with one; a later result (a background task
 * that finished) follows after one more newline. Error results without text have fixed messages. This decoder
 * reproduces that, and keeps the rate-limit and result events for limit
 * classification. Shapes verified against Claude Code 2.1.351.
 */

import { asArray, asNumber, asObject, asString } from "../json-fields.js";
import type {
  AgentLimitEvent,
  AgentQuotaSnapshot,
  AgentQuotaWindow,
  AgentRunUsage,
  TaskEventDecoder,
  TaskEventOutput,
  TaskEventSupport,
} from "../limit-types.js";
import { ClaudeRunUsage } from "./claude-usage.js";

function secondsToMs(value: unknown): number | undefined {
  const seconds = asNumber(value);
  return seconds !== undefined && seconds > 0 ? seconds * 1000 : undefined;
}

function parseQuotaWindows(info: Record<string, unknown>): Record<string, AgentQuotaWindow> {
  const windows: Record<string, AgentQuotaWindow> = {};
  for (const [name, value] of Object.entries(asObject(info.unifiedWindows) ?? {})) {
    const window = asObject(value);
    if (!window) continue;
    const utilization = asNumber(window.utilization);
    const resetsAtMs = secondsToMs(window.resetsAt);
    const status = asString(window.status);
    windows[name] = {
      ...(utilization === undefined ? {} : { utilization }),
      ...(resetsAtMs === undefined ? {} : { resetsAtMs }),
      ...(status === undefined ? {} : { status }),
    };
  }
  return windows;
}

/** What text-mode Claude Code prints on stdout for a result event, if anything. */
function resultText(line: Record<string, unknown>, errors: readonly string[]): string | undefined {
  const result = asString(line.result);
  if (result !== undefined) return result;
  switch (asString(line.subtype)) {
    case "error_max_turns": {
      const limit = /\((\d+)\)/.exec(errors.join(" "))?.[1];
      return `Error: Reached max turns${limit ? ` (${limit})` : ""}`;
    }
    case "error_max_budget_usd":
      return "Error: Exceeded USD budget";
    case "error_max_structured_output_retries":
      return "Failed to provide valid structured output after maximum retries";
    case "error_during_execution":
      // A startup failure prints its message on stderr only.
      return line.startup_failure_reason === undefined ? "Execution error" : undefined;
    default:
      return undefined;
  }
}

/**
 * The whole message Claude Code prints when it has no usable credentials.
 * Only meaningful as the agent's entire output: agents also quote it.
 */
export const CLAUDE_SIGNED_OUT_MESSAGE = /^(?:Not logged in|Invalid API key) · Please run \/login$/;

/** The text blocks of an assistant message, joined. */
function messageText(content: readonly unknown[]): string {
  return content
    .map((block) => asString(asObject(block)?.text) ?? "")
    .join("")
    .trim();
}

class ClaudeTaskEventDecoder implements TaskEventDecoder {
  private readonly events: AgentLimitEvent[] = [];
  private windows: Record<string, AgentQuotaWindow> = {};
  private observedAtMs: number | undefined;
  private printed = false;
  private worked = false;
  private signInError: string | undefined;
  private readonly runUsage = new ClaudeRunUsage();

  constructor(
    private readonly output: TaskEventOutput,
    private readonly now: () => number,
  ) {}

  event(value: unknown): boolean {
    const line = asObject(value);
    // Every stream-json line names its session. JSON without one is output.
    if (!line || !asString(line.type) || !asString(line.session_id)) return false;
    this.runUsage.event(line);
    if (line.type === "rate_limit_event") this.onRateLimit(asObject(line.rate_limit_info) ?? {});
    else if (line.type === "assistant") this.onAssistant(line);
    else if (line.type === "result") this.onResult(line);
    return true;
  }

  private onRateLimit(info: Record<string, unknown>): void {
    const windows = parseQuotaWindows(info);
    if (Object.keys(windows).length > 0) {
      this.windows = { ...this.windows, ...windows };
      this.observedAtMs = this.now();
    }
    const window = asString(info.rateLimitType);
    const resetsAtMs = secondsToMs(info.resetsAt);
    this.events.push({
      type: "rate-limit",
      status: asString(info.status) ?? "unknown",
      ...(window === undefined ? {} : { window }),
      ...(resetsAtMs === undefined ? {} : { resetsAtMs }),
      ...(info.isUsingOverage === true ? { isUsingOverage: true } : {}),
    });
  }

  private onAssistant(line: Record<string, unknown>): void {
    const message = asObject(line.message) ?? {};
    const content = asArray(message.content);
    if (line.error === "authentication_failed") {
      this.signInError ??= messageText(content) || "authentication_failed";
      return;
    }
    // The CLI's own notices are `<synthetic>` or carry `error`; anything else
    // the model wrote, and any tool call, is work.
    const fromModel = line.error === undefined && message.model !== "<synthetic>";
    if (fromModel || content.some((block) => asObject(block)?.type === "tool_use")) {
      this.worked = true;
    }
  }

  private onResult(line: Record<string, unknown>): void {
    const errors = asArray(line.errors)
      .map((entry) => asString(entry) ?? asString(asObject(entry)?.message))
      .filter((entry): entry is string => Boolean(entry));
    const text = resultText(line, errors);
    if (text !== undefined) {
      const separator = this.printed ? "\n" : "";
      this.output.stdout(`${separator}${text}${text.endsWith("\n") ? "" : "\n"}`);
      this.printed = true;
    }
    if (line.startup_failure_reason !== undefined && errors.length > 0) {
      this.output.stderr(`${errors.join("\n")}\n`);
    }
    if (line.is_error !== true && line.subtype === "success") {
      this.events.push({ type: "turn-succeeded" });
      return;
    }
    const result = asString(line.result)?.trim();
    if (line.is_error === true && result && CLAUDE_SIGNED_OUT_MESSAGE.test(result)) {
      this.signInError ??= result;
    }
    const apiStatus = asNumber(line.api_error_status);
    const code = asString(line.api_error);
    this.events.push({
      type: "turn-failed",
      message: asString(line.result) ?? (errors.join("\n") || (asString(line.subtype) ?? "")),
      ...(apiStatus === undefined ? {} : { apiStatus }),
      ...(code === undefined ? {} : { code }),
    });
  }

  end(): void {}

  signedOut(): string | undefined {
    return this.worked ? undefined : this.signInError;
  }

  limitEvents(): readonly AgentLimitEvent[] {
    return this.events;
  }

  usage(): AgentRunUsage | undefined {
    return this.runUsage.read();
  }

  quota(): AgentQuotaSnapshot | undefined {
    if (Object.keys(this.windows).length === 0) return undefined;
    return {
      ...(this.observedAtMs === undefined ? {} : { observedAtMs: this.observedAtMs }),
      windows: this.windows,
    };
  }
}

export const claudeTaskEvents: TaskEventSupport = {
  source: "stdout",
  withEventArgs(args) {
    if (args.includes("--output-format")) return undefined;
    return ["--output-format", "stream-json", "--verbose", ...args];
  },
  createDecoder: (output, context) => new ClaudeTaskEventDecoder(output, context.now),
};
