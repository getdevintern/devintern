/**
 * Task runs of Codex with `codex exec --json`.
 *
 * Plain `codex exec` prints its transcript on stderr (session id, messages,
 * commands and their output, errors) and the last agent message on stdout once
 * the turn completes. This decoder rebuilds both from the JSONL events, and
 * keeps how the turn ended for limit classification. Codex reports a usage
 * limit only as the message of `turn.failed`; there is no error code and no
 * quota snapshot in this stream. Shapes verified against Codex 0.178.
 */

import { asArray, asNumber, asObject, asString } from "../json-fields.js";
import type {
  AgentLimitEvent,
  TaskEventContext,
  TaskEventDecoder,
  TaskEventOutput,
  TaskEventSupport,
} from "../limit-types.js";

/** The prompt argument of a `codex exec` argv: the last one before any `-i` images. */
function promptArg(args: readonly string[]): string | undefined {
  const images = args.indexOf("-i");
  return args[(images === -1 ? args.length : images) - 1];
}

function withNewline(text: string): string {
  return text === "" || text.endsWith("\n") ? text : `${text}\n`;
}

function fileChanges(item: Record<string, unknown>): string {
  return asArray(item.changes)
    .map((entry) => {
      const change = asObject(entry) ?? {};
      return `${asString(change.kind) ?? "update"} ${asString(change.path) ?? ""}\n`;
    })
    .join("");
}

class CodexTaskEventDecoder implements TaskEventDecoder {
  private readonly events: AgentLimitEvent[] = [];
  private started = false;
  private lastMessage: string | undefined;
  /** Last top-level `error`, which fails the run only if no turn result follows. */
  private pendingError: string | undefined;
  private readonly commandStarts = new Map<string, number>();

  constructor(
    private readonly output: TaskEventOutput,
    private readonly context: TaskEventContext,
  ) {}

  event(value: unknown): boolean {
    const line = asObject(value);
    const type = asString(line?.type);
    if (!line || !type) return false;
    if (type === "thread.started") {
      const id = asString(line.thread_id);
      if (!id) return false;
      this.onThread(id);
      return true;
    }
    // Before the thread starts, JSON on stdout is not from this stream.
    if (!this.started) return false;
    switch (type) {
      case "turn.started":
        return true;
      case "item.started":
      case "item.updated":
      case "item.completed":
        this.onItem(type.slice("item.".length), asObject(line.item) ?? {});
        return true;
      case "turn.completed":
        this.onCompleted(asObject(line.usage) ?? {});
        return true;
      case "turn.failed":
        this.onFailed(asString(asObject(line.error)?.message) ?? "Codex turn failed");
        return true;
      case "error":
        this.pendingError = asString(line.message) ?? "Codex reported an error";
        this.output.stderr(`ERROR: ${this.pendingError}\n`);
        return true;
      default:
        return false;
    }
  }

  private onThread(id: string): void {
    this.started = true;
    const prompt = promptArg(this.context.args) ?? "";
    this.output.stderr(
      `OpenAI Codex\n--------\nworkdir: ${this.context.cwd}\nsession id: ${id}\n--------\n` +
        `user\n${withNewline(prompt)}`,
    );
  }

  private onItem(phase: string, item: Record<string, unknown>): void {
    const id = asString(item.id) ?? "";
    const type = asString(item.type);
    if (type === "command_execution") {
      if (!this.commandStarts.has(id)) {
        this.commandStarts.set(id, this.context.now());
        this.output.stderr(`exec\n${asString(item.command) ?? ""} in ${this.context.cwd}\n`);
      }
      if (phase === "completed") this.onCommandDone(id, item);
      return;
    }
    if (phase !== "completed") return;
    switch (type) {
      case "agent_message":
        this.lastMessage = asString(item.text) ?? "";
        this.output.stderr(`codex\n${withNewline(this.lastMessage)}`);
        return;
      case "reasoning":
        this.output.stderr(`thinking\n${withNewline(asString(item.text) ?? "")}`);
        return;
      case "file_change":
        this.output.stderr(`file update\n${fileChanges(item)}`);
        return;
      case "mcp_tool_call":
        this.output.stderr(
          `mcp: ${asString(item.server) ?? "unknown"}/${asString(item.tool) ?? "unknown"} ` +
            `(${asString(item.status) ?? "completed"})\n`,
        );
        return;
      case "web_search":
        this.output.stderr(`web search: ${asString(item.query) ?? ""}\n`);
        return;
      case "error":
        this.output.stderr(`warning: ${asString(item.message) ?? ""}\n`);
        return;
      default:
        return;
    }
  }

  private onCommandDone(id: string, item: Record<string, unknown>): void {
    const exitCode = asNumber(item.exit_code);
    const elapsed = this.context.now() - (this.commandStarts.get(id) ?? this.context.now());
    this.commandStarts.delete(id);
    const verdict =
      exitCode === undefined
        ? (asString(item.status) ?? "finished")
        : exitCode === 0
          ? "succeeded"
          : `exited ${exitCode}`;
    this.output.stderr(
      ` ${verdict} in ${elapsed}ms:\n${withNewline(asString(item.aggregated_output) ?? "")}\n`,
    );
  }

  private onCompleted(usage: Record<string, unknown>): void {
    this.pendingError = undefined;
    this.events.push({ type: "turn-succeeded" });
    const tokens =
      (asNumber(usage.input_tokens) ?? 0) -
      (asNumber(usage.cached_input_tokens) ?? 0) +
      (asNumber(usage.output_tokens) ?? 0);
    this.output.stderr(`tokens used\n${tokens}\n`);
    if (this.lastMessage !== undefined) this.output.stdout(withNewline(this.lastMessage));
  }

  private onFailed(message: string): void {
    this.pendingError = undefined;
    this.events.push({ type: "turn-failed", message });
    this.output.stderr(`ERROR: ${message}\n`);
  }

  end(): void {
    if (this.pendingError !== undefined) {
      this.events.push({ type: "turn-failed", message: this.pendingError });
      this.pendingError = undefined;
    }
  }

  limitEvents(): readonly AgentLimitEvent[] {
    return this.events;
  }

  quota(): undefined {
    return undefined;
  }
}

export const codexTaskEvents: TaskEventSupport = {
  withEventArgs(args) {
    if (args[0] !== "exec" || args.includes("--json")) return undefined;
    return ["exec", "--json", ...args.slice(1)];
  },
  createDecoder: (output, context) => new CodexTaskEventDecoder(output, context),
};
