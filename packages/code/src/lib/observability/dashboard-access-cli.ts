/**
 * `devintern worker access token create|list|revoke` — manage dashboard
 * access tokens for scripts (`Authorization: Bearer <token>`).
 *
 * The token value is printed once, by `create`; `list` and `revoke` never
 * show it, and nothing logs it. Tokens live hashed in the workspace DB, so
 * these commands need neither a running worker nor a license check.
 */

import { existsSync } from "fs";
import { dirname, resolve } from "path";
import { parseArgs } from "util";

import {
  AccessTokenStore,
  accessTokenStatus,
  MAX_ACCESS_TOKEN_LABEL_CHARS,
} from "../state/access-tokens";
import type { AccessToken } from "../state/access-tokens";
import { resolveWorkspaceDir, workspaceConfigPath } from "../workspace/paths";
import { DASHBOARD_ACCESS_LEVELS, isDashboardAccessLevel } from "./dashboard-access";
import type { DashboardAccessLevel } from "./dashboard-access";
import { resolveDashboardQueueDbPath } from "./dashboard-db";

export const WORKER_ACCESS_USAGE = [
  "Usage: devintern worker access token <command> [options]",
  "",
  "Manage dashboard access tokens. Scripts send one as",
  "`Authorization: Bearer <token>` to the dashboard API (still through an",
  "allowed Host: localhost, Tailscale Serve, or [dashboard].allowed_origins).",
  "",
  "Commands:",
  "  create --level <read|act|admin> --label <text> [--expires <duration>]",
  "                      Create a token and print it once (durations: 30m, 12h, 30d, 4w)",
  "  list                List tokens (never their values)",
  "  revoke <id>         Revoke a token",
  "",
  "Options:",
  "  --json              Print one JSON document on stdout",
  "  --workspace <path>  Use this workspace.toml (default: ~/.devintern/)",
  "  -h, --help          Show this help",
].join("\n");

const DURATION_UNITS_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** Parse `30m`, `12h`, `30d`, `4w` into milliseconds; null when malformed. */
export function parseTokenDuration(value: string): number | null {
  const match = /^([1-9][0-9]{0,5})([mhdw])$/.exec(value.trim());
  return match ? Number(match[1]) * DURATION_UNITS_MS[match[2]] : null;
}

type AccessCommand =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "create";
      level: DashboardAccessLevel;
      label: string;
      expiresInMs: number | null;
      json: boolean;
      workspacePath?: string;
    }
  | { kind: "list"; json: boolean; workspacePath?: string }
  | { kind: "revoke"; id: string; json: boolean; workspacePath?: string };

function parseStrict(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      level: { type: "string" },
      label: { type: "string" },
      expires: { type: "string" },
      json: { type: "boolean" },
      workspace: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}

function parseCreate(
  values: ReturnType<typeof parseStrict>["values"],
  common: { json: boolean; workspacePath?: string },
): AccessCommand {
  if (!isDashboardAccessLevel(values.level)) {
    return {
      kind: "error",
      message: `--level must be one of ${DASHBOARD_ACCESS_LEVELS.join(", ")}.`,
    };
  }
  const label = values.label?.trim() ?? "";
  if (!label) return { kind: "error", message: "--label is required (what the token is for)." };
  if (label.length > MAX_ACCESS_TOKEN_LABEL_CHARS || /[\r\n]/.test(label)) {
    return {
      kind: "error",
      message: `--label must be one line of at most ${MAX_ACCESS_TOKEN_LABEL_CHARS} chars.`,
    };
  }
  let expiresInMs: number | null = null;
  if (values.expires !== undefined) {
    expiresInMs = parseTokenDuration(values.expires);
    if (expiresInMs === null) {
      return { kind: "error", message: "--expires must look like 30m, 12h, 30d, or 4w." };
    }
  }
  return { kind: "create", level: values.level, label, expiresInMs, ...common };
}

/** Parse `worker access …` arguments (pure, for tests). */
export function parseWorkerAccessArgs(args: string[]): AccessCommand {
  let parsed: ReturnType<typeof parseStrict>;
  try {
    parsed = parseStrict(args);
  } catch (cause) {
    return { kind: "error", message: (cause as Error).message };
  }
  const { values, positionals } = parsed;
  if (values.help || positionals.length === 0) return { kind: "help" };
  const [noun, verb, ...rest] = positionals;
  if (noun !== "token") return { kind: "error", message: `unknown command "${noun}".` };
  const common = { json: values.json ?? false, workspacePath: values.workspace };
  if (verb === "create" && rest.length === 0) return parseCreate(values, common);
  if (verb === "list" && rest.length === 0) return { kind: "list", ...common };
  if (verb === "revoke") {
    if (rest.length !== 1 || !rest[0].trim()) {
      return { kind: "error", message: "token revoke takes exactly one token id." };
    }
    return { kind: "revoke", id: rest[0].trim(), ...common };
  }
  return { kind: "error", message: `unknown token command "${verb ?? ""}".` };
}

function tokenJson(token: AccessToken, now: number) {
  return {
    id: token.id,
    label: token.label,
    level: token.level,
    status: accessTokenStatus(token, now),
    createdAt: new Date(token.createdAt).toISOString(),
    lastUsedAt: token.lastUsedAt === null ? null : new Date(token.lastUsedAt).toISOString(),
    expiresAt: token.expiresAt === null ? null : new Date(token.expiresAt).toISOString(),
    revokedAt: token.revokedAt === null ? null : new Date(token.revokedAt).toISOString(),
  };
}

function tokenLine(token: AccessToken, now: number): string {
  const used =
    token.lastUsedAt === null
      ? "never used"
      : `last used ${new Date(token.lastUsedAt).toISOString()}`;
  const expires =
    token.expiresAt === null ? "no expiry" : `expires ${new Date(token.expiresAt).toISOString()}`;
  return `  ${token.id}  ${token.level.padEnd(5)}  ${accessTokenStatus(token, now).padEnd(7)}  ${token.label}  (${used}, ${expires})`;
}

export interface WorkerAccessIo {
  log?: (message: string) => void;
  error?: (message: string) => void;
  now?: () => number;
}

/**
 * Run `devintern worker access …`.
 *
 * @returns Process exit code
 */
export function runWorkerAccess(args: string[], io: WorkerAccessIo = {}): number {
  const log = io.log ?? ((message: string) => console.log(message));
  const error = io.error ?? ((message: string) => console.error(message));
  const now = io.now ?? Date.now;
  const command = parseWorkerAccessArgs(args);
  if (command.kind === "help") {
    log(WORKER_ACCESS_USAGE);
    return 0;
  }
  if (command.kind === "error") {
    error(`❌ ${command.message}`);
    error("   Run `devintern worker access --help` for usage.");
    return 1;
  }
  const workspaceDir = command.workspacePath
    ? dirname(resolve(command.workspacePath))
    : resolveWorkspaceDir();
  const configPath = command.workspacePath
    ? resolve(command.workspacePath)
    : workspaceConfigPath(workspaceDir);
  if (!existsSync(configPath)) {
    error(`❌ No workspace.toml at ${configPath}. Set up the worker first: devintern worker init`);
    return 1;
  }
  const store = new AccessTokenStore(resolveDashboardQueueDbPath(workspaceDir), { now });
  try {
    return runCommand(command, store, { log, error, now });
  } catch (cause) {
    error(`❌ ${(cause as Error).message}`);
    return 1;
  } finally {
    store.close();
  }
}

function runCommand(
  command: Exclude<AccessCommand, { kind: "help" | "error" }>,
  store: AccessTokenStore,
  io: Required<WorkerAccessIo>,
): number {
  const now = io.now();
  if (command.kind === "create") {
    const created = store.create({
      label: command.label,
      level: command.level,
      expiresAt: command.expiresInMs === null ? null : now + command.expiresInMs,
    });
    if (command.json) {
      io.log(JSON.stringify({ ...tokenJson(created, now), token: created.token }));
      return 0;
    }
    io.log(`✅ Created ${created.level} token ${created.id} (${created.label}).`);
    io.log("");
    io.log(`   ${created.token}`);
    io.log("");
    io.log("   Copy it now: it is not shown again. Send it as `Authorization: Bearer <token>`.");
    io.log(`   Revoke it with: devintern worker access token revoke ${created.id}`);
    return 0;
  }
  if (command.kind === "list") {
    const tokens = store.list();
    if (command.json) {
      io.log(JSON.stringify({ tokens: tokens.map((token) => tokenJson(token, now)) }));
    } else if (tokens.length === 0) {
      io.log(
        "No access tokens. Create one with: devintern worker access token create --level read --label <text>",
      );
    } else {
      io.log("Access tokens:");
      for (const token of tokens) io.log(tokenLine(token, now));
    }
    return 0;
  }
  const revoked = store.revoke(command.id);
  if (!revoked) {
    if (command.json)
      io.log(JSON.stringify({ id: command.id, revoked: false, error: "not found" }));
    io.error(
      `❌ No access token with id ${command.id}. List them with: devintern worker access token list`,
    );
    return 1;
  }
  if (command.json) {
    io.log(
      JSON.stringify({
        ...tokenJson(revoked.token, now),
        revoked: true,
        alreadyRevoked: revoked.alreadyRevoked,
      }),
    );
  } else {
    io.log(
      revoked.alreadyRevoked
        ? `ℹ️  Token ${command.id} was already revoked.`
        : `✅ Revoked token ${command.id} (${revoked.token.label}).`,
    );
  }
  return 0;
}
