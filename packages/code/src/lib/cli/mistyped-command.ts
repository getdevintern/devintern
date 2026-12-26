import { isMarkdownFilePath } from "@devintern/task-trackers";

/**
 * `devintern worker <subcommand>` names that are not also top-level commands
 * (`init`, `login`, `doctor`, `automations` are dispatched before task keys).
 * Kept in sync with `runWorkerCli` by `tests/mistyped-command.test.ts`.
 */
export const WORKER_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "access",
  "add",
  "add-repo",
  "advise",
  "cancel",
  "connect",
  "harness",
  "logs",
  "overview",
  "plans",
  "proposals",
  "prs",
  "queue",
  "restart",
  "run-now",
  "runs",
  "scaffold",
  "service",
  "stats",
  "status",
  "suggestions",
  "task",
  "wait",
]);

/** Trackers whose task keys always contain a digit (URLs aside). */
const NUMBERED_KEY_TRACKERS = new Set([
  "jira",
  "linear",
  "github",
  "gitlab",
  "azure-devops",
  "asana",
]);

/**
 * Error lines for positional arguments that are a mistyped command rather than
 * task keys, or `null` when they should be processed as task keys.
 *
 * @param args - Positional arguments as typed
 * @param trackerType - Active `TASK_TRACKER` value (case-insensitive)
 */
export function mistypedCommandMessage(args: string[], trackerType: string): string[] | null {
  const first = args[0];
  if (!first || isMarkdownFilePath(first)) return null;
  const tracker = trackerType.toLowerCase();
  // Markdown task keys are file stems: any word can be one.
  if (tracker === "markdown") return null;

  if (WORKER_ONLY_SUBCOMMANDS.has(first)) {
    // Trello short links are 8 alphanumerics, so "overview" could be a card.
    if (tracker === "trello" && /^[a-zA-Z0-9]{8}$/.test(first)) return null;
    return [
      `❌ "${first}" is a \`devintern worker\` command, not a task key.`,
      `   Did you mean \`devintern worker ${args.join(" ")}\`?`,
    ];
  }
  if (NUMBERED_KEY_TRACKERS.has(tracker) && /^[a-z][a-z-]*$/i.test(first)) {
    return [
      `❌ "${first}" is not a command or a ${tracker} task key.`,
      "   Run `devintern --help` for commands and task key formats, or `devintern worker --help` for worker commands.",
    ];
  }
  return null;
}
