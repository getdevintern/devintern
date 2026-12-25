/**
 * Undo Bun's automatic `.env` loading.
 *
 * Bun copies `.env`, `.env.local`, `.env.<NODE_ENV>`, … from the working
 * directory into `process.env` before any CLI code runs, and the installed
 * binary's shebang cannot portably turn that off. The project controls those
 * files, so runs that skip the project `.env` must not see their values.
 *
 * The values are removed in place rather than by re-executing with
 * `--no-env-file`: a re-exec closes the result pipe the worker opens for its
 * children (`DEVINTERN_RESULT_FD`).
 *
 * `Bun.spawn` without an `env` option gives the child the environment Bun
 * started with, including the removed values. Always pass `env: process.env`.
 * `child_process` reads `process.env` and is not affected.
 */

import { spawnSync } from "child_process";
import { readdirSync, readFileSync } from "fs";

/** Values Bun loaded from project files. */
const autoloaded: Record<string, string> = {};

/** Names in the environment this process was started with, where the OS exposes it. */
function startEnvironmentKeys(platform: string): Set<string> | null {
  if (platform !== "linux") return null;
  try {
    const entries = readFileSync("/proc/self/environ", "utf8").split("\0");
    return new Set(entries.map((entry) => entry.slice(0, entry.indexOf("="))));
  } catch {
    return null;
  }
}

/** The environment of a fresh Bun process started here with `env`. */
function probeBunEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const script = "process.stdout.write('\\n' + JSON.stringify(process.env))";
  const result = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf8" });
  try {
    return JSON.parse(result.stdout.slice(result.stdout.lastIndexOf("\n") + 1));
  } catch {
    // Guessing could let a project value through, so stop instead.
    throw new Error(
      `Could not check which variables Bun loaded from the .env files in ${process.cwd()}. ` +
        "Run devintern from another directory of the project.",
    );
  }
}

/** Copy of `process.env` without `keys`. */
function envWithout(keys: Iterable<string>): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of keys) delete env[key];
  return env;
}

/**
 * Find the auto-loaded keys by asking Bun itself, so its own parsing and
 * `$VAR` expansion decide. An exported variable that equals the file's value
 * cannot be told apart here and counts as auto-loaded.
 */
function probeAutoloadedKeys(): string[] {
  const { NODE_ENV, BUN_ENV } = process.env;
  // NODE_ENV picks the files, and may itself come from one: try both.
  const defined = { ...probeBunEnv({}), ...probeBunEnv({ NODE_ENV, BUN_ENV }) };
  const candidates = Object.keys(defined).filter((key) => process.env[key] !== undefined);
  if (candidates.length === 0) return [];

  const loaded = probeBunEnv(envWithout(candidates));
  const keys = candidates.filter((key) => loaded[key] === process.env[key]);
  // The rest are exported, or were expanded from an exported variable that the
  // probe above left out. Check each with the others in place.
  for (const key of candidates.filter((candidate) => !keys.includes(candidate))) {
    if (probeBunEnv(envWithout([...keys, key]))[key] === process.env[key]) keys.push(key);
  }
  return keys;
}

/** Keys of `process.env` that Bun loaded from `.env*` files in the working directory. */
export function findAutoloadedKeys(platform: string = process.platform): string[] {
  // `bun --env-file=…` replaces the automatic files with ones the user chose.
  if (process.execArgv.some((arg) => arg.startsWith("--env-file"))) return [];
  if (!readdirSync(process.cwd()).some((name) => /^\.env(\.|$)/.test(name))) return [];

  const startKeys = startEnvironmentKeys(platform);
  if (startKeys) return Object.keys(process.env).filter((key) => !startKeys.has(key));
  return process.execArgv.includes("--no-env-file") ? [] : probeAutoloadedKeys();
}

/** Take the auto-loaded values out of `process.env`, remembering them for a restore. */
export function hideAutoloadedEnv(): void {
  for (const key of findAutoloadedKeys()) {
    autoloaded[key] = process.env[key] as string;
    delete process.env[key];
  }
}

/** Whether Bun loaded anything from the working directory's `.env*` files. */
export function hasAutoloadedEnv(): boolean {
  return Object.keys(autoloaded).length > 0;
}

/**
 * Put hidden values back, for runs that do read the project `.env`.
 *
 * Never the workspace location: it decides which checkouts are registered and
 * where credentials are read from, so a project must not choose it.
 */
export function restoreAutoloadedEnv(): void {
  delete autoloaded.DEVINTERN_WORKSPACE_DIR;
  for (const [key, value] of Object.entries(autoloaded)) process.env[key] ??= value;
}

/**
 * Run a workspace lookup without the project's values in `process.env`.
 *
 * They return only when the lookup finds nothing (null) and they were visible
 * before; a run that takes its settings from the workspace never sees them.
 */
export async function withoutAutoloadedEnv<T>(lookup: () => Promise<T | null>): Promise<T | null> {
  const visible = Object.entries(autoloaded).filter(([key, value]) => process.env[key] === value);
  for (const [key] of visible) delete process.env[key];
  const found = await lookup();
  if (found === null) {
    for (const [key, value] of visible) process.env[key] ??= value;
  }
  return found;
}
