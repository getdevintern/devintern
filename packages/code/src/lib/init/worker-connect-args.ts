/** Argument parsing for `devintern worker connect`: its targets, flags, and parsed shape. */

/** Targets that connect a task tracker, for one workspace team. */
export const TRACKER_TARGETS: ReadonlySet<string> = new Set([
  "linear",
  "asana",
  "trello",
  "azure-devops",
  "jira",
]);

/**
 * Every target `worker connect` accepts. Single source of truth for command
 * validation and for bounding `worker_connect` analytics target cardinality.
 */
export const WORKER_CONNECT_TARGETS: ReadonlySet<string> = new Set([
  "all",
  "github",
  "gitlab",
  ...TRACKER_TARGETS,
  "sentry",
  "datadog",
  "status",
]);

export interface ParsedConnectArgs {
  target: string;
  workspacePath?: string;
  team?: string;
  repo?: string;
  help: boolean;
  disconnect: boolean;
  json: boolean;
  /** GitHub, Linear, Jira and Sentry: begin the authorization and exit without waiting. */
  noWait: boolean;
  /** GitHub, Linear, Jira and Sentry: check the recorded authorization once. */
  status: boolean;
  /** Linear: use `LINEAR_API_KEY` instead of OAuth. */
  apiKey: boolean;
  /** Jira: use the API-token ingest-URL flow instead of OAuth. */
  apiToken: boolean;
  /** GitHub: keep the personal access token; no sign-in. */
  pat: boolean;
  /** GitHub: sign in again although a working connection is stored. */
  reauthorize: boolean;
  /** Jira: Atlassian site to connect. Datadog: the site that hosts the account. */
  site?: string;
  /** Linear and Jira: pasted OAuth callback address. */
  complete?: string;
  /** Move registrations owned by another worker of the account to this one. */
  takeover: boolean;
  /** Sentry: use an auth token instead of the integration. */
  token: boolean;
  /** Sentry: the code shown after installing the integration. */
  claim?: string;
  /** Sentry and Datadog: never prompt. */
  nonInteractive: boolean;
  yes: boolean;
  organization?: string;
  projects: string[];
  /** Datadog: services to watch, as typed (repeated or comma-separated). */
  services: string[];
  sentryUrl?: string;
  query?: string;
  envFile?: string;
  error?: string;
}

/** Flags that take no value, and the field each sets. */
const BOOLEAN_FLAGS = new Map<
  string,
  | "help"
  | "disconnect"
  | "json"
  | "noWait"
  | "status"
  | "apiKey"
  | "apiToken"
  | "pat"
  | "reauthorize"
  | "takeover"
  | "token"
  | "nonInteractive"
  | "yes"
>([
  ["--help", "help"],
  ["-h", "help"],
  ["--disconnect", "disconnect"],
  ["--json", "json"],
  ["--no-wait", "noWait"],
  ["--status", "status"],
  ["--resume", "status"],
  ["--api-key", "apiKey"],
  ["--api-token", "apiToken"],
  ["--pat", "pat"],
  ["--reauthorize", "reauthorize"],
  ["--takeover", "takeover"],
  ["--token", "token"],
  ["--non-interactive", "nonInteractive"],
  ["--yes", "yes"],
  ["-y", "yes"],
]);

/** Flags followed by a value, and how each stores it. */
const VALUE_FLAGS = new Map<string, (parsed: ParsedConnectArgs, value: string) => void>([
  ["--workspace", (parsed, value) => void (parsed.workspacePath = value)],
  ["--team", (parsed, value) => void (parsed.team = value)],
  ["--repo", (parsed, value) => void (parsed.repo = value)],
  ["--org", (parsed, value) => void (parsed.organization = value)],
  ["--project", (parsed, value) => void parsed.projects.push(value)],
  ["--service", (parsed, value) => void parsed.services.push(value)],
  ["--sentry-url", (parsed, value) => void (parsed.sentryUrl = value)],
  ["--query", (parsed, value) => void (parsed.query = value)],
  ["--env-file", (parsed, value) => void (parsed.envFile = value)],
  ["--complete", (parsed, value) => void (parsed.complete = value)],
  ["--site", (parsed, value) => void (parsed.site = value)],
  ["--claim", (parsed, value) => void (parsed.claim = value)],
]);

/** Value flags whose value may start with a dash. */
const DASH_VALUE_FLAGS = new Set(["--query", "--claim"]);

const SECRET_FLAGS = new Set(["--auth-token", "--sentry-token", "--sentry-auth-token"]);

const DATADOG_SECRET_FLAGS = new Set([
  "--access-token",
  "--datadog-token",
  "--datadog-access-token",
]);

const secretFlagError = (variable: string) =>
  `Auth tokens are never accepted as flags. Set ${variable} in the environment ` +
  "or pass --env-file <path> (mode 0600).";

/** Whether the argument after `--token` is a value rather than a flag or the target. */
function looksLikeTokenValue(next: string | undefined): boolean {
  return next !== undefined && !next.startsWith("-") && !WORKER_CONNECT_TARGETS.has(next);
}

/** The error for a credential passed as an argument; it never echoes the value. */
function credentialArgumentError(
  arg: string,
  next: string | undefined,
  isDatadog: boolean,
): string | undefined {
  if (arg.startsWith("--api-key=") || arg.startsWith("lin_")) {
    return "API keys are never accepted as arguments. Set LINEAR_API_KEY in the workspace .env.";
  }
  if (arg.startsWith("--api-token=")) {
    return "API tokens are never accepted as arguments. Set JIRA_API_TOKEN in the workspace .env.";
  }
  if (DATADOG_SECRET_FLAGS.has(arg.split("=")[0]!) || /^dd[sp]at_/.test(arg)) {
    return secretFlagError("DATADOG_ACCESS_TOKEN");
  }
  const secretError = secretFlagError(isDatadog ? "DATADOG_ACCESS_TOKEN" : "SENTRY_AUTH_TOKEN");
  if (SECRET_FLAGS.has(arg) || arg.startsWith("--token=")) return secretError;
  // `--token` takes no value, so one that follows it was pasted by mistake.
  if (arg === "--token" && looksLikeTokenValue(next)) return secretError;
  return undefined;
}

/**
 * Parse `worker connect` arguments. Exported so the CLI entry point can parse
 * once and pass the result to the command via `deps.parsed`, keeping analytics
 * attribution and execution in sync.
 */
export function parseConnectArgs(args: string[]): ParsedConnectArgs {
  const parsed: ParsedConnectArgs = {
    target: "all",
    help: false,
    disconnect: false,
    json: false,
    noWait: false,
    status: false,
    apiKey: false,
    apiToken: false,
    pat: false,
    reauthorize: false,
    takeover: false,
    token: false,
    nonInteractive: false,
    yes: false,
    projects: [],
    services: [],
  };
  let targetSet = false;
  // The target, not the value of a flag such as `--project datadog`.
  const isDatadog = args.some(
    (arg, index) => arg.toLowerCase() === "datadog" && !VALUE_FLAGS.has(args[index - 1] ?? ""),
  );

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const next = args[index + 1];
    const credentialError = credentialArgumentError(arg, next, isDatadog);
    if (credentialError) {
      parsed.error = credentialError;
      return parsed;
    }
    const toggle = BOOLEAN_FLAGS.get(arg);
    const assignValue = VALUE_FLAGS.get(arg);
    if (toggle) {
      parsed[toggle] = true;
    } else if (assignValue) {
      if (!next || (next.startsWith("-") && !DASH_VALUE_FLAGS.has(arg))) {
        parsed.error = `${arg} requires a value.`;
        return parsed;
      }
      assignValue(parsed, next);
      index++;
    } else if (arg.startsWith("-")) {
      parsed.error = `Unknown option: ${arg}`;
      return parsed;
    } else {
      if (targetSet) {
        parsed.error = `Unexpected argument: ${arg}`;
        return parsed;
      }
      parsed.target = arg.toLowerCase();
      targetSet = true;
    }
  }
  return parsed;
}
