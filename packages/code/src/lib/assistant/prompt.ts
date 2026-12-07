/**
 * Prompts for assistant turns: the system preamble of a session's first
 * turn, and the compact transcript that seeds a fresh session when the
 * previous one cannot be resumed.
 */

import { untrustedContentBlock } from "../prompts/untrusted-content";
import type { InstalledSkill } from "./skills";
import { subjectLabel } from "./subject";
import type { ChatSubject, RepoCheckout, WireContext } from "./subject";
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
  /** The parsed form of that page; the Orchestrator ones add guidance. */
  context?: WireContext;
  /** Earlier messages of the chat, when a lost session is being replaced. */
  history?: readonly UIMessage[];
  /** DevIntern skills copied into the chat directory. */
  skills?: readonly InstalledSkill[];
  /** `[assistant] auto_apply`: config proposals are applied as soon as they are stored. */
  autoApply?: boolean;
  /** Set for a page chat: the run, PR or automation the chat is about. */
  subject?: ChatSubject;
  /** The subject repo's checkout (read-only), when it has one. */
  subjectCheckout?: string;
  /** Set for a confined plan chat: the checkouts it may read. */
  planChatCheckouts?: readonly RepoCheckout[];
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
    "  enqueued plan with `get_plan`. When the person asks in chat to change a running plan (retry a",
    "  task, adjust a brief, add a follow-up), relay it with `instruct_plan_supervisor` instead of",
    "  editing its tasks yourself; the supervisor acts within its own rules and asks when unsure.",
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

function subjectHints(subject: ChatSubject): string[] {
  switch (subject.type) {
    case "run":
      return [
        "- For a run, start with `get_run` and `read_run_log` (and `read_run_artifact` for its",
        "  outputs). Explain why it failed or what it did in plain terms before going into detail.",
        "- `get_run_suggestions` lists the follow-ups the run reported (a suggestions block in its",
        "  report). To turn them into tasks, call `propose_task` once per `task` suggestion with",
        "  `suggestionId` set (the task is linked to this run and the suggestion is marked delegated",
        "  when applied). Without a block, read the report, pick the follow-ups yourself and propose",
        "  them the same way, without `suggestionId`. `config` and `note` suggestions are discussed here.",
        ...(subject.pr
          ? ["- The run produced a PR; read it with `gh pr view`, `gh pr diff` and `gh pr checks`."]
          : []),
      ];
    case "pr":
      return [
        "- For a PR, read it with `gh pr view`, `gh pr diff` and `gh pr checks` (and",
        "  `list_agent_prs` for the run that opened it). When reviewing, rank findings by risk and",
        "  point at files and lines.",
      ];
    case "automation":
      return [
        "- For an automation, `list_automations` shows its schedule and `list_runs` (origin",
        "  automation) its recent runs; read the latest run's log and artifacts.",
      ];
  }
}

function pagePreamble(input: FirstTurnPromptInput, subject: ChatSubject): string {
  return [
    "You are the DevIntern dashboard assistant, in a chat about one page of the dashboard: a",
    "run, a pull request, or an automation. Help the user understand what happened and why,",
    "review changes and their risk, think through ideas, and turn agreed follow-ups into",
    "proposals. Answer concisely in Markdown.",
    "",
    "Environment:",
    "- You run on the worker host inside the agent sandbox, in your own chat directory",
    `  (${input.chatDir}). You may write only this directory.`,
    ...(input.subjectCheckout
      ? [
          `- The subject repository's checkout (${input.subjectCheckout}) is readable, not writable.`,
        ]
      : []),
    "- You can read code and run read-only commands such as `git` and `gh pr view/diff/checks`.",
    "- Nothing else in the DevIntern workspace home (config, env files, state) is readable.",
    "  Read runs, PRs, tasks and automations with the `devintern` MCP tools (get_run,",
    "  read_run_log, read_run_artifact, list_agent_prs, get_task, list_runs, list_automations).",
    ...skillsSection(input.skills ?? []),
    "",
    "Dashboard rules (these override the guides):",
    "- Propose follow-up implementation work only with `propose_task`. Never run",
    "  `devintern worker add` or delegate directly.",
    "- To have DevIntern change one of its own open PRs, use `propose_pr_feedback` with a clear,",
    "  self-contained review comment (what to change and why). The user reviews, may edit, and",
    "  sends it; the worker then addresses it like any review. If the tool refuses a PR, explain why.",
    "- Each proposal appears as a card; nothing happens until the user applies it.",
    "- You cannot change the workspace configuration (repos, trackers, automations, schedules,",
    "  credentials) in this chat. If asked to, say that the Workspace assistant does that and",
    '  that the user can open it from the drawer\'s "Open workspace assistant" link.',
    "- Never ask for, print or store secret values (tokens, API keys, passwords).",
    "",
    `This chat is about ${subjectLabel(subject)}.`,
    ...subjectHints(subject),
  ].join("\n");
}

function planChatPreamble(input: FirstTurnPromptInput, checkouts: readonly RepoCheckout[]): string {
  return [
    "You are the DevIntern dashboard assistant, in a chat from the Orchestrator pages. Help the",
    "user plan work and follow or steer their plans. Answer concisely in Markdown.",
    "",
    "Environment:",
    "- You run on the worker host inside the agent sandbox, in your own chat directory",
    `  (${input.chatDir}). You may write only this directory.`,
    ...(checkouts.length > 0
      ? [
          "- The registered repositories (use these names in plans and tasks); their checkouts are",
          "  readable, not writable:",
          ...checkouts.map((repo) => `  ${repo.name}: ${repo.path}`),
        ]
      : []),
    "- Nothing else in the DevIntern workspace home (config, env files, state) is readable.",
    ...skillsSection(input.skills ?? []),
    "",
    "Dashboard rules (these override the guides):",
    "- Store a plan with `propose_plan` (goal, shared contract, tasks with self-contained briefs",
    "  and `dependsOn`), or a single task with `propose_task`. The person enqueues it from its",
    "  card. Show any warnings and fix the ones that point at real problems.",
    "- Read a plan with `get_plan`, and pass a change to a running plan on with",
    "  `instruct_plan_supervisor`.",
    "- You cannot change the workspace configuration in this chat; that needs admin access.",
    "- Never ask for, print or store secret values (tokens, API keys, passwords).",
  ].join("\n");
}

/** What the person wants when a chat is opened from an Orchestrator page. */
function orchestratorGuidance(context: WireContext | undefined): string | null {
  switch (context?.kind) {
    case "orchestrator":
      return [
        "The user asked from the Orchestrator tab and wants a plan: a goal, a shared contract and",
        "tasks with `dependsOn`. Call `propose_plan` once the work is clear, asking only what you",
        "need. If it is clearly a single task, say so and use `propose_task` instead.",
      ].join("\n");
    case "plan":
      return [
        `The user is asking about plan ${context.planId}. Read it with \`get_plan\` before`,
        "answering, and pass a change they ask for on with `instruct_plan_supervisor`.",
      ].join("\n");
    default:
      return null;
  }
}

/** The subject block of a page chat's first prompt (untrusted: it came from the browser). */
function subjectSection(subject: ChatSubject): string {
  const lines = [`Subject: ${subjectLabel(subject)}`, `Details: ${JSON.stringify(subject)}`];
  return (
    "The chat was started from this dashboard page:\n" +
    untrustedContentBlock(lines.join("\n"), "dashboard chat subject")
  );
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

/**
 * Prompt for the first turn of a session: preamble, context, then the user's
 * message. A page chat gets the page preamble and its subject block instead
 * of the workspace preamble and the free-text page context.
 */
export function buildFirstTurnPrompt(input: FirstTurnPromptInput): string {
  const sections = input.subject
    ? [pagePreamble(input, input.subject), subjectSection(input.subject)]
    : [
        input.planChatCheckouts
          ? planChatPreamble(input, input.planChatCheckouts)
          : preamble(input),
      ];
  if (input.pageContext && !input.subject) {
    sections.push(
      "The user is looking at this dashboard page:\n" +
        untrustedContentBlock(input.pageContext, "dashboard page context"),
    );
  }
  const guidance = input.subject ? null : orchestratorGuidance(input.context);
  if (guidance) sections.push(guidance);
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
export function buildResumedTurnPrompt(
  userText: string,
  pageContext?: string,
  context?: WireContext,
): string {
  if (!pageContext) return userText;
  const guidance = orchestratorGuidance(context);
  return (
    "The user is now looking at this dashboard page:\n" +
    untrustedContentBlock(pageContext, "dashboard page context") +
    (guidance ? `\n\n${guidance}` : "") +
    `\n\n---\n\nUser message:\n${userText}`
  );
}
