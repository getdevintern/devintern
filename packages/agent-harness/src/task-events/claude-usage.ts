/** Model and token counts of one Claude Code run, read from its stream-json events. */

import { asObject, asString } from "../json-fields.js";
import type { AgentRunUsage } from "../limit-types.js";
import { parseClaudeUsage } from "../stream-parsers/claude-stream-json.js";
import type { AgentStreamUsage } from "../types.js";

function addTokens(sum: AgentStreamUsage, next: AgentStreamUsage): AgentStreamUsage {
  const add = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined ? b : a + (b ?? 0);
  return {
    inputTokens: add(sum.inputTokens, next.inputTokens),
    outputTokens: add(sum.outputTokens, next.outputTokens),
    cachedInputTokens: add(sum.cachedInputTokens, next.cachedInputTokens),
    cacheWriteTokens: add(sum.cacheWriteTokens, next.cacheWriteTokens),
    reasoningTokens: add(sum.reasoningTokens, next.reasoningTokens),
  };
}

/** The counts that were reported, or undefined when there are none. */
function reported(tokens: AgentStreamUsage): AgentStreamUsage | undefined {
  const entries = Object.entries(tokens).filter(([, count]) => count !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Collects a run's usage.
 *
 * Each `result` event counts only its own turn of the main agent loop, and a
 * run can print several, so they are added up. The `modelUsage` totals are not
 * used: in a resumed session they include what earlier runs spent.
 *
 * A turn that was stopped prints no result. Its assistant messages still carry
 * input and cache counts, which are added to the results of earlier turns; their
 * output count is a placeholder from before the reply was written, so it is
 * left out.
 */
export class ClaudeRunUsage {
  private model: string | undefined;
  private results: AgentStreamUsage | undefined;
  /** Replies since the last result, by message id: the messages of one reply repeat its usage. */
  private readonly messages = new Map<string, AgentStreamUsage>();

  event(line: Record<string, unknown>): void {
    if (line.type === "system" && line.subtype === "init") {
      this.model ??= asString(line.model) || undefined;
    } else if (line.type === "assistant") {
      this.onAssistant(line);
    } else if (line.type === "result") {
      const usage = parseClaudeUsage(line.usage);
      if (usage) {
        this.results = addTokens(this.results ?? {}, usage);
        this.messages.clear();
      }
    }
  }

  private onAssistant(line: Record<string, unknown>): void {
    const message = asObject(line.message);
    const model = asString(message?.model);
    // `<synthetic>` marks the CLI's own notices. Subagent replies name their
    // parent tool call; results do not count those either.
    if (!message || model === "<synthetic>" || asString(line.parent_tool_use_id)) return;
    this.model ??= model || undefined;
    const id = asString(message.id);
    const usage = parseClaudeUsage(message.usage);
    if (id && usage) {
      const { inputTokens, cachedInputTokens, cacheWriteTokens } = usage;
      this.messages.set(id, { inputTokens, cachedInputTokens, cacheWriteTokens });
    }
  }

  read(): AgentRunUsage | undefined {
    const tokens = reported([...this.messages.values()].reduce(addTokens, this.results ?? {}));
    if (!this.model && !tokens) return undefined;
    return { ...(this.model ? { model: this.model } : {}), ...(tokens ? { tokens } : {}) };
  }
}
