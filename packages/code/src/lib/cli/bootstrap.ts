import { existsSync, renameSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { config } from "dotenv";
import { createDefaultSupabaseAuthConfig } from "@devintern/auth";
import { LicenseCheckError, requireLicense } from "@devintern/license-check";
import type { LicenseCheckResult } from "@devintern/license-check";
import { findEnvFile, maybeOfferCliUpdate } from "@devintern/utils";
import { isAutomatedEnvironment } from "../config/env-detector";
import { isWorkerSubprocess, resolveRuntimeStateDir } from "../config/config-dir";
import { isInteractive } from "../init/wizard";
import { flushAnalytics } from "../observability/analytics";
import { initSentryOnce } from "../observability/sentry-init";

// Version is injected at build time via --define flag, or read from package.json in dev
declare const __VERSION__: string;
export const VERSION = typeof __VERSION__ !== "undefined" ? __VERSION__ : "0.0.0";

let loadedEnvPath: string | null = null;

// Directory of the entrypoint module (`src/` in dev, `dist/` when bundled). The
// package-level `.env` fallback is relative to the entry so the lookup stays
// stable now that environment loading lives outside `src/index.ts`.
let entryDir: string | undefined;

/** Record the entry module's directory for the package-level `.env` fallback. */
export function setEnvironmentEntryDir(dir: string): void {
  entryDir = dir;
}

/** Path of the `.env` file loaded by the most recent {@link loadEnvironment}. */
export function getLoadedEnvPath(): string | null {
  return loadedEnvPath;
}

/**
 * Read `--env-file` from raw argv before Commander parses it.
 *
 * The task-run entrypoint loads environment variables before Commander runs,
 * so it cannot use `program.opts().envFile` at that point. Resolving the flag
 * early lets the explicit file be the only `.env` source instead of merging on
 * top of the implicit project file.
 *
 * Supports both `--env-file <path>` and `--env-file=<path>`.
 *
 * @param argv - Process argv (including the executable and script path)
 * @returns The requested env file path, or `undefined` when the flag is absent
 */
export function findEnvFileArg(argv: readonly string[]): string | undefined {
  const flag = "--env-file";
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    // Everything after `--` is positional, so a later `--env-file` is a task
    // key rather than an option.
    if (arg === "--") return undefined;
    if (arg === flag) {
      const value = argv[index + 1];
      // A leading dash means the path is missing (Commander will report it);
      // treat it as absent so the normal parse error surfaces.
      return value !== undefined && !value.startsWith("-") ? value : undefined;
    }
    if (arg?.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1);
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

/**
 * Load environment variables from standard locations or a custom file.
 *
 * Searches upward from the current working directory for the nearest plain
 * `.env`, then falls back to the home and package directories. A checkout's
 * legacy `.devintern-code/.env` is not read: it is moved into the workspace
 * on first run (`migrateLegacyCheckout`), and registered checkouts take
 * their settings from the workspace.
 *
 * @param envFile - Optional explicit `.env` path (exits on missing file)
 * @returns Path to the loaded .env file, or `null` if none was found
 */
export function loadEnvironment(
  envFile?: string,
  options: { skipProjectEnv?: boolean } = {},
): string | null {
  loadedEnvPath = loadEnvironmentInner(envFile, options.skipProjectEnv ?? false);
  // Sentry reads SENTRY_DISABLED from process.env, so initialize only after .env
  // loading has had its chance to populate it.
  initSentryOnce(`code@${VERSION}`);
  return loadedEnvPath;
}

function loadEnvironmentInner(envFile: string | undefined, skipProjectEnv: boolean): string | null {
  // If user specified a custom env file, use that first
  if (envFile) {
    const customEnvPath = resolve(envFile);
    if (existsSync(customEnvPath)) {
      // The task-run CLI resolves `--env-file` from argv before loading
      // anything (see `findEnvFileArg`), so the explicit file is the only
      // `.env` source: the implicit project `.env` is never loaded alongside
      // it. `override` additionally makes its values win over ambient shell
      // variables, matching the documented search order (`--env-file` first).
      config({ path: customEnvPath, override: true });
      console.log(`📁 Loaded environment from custom file: ${customEnvPath}`);
      return customEnvPath;
    }
    console.error(`❌ Specified .env file not found: ${customEnvPath}`);
    process.exit(1);
  }

  // A workspace task already receives its composed credentials from the
  // worker. Do not fill missing keys from the checkout's local config.
  if (isWorkerSubprocess() || skipProjectEnv) return null;

  // Otherwise, search upward from cwd for the nearest .env file
  const envPath = findEnvFile();

  if (envPath) {
    const { DEVINTERN_WORKSPACE_DIR: workspaceDir } = process.env;
    config({ path: envPath });
    // A project must not choose the workspace that later lookups take
    // registrations and credentials from (see `restoreAutoloadedEnv`).
    if (workspaceDir === undefined) delete process.env.DEVINTERN_WORKSPACE_DIR;
    return envPath;
  }

  // Final fallback: home directory and package directory
  const fallbackPaths = [
    resolve(process.env.HOME || "~", ".env"),
    resolve(entryDir ?? dirname(fileURLToPath(import.meta.url)), "..", ".env"),
  ];

  for (const fallbackPath of fallbackPaths) {
    if (existsSync(fallbackPath)) {
      config({ path: fallbackPath });
      return fallbackPath;
    }
  }

  return null;
}

/** Build Supabase auth config pointing at the project session file. */
export function loadSupabaseConfig(configDir: string = resolveRuntimeStateDir()) {
  return createDefaultSupabaseAuthConfig(join(configDir, ".auth-session.json"));
}

/**
 * Enforce a license result inside the CLI. `requireLicense` throws a
 * `LicenseCheckError` on failure (library code must never kill the host
 * process); the CLI converts that into the supplied exit code (1 by default,
 * or `AUTOMATION_ACCESS_EXIT_CODE` when a parent worker should defer the task)
 * after the failure details were already printed to stderr. The exit flushes
 * pending analytics so events captured earlier in the run (e.g. `cli_run`) are
 * not dropped.
 */
export async function enforceLicenseOrExit(
  result: LicenseCheckResult,
  exitCode = 1,
): Promise<void> {
  try {
    requireLicense(result);
  } catch (error) {
    if (error instanceof LicenseCheckError) await flushAnalyticsAndExit(exitCode);
    throw error;
  }
}

/** Flush pending analytics, then exit with `exitCode`. */
export async function flushAnalyticsAndExit(exitCode: number): Promise<never> {
  await flushAnalytics();
  process.exit(exitCode);
}

/**
 * Check npm for a newer global `@getdevintern/code` and offer/apply an update.
 * Non-interactive sessions skip install by default (see `@devintern/utils`).
 */
export async function checkForCliUpdate(): Promise<void> {
  await maybeOfferCliUpdate({
    packageName: "@getdevintern/code",
    binName: "devintern",
    currentVersion: VERSION,
    isInteractive: isInteractive(process.argv, process.stdin) && !isAutomatedEnvironment(),
    noUpdateEnv: "DEVINTERN_NO_UPDATE",
    autoUpdateEnv: "DEVINTERN_AUTO_UPDATE",
  });
}

/**
 * Rename legacy `.claude-intern` project config to `.devintern-code` once.
 */
export function migrateLegacyConfigDir(): void {
  const cwd = process.cwd();
  const newDir = resolve(cwd, ".devintern-code");
  const oldDir = resolve(cwd, ".claude-intern");

  if (existsSync(newDir)) return;
  if (existsSync(oldDir)) {
    try {
      renameSync(oldDir, newDir);
      console.log(`ℹ️  Migrated legacy config directory: .claude-intern → .devintern-code`);
    } catch (error) {
      console.warn(
        `⚠️  Failed to migrate legacy config directory .claude-intern: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
}
