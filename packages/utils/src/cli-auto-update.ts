/**
 * Shared CLI self-update check for `devintern` and `devpm`.
 *
 * Fetches the latest version from the npm registry, optionally prompts (or
 * auto-installs), and re-execs the process so the user runs the new binary.
 *
 * Policy:
 * - Interactive TTY: offer update (prompt)
 * - Non-interactive (CI, workers, scripts): skip install (safe default);
 *   print a one-line notice at most once per check window
 * - Opt-out: `DEVINTERN_NO_UPDATE=1` / `DEVPM_NO_UPDATE=1`, or `--no-update`
 * - Opt-in auto install when non-interactive: `DEVINTERN_AUTO_UPDATE=1` /
 *   `DEVPM_AUTO_UPDATE=1`
 *
 * Only global npm/bun installs are updated. Monorepo checkouts, `bun link`,
 * and local `node_modules` installs are ignored.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";

/** How the running binary appears to have been installed. */
export type InstallKind = "npm-global" | "bun-global" | "local" | "unknown";

export type CliUpdateConfig = {
  /** npm package name, e.g. `@getdevintern/code`. */
  packageName: string;
  /** CLI binary name shown in messages, e.g. `devintern`. */
  binName: string;
  /** Currently running version (from build define or package.json). */
  currentVersion: string;
  /** Whether a confirmation prompt is allowed (TTY + not automated). */
  isInteractive: boolean;
  /** Optional confirm callback; defaults to a stdin Y/n prompt. */
  confirm?: (message: string) => Promise<boolean>;
  /** argv used for flag detection and re-exec (defaults to `process.argv`). */
  argv?: string[];
  /** Absolute path of the running script (`process.argv[1]`). */
  scriptPath?: string;
  /** Env vars to read (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Package-specific opt-out env var, e.g. `DEVINTERN_NO_UPDATE`. */
  noUpdateEnv?: string;
  /** Package-specific auto-update env var, e.g. `DEVINTERN_AUTO_UPDATE`. */
  autoUpdateEnv?: string;
  /**
   * Install without prompting in non-interactive sessions, without requiring
   * the auto-update env var. Used by the worker daemon's idle self-update
   * path, which has already decided (config + idle) that installing is safe.
   */
  autoInstall?: boolean;
  /** Override home directory (tests). */
  homeDir?: string;
  /** Override cache file path (tests). */
  cachePath?: string;
  /** Minimum ms between registry checks (default 24h). */
  checkIntervalMs?: number;
  /** Registry fetch timeout in ms (default 3000). */
  fetchTimeoutMs?: number;
  /** Injected fetch (tests). */
  fetchFn?: typeof fetch;
  /** Injected installer (tests); return true on success. */
  installFn?: (opts: {
    packageManager: "npm" | "bun";
    packageName: string;
    version: string;
  }) => boolean | Promise<boolean>;
  /** Injected re-exec (tests); return without exiting to keep tests alive. */
  reexecFn?: (argv: string[]) => void;
  /** Injected logger (tests). */
  log?: (message: string) => void;
  /** Skip install-kind detection and force a kind (tests). */
  installKind?: InstallKind;
  /** Wall-clock now (tests). */
  now?: () => number;
};

type CacheEntry = {
  checkedAt: number;
  latestVersion?: string;
  declinedVersion?: string;
  notifiedVersion?: string;
};

type UpdateCache = Record<string, CacheEntry>;

const DEFAULT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 3000;
/** Upper bound for one `npm/bun install -g` before it is considered hung. */
const DEFAULT_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const NPM_LATEST_URL = (packageName: string) => `https://registry.npmjs.org/${packageName}/latest`;

/**
 * Compare two semver strings (major.minor.patch). Prerelease/build metadata
 * on either side is ignored. Returns true when `latest` is strictly newer.
 */
export function isNewerVersion(latest: string, current: string): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left > right) return true;
    if (left < right) return false;
  }
  return false;
}

/**
 * Parse a semver-ish version into `[major, minor, patch]`.
 * Returns null when the string is not a usable version.
 */
export function parseSemver(version: string): [number, number, number] | null {
  const cleaned = version.trim().replace(/^v/i, "").split("-")[0]?.split("+")[0];
  if (!cleaned) return null;
  const parts = cleaned.split(".");
  if (parts.length < 2) return null;
  const nums = [parts[0], parts[1], parts[2] ?? "0"].map((p) => Number.parseInt(p ?? "", 10));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return [nums[0]!, nums[1]!, nums[2]!];
}

/**
 * Classify how the running script was installed.
 *
 * Global bun installs live under the Bun install/cache directory. Global npm installs
 * typically live under a `.../lib/node_modules/@scope/pkg` prefix. Monorepo
 * sources and local project `node_modules` are treated as local (no update).
 */
export function detectInstallKind(options: {
  scriptPath: string;
  packageName: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): InstallKind {
  const scriptPath = options.scriptPath.trim();
  if (!scriptPath) return "unknown";

  let resolved: string;
  try {
    const path = resolve(scriptPath);
    // Global launchers are symlinks. Following them also keeps `bun link`
    // pointed at a source checkout classified as local.
    resolved = existsSync(path) ? realpathSync(path) : path;
  } catch {
    return "unknown";
  }

  // Source / linked monorepo paths
  if (/[/\\]packages[/\\](code|pm)[/\\]/.test(resolved)) {
    return "local";
  }

  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const bunRoots = [
    join(home, ".bun"),
    join(env.XDG_CACHE_HOME ?? join(home, ".cache"), ".bun"),
    ...(env.BUN_INSTALL ? [env.BUN_INSTALL] : []),
  ];
  if (
    bunRoots.some((root) => {
      const globalRoot = join(root, "install", "global");
      return resolved === globalRoot || resolved.startsWith(globalRoot + sep);
    })
  ) {
    return "bun-global";
  }

  const pkgMarker = `${sep}node_modules${sep}${options.packageName}${sep}`;
  const pkgMarkerAlt = `/node_modules/${options.packageName}/`;
  const hasPackageMarker = resolved.includes(pkgMarker) || resolved.includes(pkgMarkerAlt);

  // Classic npm global prefix: .../lib/node_modules/@scope/pkg/...
  if (
    hasPackageMarker &&
    (/[/\\]lib[/\\]node_modules[/\\]/.test(resolved) ||
      /[/\\]npm[/\\]node_modules[/\\]/.test(resolved))
  ) {
    return "npm-global";
  }

  // Local project install or anything else under node_modules
  if (hasPackageMarker || resolved.includes(`${sep}node_modules${sep}`)) {
    return "local";
  }

  // `bun run src/index.ts` / direct source execution
  if (resolved.endsWith(".ts") || resolved.endsWith(".tsx")) {
    return "local";
  }

  return "unknown";
}

/**
 * Whether argv/env say to skip the update check entirely.
 */
export function shouldSkipUpdateCheck(options: {
  argv: string[];
  env: NodeJS.ProcessEnv;
  noUpdateEnv?: string;
}): boolean {
  const { argv, env, noUpdateEnv } = options;
  if (argv.includes("--no-update")) return true;
  if (argv.includes("--help") || argv.includes("-h")) return true;
  if (argv.includes("--version") || argv.includes("-V")) return true;

  if (env.DEVINTERN_NO_UPDATE === "1" || env.DEVINTERN_NO_UPDATE === "true") {
    return true;
  }
  if (noUpdateEnv) {
    const value = env[noUpdateEnv];
    if (value === "1" || value === "true") return true;
  }
  return false;
}

/**
 * Fetch the `latest` version string from the npm registry.
 * Returns null on any failure (network, parse, timeout).
 */
export async function fetchLatestVersion(
  packageName: string,
  options?: {
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<string | null> {
  const fetchFn = options?.fetchFn ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(NPM_LATEST_URL(packageName), {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { version?: unknown };
    return typeof body.version === "string" ? body.version : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function defaultCachePath(homeDir: string): string {
  return join(homeDir, ".devintern", "update-check.json");
}

function readCache(cachePath: string): UpdateCache {
  try {
    if (!existsSync(cachePath)) return {};
    const raw = readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as UpdateCache;
  } catch {
    return {};
  }
}

function writeCache(cachePath: string, cache: UpdateCache): void {
  try {
    mkdirSync(resolve(cachePath, ".."), { recursive: true });
    writeFileSync(cachePath, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
  } catch {
    // Cache is best-effort; never fail the CLI for this.
  }
}

/**
 * The latest published version of `packageName`: from the shared update-check
 * cache while it is fresh, otherwise from the npm registry (bounded by
 * `fetchTimeoutMs`), updating the cache. A failed fetch counts as a check and
 * falls back to the cached version.
 *
 * Never throws; null when no version is known.
 */
export async function getLatestCliVersion(options: {
  packageName: string;
  homeDir?: string;
  cachePath?: string;
  checkIntervalMs?: number;
  fetchTimeoutMs?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
}): Promise<string | null> {
  const now = options.now ?? Date.now;
  const cachePath = options.cachePath ?? defaultCachePath(options.homeDir ?? homedir());
  const cache = readCache(cachePath);
  const entry = cache[options.packageName] ?? { checkedAt: 0 };
  const age = now() - (entry.checkedAt || 0);

  if (age >= (options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS) || !entry.latestVersion) {
    const fetched = await fetchLatestVersion(options.packageName, {
      fetchFn: options.fetchFn,
      timeoutMs: options.fetchTimeoutMs,
    });
    entry.checkedAt = now();
    if (fetched) entry.latestVersion = fetched;
    cache[options.packageName] = entry;
    writeCache(cachePath, cache);
  }
  return entry.latestVersion ?? null;
}

/**
 * Whether a registry check for `packageName` is due, judged from the shared
 * update-check cache without any network access.
 *
 * A check is due when the cached entry is missing, older than the check
 * interval, or already holds a `latestVersion` that is newer than the
 * running version (a previously discovered update that could not be applied
 * yet — the worker defers while busy and must not wait another full interval).
 *
 * Never throws; unreadable/missing cache reads as due.
 */
export function isCliUpdateCheckDue(options: {
  packageName: string;
  currentVersion: string;
  homeDir?: string;
  cachePath?: string;
  checkIntervalMs?: number;
  now?: () => number;
}): boolean {
  const now = options.now ?? Date.now;
  const homeDir = options.homeDir ?? homedir();
  const cachePath = options.cachePath ?? defaultCachePath(homeDir);
  const checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  try {
    const entry = readCache(cachePath)[options.packageName];
    if (!entry) return true;
    const age = now() - (entry.checkedAt || 0);
    if (!(age >= 0) || age >= checkIntervalMs) return true;
    if (!entry.latestVersion) return true;
    return isNewerVersion(entry.latestVersion, options.currentVersion);
  } catch {
    return true;
  }
}

async function defaultConfirm(message: string): Promise<boolean> {
  process.stdout.write(`${message} (Y/n): `);
  const rl = createInterface({ input: process.stdin });
  try {
    const line = await new Promise<string | null>((resolveLine) => {
      let settled = false;
      rl.once("line", (value) => {
        settled = true;
        resolveLine(value);
      });
      rl.once("close", () => {
        if (!settled) resolveLine(null);
      });
    });
    if (line === null) return false;
    const trimmed = line.trim().toLowerCase();
    if (trimmed === "" || trimmed === "y" || trimmed === "yes") return true;
    if (trimmed === "n" || trimmed === "no") return false;
    return false;
  } finally {
    rl.close();
  }
}

function globalInstallCommand(opts: {
  packageManager: "npm" | "bun";
  packageName: string;
  version: string;
}): { command: string; args: string[] } {
  const spec = `${opts.packageName}@${opts.version}`;
  return opts.packageManager === "bun"
    ? { command: "bun", args: ["install", "-g", spec] }
    : { command: "npm", args: ["install", "-g", spec] };
}

/**
 * Install `packageName@version` globally with the detected package manager.
 * Exported so the worker's idle self-update path can wrap the install (it
 * re-checks its opt-out between the registry check and the install) while
 * reusing the exact command the interactive flow runs.
 *
 * Synchronous: blocks the event loop until the install finishes. Short-lived
 * CLI processes are fine with that; long-lived daemons (the worker) should
 * use `installGlobalCliAsync` instead.
 */
export function installGlobalCli(opts: {
  packageManager: "npm" | "bun";
  packageName: string;
  version: string;
}): boolean {
  const { command, args } = globalInstallCommand(opts);
  const result = spawnSync(command, args, { stdio: "inherit", encoding: "utf8" });
  return result.status === 0;
}

/**
 * Async variant of `installGlobalCli` for long-lived daemons: instead of
 * blocking the event loop for the whole `npm/bun install -g` (tens of
 * seconds to minutes), it awaits the package manager's exit code via
 * events, so signal handling, pollers, and servers (e.g. the worker's
 * dashboard) stay responsive throughout the install. Resolves false on a
 * non-zero exit, a spawn error (e.g. the package manager is missing), or a
 * wedged install that outlives `timeoutMs` (the child is killed so callers
 * that wait while holding a resource — e.g. the worker's admission hold —
 * are never stuck forever).
 */
export async function installGlobalCliAsync(opts: {
  packageManager: "npm" | "bun";
  packageName: string;
  version: string;
  /** Override the spawn (tests). */
  spawnFn?: typeof spawn;
  /**
   * Kill the install and resolve false after this many ms without an exit
   * (default 10 minutes): a hung package manager (network stall, SIGSTOP)
   * must not hold the caller hostage indefinitely.
   */
  timeoutMs?: number;
}): Promise<boolean> {
  const spawnFn = opts.spawnFn ?? spawn;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
  const { command, args } = globalInstallCommand(opts);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawnFn(command, args, { stdio: "inherit" });
  } catch {
    return false;
  }
  // oxlint-disable-next-line promise/avoid-new -- deliberate event-to-promise bridge for the install exit code.
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      // oxlint-disable-next-line promise/no-multiple-resolved -- settled guards the exit, close, error, and timeout events.
      resolve(ok);
    };
    // 'close' covers children that report the end of their stdio without a
    // usable 'exit' verdict; both carry the exit code.
    child.once("error", () => settle(false));
    child.once("exit", (code) => settle(code === 0));
    child.once("close", (code) => settle(code === 0));
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Nothing left to kill (already exited, or an injected test child).
      }
      settle(false);
    }, timeoutMs);
    timer.unref?.();
  });
}

const defaultInstall = installGlobalCli;

function defaultReexec(argv: string[]): void {
  // argv[0] is the runtime (node/bun); argv.slice(1) is the script + user args.
  const result = spawnSync(argv[0]!, argv.slice(1), {
    stdio: "inherit",
    env: process.env,
  });
  process.exit(result.status ?? 1);
}

function packageManagerForKind(kind: InstallKind): "npm" | "bun" | null {
  if (kind === "bun-global") return "bun";
  if (kind === "npm-global") return "npm";
  return null;
}

/**
 * Check npm for a newer CLI version and optionally update the global install.
 *
 * Never throws; failures are swallowed so the user's command still runs.
 * When an update is installed, re-execs (or calls `reexecFn`) and does not
 * return under the default re-exec implementation.
 *
 * @returns `"updated"` if an update was applied, `"skipped"` otherwise.
 */
export async function maybeOfferCliUpdate(config: CliUpdateConfig): Promise<"updated" | "skipped"> {
  const log = config.log ?? ((message: string) => console.log(message));
  try {
    const context = await prepareUpdateContext(config);
    if (!context) {
      return "skipped";
    }

    const { packageManager, entry, latestVersion, installCmd } = context;
    const env = config.env ?? process.env;

    // User already declined this exact version in a prior interactive prompt.
    if (entry.declinedVersion === latestVersion && config.isInteractive) {
      return "skipped";
    }

    const autoUpdate =
      config.autoInstall === true ||
      env.DEVINTERN_AUTO_UPDATE === "1" ||
      env.DEVINTERN_AUTO_UPDATE === "true" ||
      (config.autoUpdateEnv != null &&
        (env[config.autoUpdateEnv] === "1" || env[config.autoUpdateEnv] === "true"));

    let shouldInstall = false;

    if (config.isInteractive) {
      log(
        `⬆  ${config.binName} ${latestVersion} is available (current: ${config.currentVersion}).`,
      );
      const confirm = config.confirm ?? defaultConfirm;
      const accepted = await confirm(`Update ${config.binName} now?`);
      if (!accepted) {
        entry.declinedVersion = latestVersion;
        persistCacheEntry(context, config.packageName, entry);
        log(`   Skipped. Update later with: ${installCmd}`);
        return "skipped";
      }
      shouldInstall = true;
    } else if (autoUpdate) {
      if (config.autoInstall === true) {
        log(`⬆  Auto-updating ${config.binName} ${config.currentVersion} → ${latestVersion}...`);
      } else {
        log(
          `⬆  Auto-updating ${config.binName} ${config.currentVersion} → ${latestVersion} (${config.autoUpdateEnv ?? "DEVINTERN_AUTO_UPDATE"} is set)...`,
        );
      }
      shouldInstall = true;
    } else {
      // Safe default for non-interactive: never mutate the global install.
      if (entry.notifiedVersion !== latestVersion) {
        log(
          `ℹ  ${config.binName} ${latestVersion} is available (current: ${config.currentVersion}). Non-interactive session — skipping update. Run: ${installCmd}`,
        );
        entry.notifiedVersion = latestVersion;
        persistCacheEntry(context, config.packageName, entry);
      }
      return "skipped";
    }

    if (!shouldInstall) return "skipped";

    const install = config.installFn ?? defaultInstall;
    const ok = await install({
      packageManager,
      packageName: config.packageName,
      version: latestVersion,
    });

    if (!ok) {
      log(`⚠️  Failed to update ${config.binName}. Continuing with ${config.currentVersion}.`);
      log(`   Try manually: ${installCmd}`);
      return "skipped";
    }

    log(`✅ Updated ${config.binName} to ${latestVersion}. Re-running command...`);

    // Clear declined/notified so a future older pin doesn't stick.
    entry.declinedVersion = undefined;
    entry.notifiedVersion = undefined;
    entry.latestVersion = latestVersion;
    entry.checkedAt = context.now();
    persistCacheEntry(context, config.packageName, entry);

    const reexec = config.reexecFn ?? defaultReexec;
    reexec(config.argv ?? process.argv);
    return "updated";
  } catch {
    return "skipped";
  }
}

interface UpdateContext {
  packageManager: "npm" | "bun";
  entry: CacheEntry;
  latestVersion: string;
  installCmd: string;
  cache: UpdateCache;
  cachePath: string;
  now: () => number;
}

/**
 * Apply the skip checks, resolve the install kind, and read/fetch the latest
 * version from the cache or npm registry.
 *
 * @param config - CLI update configuration.
 * @returns Everything the caller needs to prompt/install, or `null` to skip.
 */
async function prepareUpdateContext(config: CliUpdateConfig): Promise<UpdateContext | null> {
  const env = config.env ?? process.env;
  const argv = config.argv ?? process.argv;
  const now = config.now ?? Date.now;
  const homeDir = config.homeDir ?? homedir();
  const cachePath = config.cachePath ?? defaultCachePath(homeDir);

  if (shouldSkipUpdateCheck({ argv, env, noUpdateEnv: config.noUpdateEnv })) {
    return null;
  }

  // Dev / unset version — never treat as stale.
  if (!config.currentVersion || config.currentVersion === "0.0.0") {
    return null;
  }

  const scriptPath = config.scriptPath ?? argv[1] ?? "";
  const installKind =
    config.installKind ??
    detectInstallKind({
      scriptPath,
      packageName: config.packageName,
      homeDir,
    });
  const packageManager = packageManagerForKind(installKind);
  if (!packageManager) {
    return null;
  }

  const latestVersion = await getLatestCliVersion({
    packageName: config.packageName,
    homeDir,
    cachePath,
    checkIntervalMs: config.checkIntervalMs,
    fetchTimeoutMs: config.fetchTimeoutMs,
    fetchFn: config.fetchFn,
    now,
  });
  const cache = readCache(cachePath);
  const entry = cache[config.packageName] ?? { checkedAt: 0 };

  if (!latestVersion || !isNewerVersion(latestVersion, config.currentVersion)) {
    return null;
  }

  const installCmd =
    packageManager === "bun"
      ? `bun install -g ${config.packageName}@${latestVersion}`
      : `npm install -g ${config.packageName}@${latestVersion}`;

  return { packageManager, entry, latestVersion, installCmd, cache, cachePath, now };
}

function persistCacheEntry(context: UpdateContext, packageName: string, entry: CacheEntry): void {
  context.cache[packageName] = entry;
  writeCache(context.cachePath, context.cache);
}
