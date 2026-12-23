/**
 * Does an installed agent CLI have a usable login? This module only looks: it
 * never installs an agent or runs its login. It is separate from the harness
 * check's "is the CLI installed", and answers `not-signed-in` only when the CLI
 * says so: a timeout, a crash, or output it does not recognise is `unknown`.
 */

import { execFile, spawnSync } from "child_process";
import { readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

import { parseToml } from "../workspace/toml";

type Env = Record<string, string | undefined>;

/** Whether an agent CLI has a usable login. `unknown` when the CLI gave no clear answer. */
export type AgentSignIn = "signed-in" | "not-signed-in" | "unknown";

export interface SignInAgent {
  /** `AGENT_HARNESS` value. */
  name: string;
  displayName: string;
  /** Executable on PATH when no `*_CLI_PATH` override is set. */
  binary: string;
  /** How a person signs the CLI in, as a sentence fragment with backticked commands. */
  signInHow: string;
  /** Env keys whose presence means the CLI authenticates without a login. */
  apiKeyEnv: string[];
  /** The CLI's own status command and how to read its output. */
  status?: { args: string[]; read: (result: CommandResult) => AgentSignIn };
  /** Configuration under which the status command's "signed out" proves nothing. */
  loginOptional?: (env: Env) => boolean;
}

/** What a status command printed and how it exited. */
export interface CommandResult {
  status: number | null;
  /** stdout and stderr together: CLIs differ on where they print. */
  output: string;
}

/** Injectable process and file access for tests. */
export interface SignInDeps {
  /** Runs a status command; defaults to a child process with a timeout. */
  run?: (command: string, args: string[], env: Env) => CommandResult;
  /** Reads OpenCode's stored credentials; defaults to the file under its data directory. */
  readOpencodeAuth?: (env: Env) => string | null;
}

const NOT_LOGGED_IN = /not\s+logged\s+in|not\s+signed\s+in|logged\s+out/i;
const LOGGED_IN = /logged\s+in|signed\s+in/i;

function readTextStatus(result: CommandResult): AgentSignIn {
  // A timeout or spawn failure has no exit status and says nothing.
  if (result.status === null) return "unknown";
  if (NOT_LOGGED_IN.test(result.output)) return "not-signed-in";
  return result.status === 0 && LOGGED_IN.test(result.output) ? "signed-in" : "unknown";
}

/** Claude Code: `claude auth status` prints JSON with `loggedIn` and exits 1 when signed out. */
function readClaudeStatus(result: CommandResult): AgentSignIn {
  if (result.status === null) return "unknown";
  const loggedIn = /"loggedIn"\s*:\s*(true|false)/.exec(result.output)?.[1];
  if (loggedIn) return loggedIn === "true" ? "signed-in" : "not-signed-in";
  return readTextStatus(result);
}

function tomlTable(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** The provider Codex's `config.toml` selects: the active profile's, else the top-level one. */
function codexModelProvider(config: unknown): string | undefined {
  const root = tomlTable(config);
  const profile = tomlTable(tomlTable(root.profiles)[String(root.profile)]);
  const provider = profile.model_provider ?? root.model_provider;
  return typeof provider === "string" ? provider : undefined;
}

/**
 * A custom Codex model provider takes its key from its own `env_key` (or needs
 * none), yet `codex login status` still prints "Not logged in".
 */
function usesCustomCodexProvider(env: Env): boolean {
  const codexHome = env.CODEX_HOME || join(env.HOME || homedir(), ".codex");
  let text: string;
  try {
    text = readFileSync(join(codexHome, "config.toml"), "utf8");
  } catch {
    return false;
  }
  try {
    const provider = codexModelProvider(parseToml(text));
    return provider !== undefined && provider !== "openai";
  } catch {
    // An unreadable config says nothing about the login.
    return true;
  }
}

/**
 * Agents whose login can be checked, in the documented order
 * (docs/code/agent-harness.md), the default harness first. OpenCode has no
 * status command that works without writing logs, so its stored credentials are
 * read instead (see {@link opencodeSignIn}).
 */
export const SIGN_IN_AGENTS: readonly SignInAgent[] = [
  {
    name: "claude-code",
    displayName: "Claude Code",
    binary: "claude",
    signInHow: "run `claude`, then `/login`",
    apiKeyEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
    status: { args: ["auth", "status"], read: readClaudeStatus },
  },
  {
    name: "codex",
    displayName: "Codex",
    binary: "codex",
    signInHow: "run `codex login`",
    // Not OPENAI_API_KEY: `codex exec` sends no credential for it.
    apiKeyEnv: ["CODEX_API_KEY"],
    status: { args: ["login", "status"], read: readTextStatus },
    loginOptional: usesCustomCodexProvider,
  },
  {
    name: "opencode",
    displayName: "OpenCode",
    binary: "opencode",
    signInHow: "run `opencode auth login`",
    apiKeyEnv: [],
  },
  {
    name: "cursor",
    displayName: "Cursor",
    binary: "cursor-agent",
    signInHow: "run `cursor-agent login`",
    apiKeyEnv: ["CURSOR_API_KEY"],
    status: { args: ["status"], read: readTextStatus },
  },
];

const STATUS_TIMEOUT_MS = 8_000;

function statusOutput(stdout: unknown, stderr: unknown): string {
  return `${stdout ?? ""}\n${stderr ?? ""}`;
}

function defaultRun(command: string, args: string[], env: Env): CommandResult {
  const result = spawnSync(command, args, {
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: STATUS_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // A timeout or spawn error leaves status null: no clear answer.
  return { status: result.status, output: statusOutput(result.stdout, result.stderr) };
}

/** {@link defaultRun} without blocking the event loop (the worker daemon runs readiness too). */
function defaultRunAsync(command: string, args: string[], env: Env): Promise<CommandResult> {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        command,
        args,
        { env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: STATUS_TIMEOUT_MS },
        (error, stdout, stderr) => {
          const code = error ? error.code : 0;
          resolve({
            status: !error?.killed && typeof code === "number" ? code : null,
            output: statusOutput(stdout, stderr),
          });
        },
      );
      child.stdin?.end();
    } catch {
      resolve({ status: null, output: "" });
    }
  });
}

function defaultReadOpencodeAuth(env: Env): string | null {
  const dataHome = env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share");
  try {
    return readFileSync(join(dataHome, "opencode", "auth.json"), "utf8");
  } catch {
    return null;
  }
}

/**
 * Stored credentials mean signed in. Their absence proves nothing: OpenCode
 * runs free models with no login, and takes providers from many environment
 * keys and from config files (including one in the repository).
 */
function opencodeSignIn(env: Env, deps: SignInDeps): AgentSignIn {
  const raw = (deps.readOpencodeAuth ?? defaultReadOpencodeAuth)(env);
  if (raw === null) return "unknown";
  try {
    const parsed: unknown = JSON.parse(raw);
    const stored = parsed && typeof parsed === "object" && Object.keys(parsed).length > 0;
    return stored ? "signed-in" : "unknown";
  } catch {
    return "unknown";
  }
}

/** The answers that need no status command; undefined when the CLI has to be asked. */
function signInWithoutCommand(
  agent: SignInAgent,
  env: Env,
  deps: SignInDeps,
): AgentSignIn | undefined {
  if (agent.apiKeyEnv.some((key) => env[key]?.trim())) return "signed-in";
  if (agent.name === "opencode") return opencodeSignIn(env, deps);
  return agent.status ? undefined : "unknown";
}

/** The status command's answer, with "signed out" dropped where it proves nothing. */
function readAnswer(
  agent: SignInAgent,
  read: (result: CommandResult) => AgentSignIn,
  result: CommandResult,
  env: Env,
): AgentSignIn {
  const answer = read(result);
  return answer === "not-signed-in" && agent.loginOptional?.(env) ? "unknown" : answer;
}

/** Whether the agent CLI has a login (an API key or token in `env` counts). */
export function signInOf(
  agent: SignInAgent,
  command: string,
  env: Env,
  deps: SignInDeps = {},
): AgentSignIn {
  const known = signInWithoutCommand(agent, env, deps);
  if (known || !agent.status) return known ?? "unknown";
  const { args, read } = agent.status;
  return readAnswer(agent, read, (deps.run ?? defaultRun)(command, args, env), env);
}

/** Answers per distinct command and environment, for one doctor run. */
export type SignInCache = Map<string, Promise<AgentSignIn>>;

/** {@link signInOf} for readiness checks: asynchronous, and asked once per `cache`. */
export function probeSignIn(
  agent: SignInAgent,
  command: string,
  env: Env,
  deps: SignInDeps,
  cache: SignInCache,
): Promise<AgentSignIn> {
  const known = signInWithoutCommand(agent, env, deps);
  if (known || !agent.status) return Promise.resolve(known ?? "unknown");
  const { args, read } = agent.status;
  const entries = Object.entries(env).sort(([a], [b]) => a.localeCompare(b));
  const key = JSON.stringify([command, args, entries]);
  let answer = cache.get(key);
  if (!answer) {
    const run = deps.run ?? defaultRunAsync;
    answer = Promise.resolve(run(command, args, env)).then((result) =>
      readAnswer(agent, read, result, env),
    );
    cache.set(key, answer);
  }
  return answer;
}
