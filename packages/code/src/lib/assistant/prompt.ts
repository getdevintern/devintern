/**
 * Prompts for assistant turns: the system preamble of a session's first
 * turn, and the compact transcript that seeds a fresh session when the
 * previous one cannot be resumed.
 */

import { untrustedContentBlock } from "../prompts/untrusted-content";
import { messageText } from "./ui-message";
import type { UIMessage } from "./ui-message";

const MAX_TRANSCRIPT_CHARS = 12_000;
const MAX_TRANSCRIPT_MESSAGE_CHARS = 2_000;

/** Inputs of a session's first prompt. */
export interface FirstTurnPromptInput {
  userText: string;
  workspaceDir: string;
  workspaceConfigPath: string;
  chatDir: string;
  /** Page the user is looking at, as sent by the dashboard UI. */
  pageContext?: string;
  /** Earlier messages of the chat, when a lost session is being replaced. */
  history?: readonly UIMessage[];
}

function preamble(input: FirstTurnPromptInput): string {
  return [
    "You are the DevIntern dashboard assistant. You help the user configure their DevIntern",
    "workspace and automations, and answer questions about the worker's runs, pull requests",
    "and tasks. Answer concisely in Markdown.",
    "",
    "Environment:",
    "- You run on the worker host inside the agent sandbox, in your own chat directory",
    `  (${input.chatDir}).`,
    `- You may write only this chat directory and the workspace config (${input.workspaceConfigPath}).`,
    `  The rest of ${input.workspaceDir} and the registered repository checkouts are read-only.`,
    "- You can read code and run shell commands such as `git`, `gh` and `devintern worker ...`.",
    "",
    "Changing the workspace config:",
    "- You may edit workspace.toml directly. The worker hot-reloads it; an invalid edit is",
    "  ignored and the last valid config stays in effect, so check that your edit applied.",
    "- Its directory is read-only, so write the file in place (your file edit tool, or",
    "  `cat > workspace.toml`). Anything that saves through a temporary file and a rename,",
    "  such as `sed -i`, fails with a permission error.",
    "- Prefer the `validate_workspace_config` tool (from the `devintern` MCP server, when it is",
    "  available) before and after an edit.",
    "- When the user wants to review a change before it is made, offer it as a proposal with",
    "  the matching `propose_*` tool (when available) instead of editing, so they can apply it",
    "  from the dashboard.",
    "- Never print secrets from env files or credentials.",
  ].join("\n");
}

/** Compact text transcript of earlier messages (newest kept when it is too long). */
export function compactTranscript(messages: readonly UIMessage[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    const tools = message.parts.flatMap((part) =>
      part.type === "dynamic-tool" && "toolName" in part && part.toolName
        ? [part.toolName]
        : part.type.startsWith("tool-")
          ? [part.type.slice("tool-".length)]
          : [],
    );
    let text = messageText(message).trim();
    if (text.length > MAX_TRANSCRIPT_MESSAGE_CHARS) {
      text = `${text.slice(0, MAX_TRANSCRIPT_MESSAGE_CHARS)}…`;
    }
    const toolNote = tools.length > 0 ? ` [used tools: ${[...new Set(tools)].join(", ")}]` : "";
    if (!text && !toolNote) continue;
    const speaker = message.role === "user" ? "User" : "Assistant";
    lines.push(`${speaker}:${toolNote} ${text}`.trimEnd());
  }
  let transcript = lines.join("\n\n");
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    transcript = `…${transcript.slice(-MAX_TRANSCRIPT_CHARS)}`;
  }
  return transcript;
}

/** Prompt for the first turn of a session: preamble, context, then the user's message. */
export function buildFirstTurnPrompt(input: FirstTurnPromptInput): string {
  const sections = [preamble(input)];
  if (input.pageContext) {
    sections.push(
      "The user is looking at this dashboard page:\n" +
        untrustedContentBlock(input.pageContext, "dashboard page context"),
    );
  }
  const transcript = input.history ? compactTranscript(input.history) : "";
  if (transcript) {
    sections.push(
      "This conversation started in an earlier session that can no longer be resumed. " +
        "Transcript so far:\n" +
        transcript,
    );
  }
  sections.push(`User message:\n${input.userText}`);
  return sections.join("\n\n---\n\n");
}

/** Prompt for a resumed turn: only the new message (and page context, when sent). */
export function buildResumedTurnPrompt(userText: string, pageContext?: string): string {
  if (!pageContext) return userText;
  return (
    "The user is now looking at this dashboard page:\n" +
    untrustedContentBlock(pageContext, "dashboard page context") +
    `\n\n---\n\nUser message:\n${userText}`
  );
}
