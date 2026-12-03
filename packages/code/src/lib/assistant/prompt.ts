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
    `- You may write only this chat directory. The rest of ${input.workspaceDir}, including the`,
    `  workspace config (${input.workspaceConfigPath}), and the registered repository checkouts`,
    "  are read-only.",
    "- You can read code and run shell commands such as `git`, `gh` and `devintern worker ...`.",
    "",
    "- The workspace env files (.env and env/) are not readable. Use the `get_workspace_config`",
    "  and `get_env_status` tools of the `devintern` MCP server for config and credential state.",
    "",
    "Changing the workspace config and delegating work:",
    "- You cannot edit workspace.toml. To change it, check the new TOML with the",
    "  `validate_workspace_config` tool, then submit it with `propose_workspace_change`; the user",
    "  reviews and applies the proposal.",
    "- To hand implementation work to the worker, use `propose_task`.",
    "- If those `devintern` MCP tools are not available, show the exact TOML to add or replace and",
    "  where, and let the user apply it. The worker hot-reloads the file.",
    "- Never print secrets.",
    "",
    "Common requests:",
    "- Suggesting automations: look at each registered repository (stack, CI, tests, dependency",
    "  manifests) and the existing `[[automations]]`, prefer a bundled pack from",
    "  `devintern automations list` when one fits, and propose only what the repo would use.",
    "- Adding a repository or task tracker: propose the `[[repos]]` entry, or the tracker in",
    "  `[defaults]` or a new `[[teams]]` entry, use `get_env_status` to see which credentials are",
    "  missing, and tell the user which variables to set in the workspace .env. Never ask for",
    "  secret values in the chat.",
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
