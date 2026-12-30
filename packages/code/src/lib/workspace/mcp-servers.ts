/**
 * `[mcp_servers.<name>]` tables in `workspace.toml`: extra MCP servers that
 * worker task runs get, for context a ticket does not carry (designs, docs,
 * error trackers, logs). Not to be confused with `[mcp]`, the settings of the
 * `devintern mcp` server (`mcp-settings.ts`).
 *
 * ```toml
 * [mcp_servers.designs]
 * command = "npx"
 * args = ["-y", "<package that starts the server over stdio>"]
 * env = ["FIGMA_API_KEY"]            # names only; the value stays in the workspace env
 * tools = ["get_figma_data"]         # denied unless listed
 * # allow_all_tools = true           # explicit opt-in to every tool of the server
 * repos = ["web"]                    # optional; default is every repo
 * ```
 *
 * The table holds no secret values: `env` names variables that the run's
 * environment (workspace `.env`, repo `env_file`, `[repos.env]`) already holds.
 * Each run reads the file when it starts, so an edit applies to the next run.
 */

import { existsSync, readFileSync } from "fs";

import { asTable, readOptionalBoolean, readString, readStringList } from "./config-readers";
import { workspaceConfigPath } from "./paths";
import { parseToml } from "./toml";

/** One declared MCP server for worker runs. */
export interface WorkerMcpServer {
  /** Table key; becomes the harness's server name (`mcp__<name>__<tool>`). */
  name: string;
  command: string;
  args: string[];
  /** Names of environment variables passed to the server; values are looked up per run. */
  env: string[];
  /** Tools the agent may call, or `"all"` when the server opts in to every tool. */
  tools: readonly string[] | "all";
  /** `[[repos]]` names the server applies to; empty means every repo. */
  repos: string[];
}

const SERVER_KEYS = new Set(["command", "args", "env", "tools", "allow_all_tools", "repos"]);
/** Same character set the harness accepts for server names; `__` would blur `mcp__<server>__<tool>`. */
const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function readTools(
  table: Record<string, unknown>,
  label: string,
  errors: string[],
): readonly string[] | "all" | undefined {
  const allowAll = readOptionalBoolean(table, "allow_all_tools", label, errors);
  const listed = readStringList(table, "tools", label, errors);
  if (allowAll === true && table.tools !== undefined) {
    errors.push(`${label}: set either tools or allow_all_tools = true, not both.`);
    return undefined;
  }
  if (allowAll === true) return "all";
  if (listed.length === 0) {
    errors.push(
      `${label}: tools are denied unless listed. Set tools = ["<tool name>"], or ` +
        "allow_all_tools = true to allow every tool of this server (an empty list does not).",
    );
    return undefined;
  }
  for (const tool of listed) {
    if (!TOOL_NAME.test(tool)) {
      errors.push(`${label}.tools: "${tool}" is not a tool name (letters, digits, "_", "-", ".").`);
    }
  }
  return listed;
}

function readEnvNames(table: Record<string, unknown>, label: string, errors: string[]): string[] {
  if (table.env !== undefined && !Array.isArray(table.env)) {
    errors.push(
      `${label}.env must be a list of variable names, not values: env = ["FIGMA_TOKEN"]. ` +
        "Keep the value in the workspace .env (or the repo's env file).",
    );
    return [];
  }
  const names = readStringList(table, "env", label, errors);
  for (const name of names) {
    if (!ENV_NAME.test(name)) {
      errors.push(
        `${label}.env: "${name}" is not a variable name. List names only; never put a secret value in workspace.toml.`,
      );
    }
  }
  return names;
}

function parseServer(
  name: string,
  value: unknown,
  repoNames: ReadonlySet<string>,
  errors: string[],
): WorkerMcpServer | undefined {
  const label = `[mcp_servers.${name}]`;
  if (!SERVER_NAME.test(name) || name.includes("__")) {
    errors.push(
      `${label}: server names use letters, digits, "-" and "_" (no "__"), for example "figma".`,
    );
    return undefined;
  }
  const table = asTable(value, label, errors);
  for (const key of Object.keys(table)) {
    if (!SERVER_KEYS.has(key)) {
      errors.push(`${label}.${key} is not supported; known keys: ${[...SERVER_KEYS].join(", ")}.`);
    }
  }
  const before = errors.length;
  const command = readString(table, "command", label, errors);
  if (table.command === undefined) {
    errors.push(
      `${label}.command is required (the program that starts the MCP server over stdio).`,
    );
  }
  const args = readStringList(table, "args", label, errors);
  const env = readEnvNames(table, label, errors);
  const tools = readTools(table, label, errors);
  const repos = readStringList(table, "repos", label, errors);
  for (const repo of repos) {
    if (!repoNames.has(repo)) {
      const known = [...repoNames].join(", ") || "none registered";
      errors.push(`${label}.repos: unknown repo "${repo}" (known: ${known}).`);
    }
  }
  if (command === undefined || tools === undefined || errors.length > before) return undefined;
  return { name, command, args, env, tools, repos };
}

/**
 * Parse the `[mcp_servers]` tables of a `workspace.toml` document.
 *
 * @param value - The raw `mcp_servers` value from the parsed TOML document
 * @param repoNames - Registered `[[repos]]` names a server's `repos` may use
 * @param errors - Collects every validation problem
 * @returns The valid servers, in file order
 */
export function parseMcpServers(
  value: unknown,
  repoNames: ReadonlySet<string>,
  errors: string[],
): WorkerMcpServer[] {
  const tables = asTable(value, "[mcp_servers]", errors);
  const servers: WorkerMcpServer[] = [];
  for (const [name, entry] of Object.entries(tables)) {
    const server = parseServer(name, entry, repoNames, errors);
    if (server) servers.push(server);
  }
  return servers;
}

/** Whether a server applies to a repo (no `repos` list means every repo). */
export function mcpServerAppliesToRepo(server: WorkerMcpServer, repoName: string): boolean {
  return server.repos.length === 0 || server.repos.includes(repoName);
}

/** {@link loadWorkerMcpServers} result: the servers, or why they could not be read. */
export type WorkerMcpServersResult =
  | { ok: true; servers: WorkerMcpServer[] }
  | { ok: false; error: string };

/** Names of the `[[repos]]` entries in a parsed document (entries that are not tables are skipped). */
function documentRepoNames(document: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  if (!Array.isArray(document.repos)) return names;
  for (const entry of document.repos) {
    const name = (entry as { name?: unknown } | null)?.name;
    if (typeof name === "string") names.add(name.trim());
  }
  return names;
}

/**
 * Read the `[mcp_servers]` tables from the workspace's `workspace.toml`. A
 * missing file means no servers; an unparsable file or an invalid entry is an
 * error, so a mistyped allow-list is never replaced by a looser reading.
 *
 * @param workspaceDir - Workspace home
 */
export function loadWorkerMcpServers(workspaceDir: string): WorkerMcpServersResult {
  const configPath = workspaceConfigPath(workspaceDir);
  if (!existsSync(configPath)) return { ok: true, servers: [] };
  let document: Record<string, unknown>;
  try {
    document = parseToml(readFileSync(configPath, "utf8"));
  } catch (error) {
    return { ok: false, error: `Could not read ${configPath}: ${(error as Error).message}` };
  }
  const errors: string[] = [];
  const servers = parseMcpServers(document.mcp_servers, documentRepoNames(document), errors);
  if (errors.length > 0) return { ok: false, error: `Invalid ${configPath}: ${errors.join(" ")}` };
  return { ok: true, servers };
}
