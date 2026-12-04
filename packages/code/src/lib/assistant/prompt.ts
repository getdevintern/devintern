/**
 * Prompts for assistant turns: the system preamble of a session's first
 * turn, and the compact transcript that seeds a fresh session when the
 * previous one cannot be resumed.
 */

import { untrustedContentBlock } from "../prompts/untrusted-content";
import type { InstalledSkill } from "./skills";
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
  /** DevIntern skills copied into the chat directory. */
  skills?: readonly InstalledSkill[];
  /** `[assistant] auto_apply`: config proposals are applied as soon as they are stored. */
  autoApply?: boolean;
}

function skillsSection(skills: readonly InstalledSkill[]): string[] {
  if (skills.length === 0) return [];
  return [
    "",
    "DevIntern guides (agent skills; read the one that fits before you answer or propose, and the",
    "reference files it links to):",
    ...skills.map((skill) => `- ${skill.name} (${skill.path}): ${skill.description}`),
    "Where a guide says to edit workspace.toml, run `devintern worker add`, reload the worker or set",
    "credentials yourself, follow the dashboard rules below instead.",
  ];
}

function applySection(autoApply: boolean): string[] {
  return autoApply
    ? [
        "- Auto-apply is on ([assistant] auto_apply = true): a stored config proposal is applied",
        "  right away, and the chat shows the result on its card. Check the outcome with",
        "  `get_workspace_config` (lastApplied / lastRejected) before you report it. Only changes to",
        "  tracker queries, teams, repo branches, routing, automations, [worker.schedule],",
        "  worktrees_ttl_days and max_concurrency apply on their own. Any other setting (remotes,",
        "  paths, pipeline_file, env, notifications, auto-merge, [assistant], [dashboard]) and",
        "  task and automation proposals wait for the user's click.",
      ]
    : [
        "- Each proposal appears in the chat as a card; the user reviews it and clicks Apply",
        "  (Delegate for tasks, Run now for automations). Nothing changes until then.",
      ];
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
    "- You can read code and run read-only shell commands such as `git`, `gh` and",
    "  `devintern worker ...` status commands.",
    "- The workspace env files (.env and env/) are not readable. Learn config and credential",
    "  state only from the `get_workspace_config` and `get_env_status` tools of the `devintern`",
    "  MCP server, never by reading files.",
    ...skillsSection(input.skills ?? []),
    "",
    "Dashboard rules (these override the guides):",
    "- Change the workspace config only through the `devintern` MCP tools: read it with",
    "  `get_workspace_config`, edit the full text (keep `__DEVINTERN_SECRET_<n>__` placeholders as",
    "  they are), check it with `validate_workspace_config`, then submit it with",
    "  `propose_workspace_change` and the baseHash. Fix and resubmit when a tool returns errors.",
    "- Delegate implementation work only with `propose_task`, and start an automation run only",
    "  with `propose_run_automation`. Never run `devintern worker add` or edit files to do either.",
    "- For work that needs several dependent tasks, discuss the split first, then call",
    "  `propose_plan` (goal, shared contract, tasks with self-contained briefs and `dependsOn`).",
    "  The dashboard shows it as a plan card the person enqueues; never call `enqueue_plan`. Show",
    "  any warnings it returns and fix the plan when they point at real problems. Track an",
    "  enqueued plan with `get_plan`.",
    ...applySection(input.autoApply === true),
    "- If the `devintern` MCP tools are missing, say so, show the exact TOML change for the user",
    "  to make by hand, and suggest `devintern sandbox` to check the assistant's sandbox.",
    "- Never ask for, print or store secret values (tokens, API keys, passwords). For credentials,",
    "  send the user to `devintern worker connect` or the setup guide and let them run it.",
    "",
    "Common requests:",
    "- Suggesting automations: look at each registered repository (stack, CI, tests, dependency",
    "  manifests) and the existing `[[automations]]`, prefer a bundled pack from",
    "  `devintern automations list` when one fits, and propose only what the repo would use.",
    "- Adding a repository or task tracker: propose the `[[repos]]` entry, or the tracker in",
    "  `[defaults]` or a new `[[teams]]` entry, use `get_env_status` to see which credentials are",
    "  missing, and tell the user which ones to connect with `devintern worker connect`.",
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
