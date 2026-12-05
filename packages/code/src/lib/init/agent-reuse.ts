/**
 * Reuse an agent CLI that is already installed and signed in.
 *
 * Setup assumes Claude Code. When no harness is configured and Claude Code is
 * missing or signed out, another supported agent that is installed and signed
 * in is offered instead. This module only looks: it never installs an agent or
 * runs its login. The sign-in check is separate from `defaultCheckHarness`,
 * which only tells whether the CLI is installed.
 */

import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";

import { upsertEnvVars } from "@devintern/utils";

import { writeSecretFile } from "../utils/secret-file";

type Env = Record<string, string | undefined>;

/** Whether an agent CLI has a usable login. `unknown` when the CLI gave no clear answer. */
export type AgentSignIn = "signed-in" | "not-signed-in" | "unknown";

interface ReusableAgent {
  /** `AGENT_HARNESS` value. */
  name: string;
  displayName: string;
  /** Executable on PATH when no `*_CLI_PATH` override is set. */
  binary: string;
  /** Env keys whose presence means the CLI authenticates without a login. */
  apiKeyEnv: string[];
  /** The CLI's own status command and how to read its output. */
  status?: { args: string[]; read: (result: CommandResult) => AgentSignIn };
}

/** What a status command printed and how it exited. */
export interface CommandResult {
  status: number | null;
  /** stdout and stderr together: CLIs differ on where they print. */
  output: string;
}

const NOT_LOGGED_IN = /not\s+logged\s+in|not\s+signed\s+in|logged\s+out/i;
const LOGGED_IN = /logged\s+in|signed\s+in/i;

function readTextStatus(result: CommandResult): AgentSignIn {
  if (NOT_LOGGED_IN.test(result.output)) return "not-signed-in";
  if (result.status === 0 && LOGGED_IN.test(result.output)) return "signed-in";
  // A timeout or spawn failure (no exit status) says nothing; a plain failure exit means signed out.
  return result.status === null || result.status === 0 ? "unknown" : "not-signed-in";
}

/** Claude Code: `claude auth status` prints JSON with `loggedIn` and exits 1 when signed out. */
function readClaudeStatus(result: CommandResult): AgentSignIn {
  const loggedIn = /"loggedIn"\s*:\s*(true|false)/.exec(result.output)?.[1];
  if (loggedIn) return loggedIn === "true" ? "signed-in" : "not-signed-in";
  return readTextStatus(result);
}

/**
 * Candidates in the documented order (docs/code/agent-harness.md), the default
 * harness first. OpenCode has no status command that works without writing
 * logs, so its stored credentials are read instead (see {@link opencodeSignIn}).
 */
const AGENTS: readonly ReusableAgent[] = [
  {
    name: "claude-code",
    displayName: "Claude Code",
    binary: "claude",
    apiKeyEnv: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
    status: { args: ["auth", "status"], read: readClaudeStatus },
  },
  {
    name: "codex",
    displayName: "Codex",
    binary: "codex",
    apiKeyEnv: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    status: { args: ["login", "status"], read: readTextStatus },
  },
  { name: "opencode", displayName: "OpenCode", binary: "opencode", apiKeyEnv: [] },
  {
    name: "cursor",
    displayName: "Cursor",
    binary: "cursor-agent",
    apiKeyEnv: ["CURSOR_API_KEY"],
    status: { args: ["status"], read: readTextStatus },
  },
];

/** Injectable process and file access for tests. */
export interface AgentReuseDeps {
  /** Resolves an executable (a name on PATH or a path); defaults to a PATH lookup over `env`. */
  which?: (command: string, env: Env) => string | null;
  /** Runs a status command; defaults to `spawnSync` with a timeout. */
  run?: (command: string, args: string[], env: Env) => CommandResult;
  /** Reads OpenCode's stored credentials; defaults to the file under its data directory. */
  readOpencodeAuth?: (env: Env) => string | null;
}

const STATUS_TIMEOUT_MS = 8_000;

function defaultWhich(command: string, env: Env): string | null {
  if (command.includes("/")) return existsSync(command) ? command : null;
  return Bun.which(command, { PATH: env.PATH ?? "" });
}

function defaultRun(command: string, args: string[], env: Env): CommandResult {
  const result = spawnSync(command, args, {
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: STATUS_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // A timeout or spawn error leaves status null: no clear answer.
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

function defaultReadOpencodeAuth(env: Env): string | null {
  const dataHome = env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share");
  try {
    return readFileSync(join(dataHome, "opencode", "auth.json"), "utf8");
  } catch {
    return null;
  }
}

function opencodeSignIn(raw: string | null): AgentSignIn {
  if (raw === null) return "not-signed-in";
  try {
    const parsed: unknown = JSON.parse(raw);
    const stored = parsed && typeof parsed === "object" ? Object.keys(parsed).length : 0;
    return stored > 0 ? "signed-in" : "not-signed-in";
  } catch {
    return "unknown";
  }
}

function cliCommand(agent: ReusableAgent, env: Env): string {
  const prefix = agent.name.toUpperCase().replace(/-/g, "_");
  return (
    env[`${prefix}_CLI_PATH`] ||
    (agent.name === "claude-code" && env.CLAUDE_CLI_PATH) ||
    agent.binary
  );
}

/** Whether the agent CLI has a login (an API key in `env` counts). */
function signInOf(
  agent: ReusableAgent,
  command: string,
  env: Env,
  deps: AgentReuseDeps,
): AgentSignIn {
  if (agent.apiKeyEnv.some((key) => env[key]?.trim())) return "signed-in";
  if (agent.name === "opencode") {
    return opencodeSignIn((deps.readOpencodeAuth ?? defaultReadOpencodeAuth)(env));
  }
  if (!agent.status) return "unknown";
  const result = (deps.run ?? defaultRun)(command, agent.status.args, env);
  return agent.status.read(result);
}

/** An agent the host can run right away. */
export interface ReadyAgent {
  name: string;
  displayName: string;
}

/** What the host check found about the default agent and the alternatives. */
export interface AgentReuseOffer {
  /** Installed and signed in agents other than the default, in the documented order. */
  ready: ReadyAgent[];
  /** Why the default agent is not usable. */
  defaultProblem: "missing" | "not-signed-in";
}

/**
 * Why the default agent (Claude Code) is not usable, or null when it works,
 * cannot be told apart from working, or the configuration is explicit (any
 * `AGENT_HARNESS` or CLI path override is the user's own choice).
 */
export function defaultAgentProblem(
  env: Env,
  deps: AgentReuseDeps = {},
): AgentReuseOffer["defaultProblem"] | null {
  if (env.AGENT_HARNESS?.trim() || env.AGENT_CLI_PATH?.trim()) return null;
  const which = deps.which ?? defaultWhich;
  const fallback = AGENTS[0];
  if (!fallback) return null;
  const defaultCommand = cliCommand(fallback, env);
  if (!which(defaultCommand, env)) return "missing";
  return signInOf(fallback, defaultCommand, env, deps) === "not-signed-in" ? "not-signed-in" : null;
}

/**
 * An alternative to offer, or null when the configuration is explicit, the
 * default agent works (or cannot be told apart from working), or no other
 * agent is both installed and signed in.
 *
 * @param env - The worker's environment (process env plus the workspace `.env`).
 */
export function findAgentReuseOffer(env: Env, deps: AgentReuseDeps = {}): AgentReuseOffer | null {
  const defaultProblem = defaultAgentProblem(env, deps);
  if (!defaultProblem) return null;
  const which = deps.which ?? defaultWhich;
  const ready: ReadyAgent[] = [];
  for (const agent of AGENTS.slice(1)) {
    const command = cliCommand(agent, env);
    if (!which(command, env)) continue;
    if (signInOf(agent, command, env, deps) === "signed-in") {
      ready.push({ name: agent.name, displayName: agent.displayName });
    }
  }
  return ready.length > 0 ? { ready, defaultProblem } : null;
}

/**
 * Save `AGENT_HARNESS` to the workspace `.env`, the way a manual choice is
 * stored (other lines are kept).
 *
 * @returns The file's content before and after, for rolling the write back
 */
export function saveAgentHarness(
  envPath: string,
  harness: string,
): { previous: string | null; written: string } {
  const previous = existsSync(envPath) ? readFileSync(envPath, "utf8") : null;
  const written = upsertEnvVars(previous ?? "", { AGENT_HARNESS: harness });
  mkdirSync(dirname(envPath), { recursive: true, mode: 0o700 });
  writeSecretFile(envPath, written);
  return { previous, written };
}
