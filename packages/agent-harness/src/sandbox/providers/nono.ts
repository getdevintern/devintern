/**
 * nono sandbox provider.
 *
 * nono (https://nono.sh, github.com/always-further/nono) applies kernel-level
 * restrictions (Landlock on Linux, Seatbelt on macOS) and then execs the
 * wrapped command in place, so the agent remains the process-group leader and
 * the reaper in `process-reaper.ts` works unchanged.
 *
 * CLI: nono run [flags] -- <command> [args...]
 *
 * nono's default profile opens system paths but confines $HOME to the working
 * directory, and it refuses any grant that overlaps its protected state root
 * (`~/.local/state/nono`), so a blanket `--read /` or `--read $HOME` is
 * rejected at startup. The policy therefore translates into explicit grants:
 *
 * - `--allow` for every policy writable path (working dir, task output dir,
 *   tmpdir, browser caches).
 * - v1 "reads stay open": `--read` for each top-level $HOME entry, skipping
 *   `.local` (the state-root conflict) and re-granting `.local/share` +
 *   `.local/bin` beneath it.
 * - `--allow` on the harness's own config dir (e.g. `~/.claude` +
 *   `~/.claude.json`): agents write session state there and hard-fail
 *   without it. When the policy denies a file inside such a grant (Muse's
 *   stored credential), the grant is split into per-child grants that omit
 *   the denied path instead of relying on deny-over-allow, which Landlock
 *   cannot express.
 * - `--allow-file /dev/ptmx` so tools that allocate a PTY (lefthook,
 *   script(1), interactive CLIs) can open the master; without it git
 *   hooks fail with path_not_granted on /dev/ptmx.
 * - `BUN_INSTALL`/`BUN_TMPDIR` in the child env point at a persistent,
 *   per-workspace cache under `~/.cache` (explicitly granted here; stale roots
 *   are evicted after 30 days of disuse). The base stays outside the default
 *   writable set so one repository's agent cannot poison another's cache. Bun
 *   otherwise defaults to the read-only `~/.bun`, so `bun install` / `bun add`
 *   fails with "EACCES accessing temporary directory" before it resolves
 *   anything. A configured
 *   value is kept only when the final grant set gives the child write access to
 *   it — host-level writability is irrelevant, because a top-level `$HOME`
 *   entry is granted `--read` only. When the install root is redirected,
 *   `<cache>/bin` is appended to `PATH` (installed launchers stay resolvable
 *   without shadowing system tools) and the CLI self-updaters are disabled
 *   (their skip cache is read-only here, so they would re-exec the unchanged
 *   binary forever). When the cache cannot be created safely the overlay is
 *   omitted and the reason is logged once, rather than aborting the run.
 * - `--allow-unix-socket $SSH_AUTH_SOCK` so `git push` over ssh works.
 * - Domain allowlists map to repeated `--allow-domain` (nono's proxy filter);
 *   network is otherwise open by default.
 *
 * `AGENT_SANDBOX_NONO_PROFILE` still selects a nono profile (`--profile`);
 * the explicit grants compose on top of it.
 *
 * Pack profiles: when nono has a pack installed for the harness, its profile
 * is used (on Linux composed with `linux-host-compat`). Harnesses without a
 * pack fall back to the generic profile plus the explicit grants above; that
 * fallback is legitimate but was invisible, so it is now reported once per
 * process (see {@link describeNonoPack}).
 *
 * Linux: Landlock cannot express "deny under an allowed parent", so nono
 * refuses to start when a broad grant contains one of its protected paths
 * (browser profiles, cloud credentials — the set is machine-dependent, e.g.
 * `~/.config/chromium` only when Chromium is installed). The provider
 * therefore preflights `nono run <grants> -- true` and, on a deny-overlap
 * refusal, replaces each conflicting broad grant with grants for its
 * children minus the denied subtrees, repeating until nono accepts the
 * policy. macOS (Seatbelt expresses deny-over-allow natively) is unaffected.
 */

import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import type { Dirent } from "fs";
import { tmpdir } from "os";
import { dirname, isAbsolute, join, relative } from "path";
import { findInPath } from "../../resolver.js";
import { chromiumSandboxEnv } from "../browser-env.js";
import { bunSandboxOverlay, trySandboxBunEnv } from "../bun-env.js";
import type { BunSandboxEnv } from "../bun-env.js";
import {
  ensureHarnessStateDir,
  harnessStateAbsolutePaths,
  resolveHomeDir,
} from "../harness-state.js";
import { probeCommand, unsupportedPlatform } from "../probe.js";
import type { SandboxDetection, SandboxPolicy, SandboxProvider, WrappedCommand } from "../types.js";

/**
 * Harness name → nono registry pack profile name (used when installed).
 * Official packs live at registry.nono.sh under nolabs-ai/<agent>
 * (Sigstore-verified on pull): claude (installs profile claude-code),
 * codex, opencode, goose, pi, antigravity. No packs yet for cursor or
 * the other CLI harnesses.
 */
const HARNESS_NONO_PROFILES: Record<string, string> = {
  "claude-code": "claude-code",
  codex: "codex",
  opencode: "opencode",
  goose: "goose",
  pi: "pi",
  antigravity: "antigravity",
};

/**
 * Resolve the nono profile for a harness, when nono has one installed.
 *
 * The claude-code profile (pack `nolabs-ai/claude`) carries grants a plain
 * flag set cannot express on macOS — Keychain access and Seatbelt extras —
 * without which the agent starts logged-out. Probed once per process.
 */
const profileProbeCache = new Map<string, string | undefined>();
function builtinProfileFor(harnessName: string): string | undefined {
  if (profileProbeCache.has(harnessName)) return profileProbeCache.get(harnessName);
  const candidate = HARNESS_NONO_PROFILES[harnessName];
  const resolved =
    candidate && probeCommand("nono", ["profile", "show", candidate]) !== null
      ? candidate
      : undefined;
  profileProbeCache.set(harnessName, resolved);
  return resolved;
}

/** Pack-profile status for a harness under nono. */
export interface NonoPackStatus {
  /** Harness the status describes. */
  harnessName: string;
  /** Pack profile known for this harness, whether or not it is installed. */
  expectedProfile?: string;
  /** Installed pack profile used for the run, when the harness has one. */
  profile?: string;
  /** True when the run is backed by an installed nono pack profile. */
  packBacked: boolean;
  /**
   * One-line explanation for harnesses that fall back to the generic profile.
   * Undefined for pack-backed harnesses.
   */
  note?: string;
}

/**
 * Name of the generic profile nono falls back to when no pack is installed.
 *
 * Linux composes `linux-host-compat` with the pack (see
 * {@link linuxCompositeProfile}); macOS has no such base, so the run uses
 * nono's own default profile.
 */
function genericProfileName(): string {
  return process.platform === "linux" ? "linux-host-compat" : "nono's default profile";
}

/**
 * Explain the generic fallback used for a harness without a usable pack.
 *
 * @param harnessName - Registered harness name.
 * @param expectedProfile - Pack profile known for the harness, when any.
 * @returns A one-line explanation naming the fallback and the state dirs.
 */
function missingPackNote(harnessName: string, expectedProfile?: string): string {
  const home = resolveHomeDir();
  const state = harnessStateAbsolutePaths(harnessName, home).map((absolute) => {
    const rel = relative(home, absolute);
    return rel && !rel.startsWith("..") ? `~/${rel}` : absolute;
  });
  const stateText = state.length > 0 ? ` (state: ${state.join(", ")})` : "";
  const head = expectedProfile
    ? `nono pack profile "${expectedProfile}" is not installed`
    : `nono has no pack profile for "${harnessName}"`;
  return `${head}; using ${genericProfileName()} + explicit grants${stateText}.`;
}

/**
 * Describe the nono pack-profile situation for a harness.
 *
 * The fallback (no pack installed, or no pack published for the harness) is
 * legitimate — the explicit grants still confine the run — but it used to be
 * invisible, so callers surface {@link NonoPackStatus.note} to the user.
 *
 * @param harnessName - Registered harness name (e.g. "grok").
 * @returns Whether the harness is pack-backed, and the fallback note if not.
 */
export function describeNonoPack(harnessName: string): NonoPackStatus {
  const expectedProfile = HARNESS_NONO_PROFILES[harnessName];
  const profile = builtinProfileFor(harnessName);
  if (profile) {
    return { harnessName, expectedProfile, profile, packBacked: true };
  }
  return {
    harnessName,
    expectedProfile,
    packBacked: false,
    note: missingPackNote(harnessName, expectedProfile),
  };
}

/** Harnesses whose missing-pack note has already been logged in this process. */
const packWarned = new Set<string>();

/**
 * Log the missing-pack note once per process per harness.
 *
 * `wrapCommand` runs for every agent spawn, so the note is deduplicated here:
 * it surfaces once (at the first spawn of a process) instead of on every
 * spawn.
 *
 * @param harnessName - Registered harness name.
 */
function warnMissingPackOnce(harnessName: string): void {
  if (packWarned.has(harnessName)) return;
  packWarned.add(harnessName);
  const status = describeNonoPack(harnessName);
  if (status.note) console.warn(status.note);
}

/**
 * Forget the cached pack probes and the logged missing-pack notes.
 *
 * Exposed for tests and for long-lived hosts that install a pack while
 * running (the next spawn then picks the pack profile up).
 */
export function resetNonoPackState(): void {
  profileProbeCache.clear();
  packWarned.clear();
}

/** A single filesystem grant flag for `nono run`. */
export interface NonoGrant {
  flag: "--allow" | "--allow-file" | "--read" | "--read-file";
  path: string;
}

const DIR_TO_FILE_FLAG = { "--allow": "--allow-file", "--read": "--read-file" } as const;

/** Classify symlinks by their targets; nono rejects a directory passed as a file grant. */
function grantForEntry(
  entry: Dirent,
  path: string,
  flag: "--allow" | "--read",
): NonoGrant | undefined {
  if (entry.isDirectory()) return { flag, path };
  if (entry.isFile()) return { flag: DIR_TO_FILE_FLAG[flag], path };
  if (!entry.isSymbolicLink()) return undefined;
  try {
    const target = statSync(path);
    if (target.isDirectory()) return { flag, path };
    if (target.isFile()) return { flag: DIR_TO_FILE_FLAG[flag], path };
  } catch {
    // A dangling or inaccessible link cannot be granted safely.
  }
  return undefined;
}

/**
 * Grant for an arbitrary path, following symlinks: nono rejects a file passed
 * to `--allow`/`--read`, so single files get the `-file` variant. Missing or
 * inaccessible paths get no grant.
 */
function grantForPath(path: string, flag: "--allow" | "--read"): NonoGrant | undefined {
  try {
    const target = statSync(path);
    if (target.isDirectory()) return { flag, path };
    if (target.isFile()) return { flag: DIR_TO_FILE_FLAG[flag], path };
  } catch {
    // Missing paths are skipped, as before.
  }
  return undefined;
}

/** How deep a conflicting directory grant is expanded before giving up. */
const MAX_EXPAND_DEPTH = 3;
/** nono reports at most 5 conflicts per refusal, so refinement iterates. */
const MAX_PREFLIGHT_ROUNDS = 8;

const DENY_OVERLAP_RE = /deny '([^']+)' overlaps allowed parent '([^']+)'/g;

/** Extract the protected paths named in a nono deny-overlap refusal. */
export function parseDenyOverlaps(output: string): string[] {
  return [...output.matchAll(DENY_OVERLAP_RE)].map((m) => m[1] as string);
}

function isInside(child: string, parent: string): boolean {
  return child.startsWith(`${parent}/`);
}

function expandDirGrant(
  flag: "--allow" | "--read",
  dirPath: string,
  denies: readonly string[],
  depth: number,
): NonoGrant[] {
  if (depth >= MAX_EXPAND_DEPTH) return [];
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: NonoGrant[] = [];
  for (const entry of entries) {
    const p = join(dirPath, entry.name);
    if (denies.includes(p)) continue;
    const grant = grantForEntry(entry, p, flag);
    if (!grant) continue;
    if (denies.some((d) => isInside(d, p))) {
      if (grant.flag === flag) out.push(...expandDirGrant(flag, p, denies, depth + 1));
      continue;
    }
    out.push(grant);
  }
  return out;
}

/**
 * Replace every directory grant that contains a known denied path with
 * grants for its children, excluding the denied subtrees. Grants without a
 * conflict pass through unchanged (nono accepts grants at or below a deny —
 * the refusal is specific to broad parents).
 */
export function refineGrantsAgainstDenies(
  grants: readonly NonoGrant[],
  denies: readonly string[],
): NonoGrant[] {
  const out: NonoGrant[] = [];
  for (const grant of grants) {
    // A file grant naming a denied path is itself the conflict; drop it.
    if (
      (grant.flag === "--allow-file" || grant.flag === "--read-file") &&
      denies.includes(grant.path)
    ) {
      continue;
    }
    if (
      (grant.flag === "--allow" || grant.flag === "--read") &&
      denies.some((d) => isInside(d, grant.path))
    ) {
      out.push(...expandDirGrant(grant.flag, grant.path, denies, 0));
    } else {
      out.push(grant);
    }
  }
  return out;
}

function flattenGrants(grants: readonly NonoGrant[]): string[] {
  return grants.flatMap((g) => [g.flag, g.path]);
}

/**
 * Compute the Bun env overlay against the grants the child will actually run
 * with, and against the env it will actually be spawned with.
 *
 * Only directory `--allow` grants confer write access; a top-level `$HOME`
 * entry is `--read`, which is the case that used to slip through a
 * host-writability check.
 */
function bunEnvForGrants(
  bun: BunSandboxEnv | undefined,
  grants: readonly NonoGrant[],
  childEnv: NodeJS.ProcessEnv,
): Record<string, string> | undefined {
  if (!bun) return undefined;
  const overlay = bunSandboxOverlay(
    bun,
    grants.filter((grant) => grant.flag === "--allow").map((grant) => grant.path),
    childEnv,
  );
  return Object.keys(overlay.env).length > 0 ? overlay.env : undefined;
}

/**
 * Linux: Chromium aborts under nono's no_new_privs unless started with
 * --no-sandbox, and agent-browser needs a writable socket directory (see
 * browser-env.ts). Both live in a per-run directory, granted explicitly
 * rather than relying on the policy to cover the temp directory.
 *
 * @returns The grants and env to add (both empty when nothing applies), and
 *   the per-run directory for the run's cleanup to remove.
 */
function browserOverlay(policy: SandboxPolicy): {
  grants: NonoGrant[];
  env: Record<string, string>;
  dir?: string;
} {
  if (process.platform !== "linux") return { grants: [], env: {} };
  const dir = mkdtempSync(join(tmpdir(), "devintern-nono-browser-"));
  const env = chromiumSandboxEnv(dir, policy.env ?? process.env);
  if (!env) {
    rmSync(dir, { recursive: true, force: true });
    return { grants: [], env: {} };
  }
  return { grants: [{ flag: "--allow", path: dir }], env, dir };
}

/** Merge env overlays; undefined when none adds anything. */
function mergeEnv(
  ...overlays: (Record<string, string> | undefined)[]
): Record<string, string> | undefined {
  const merged = Object.assign({}, ...overlays) as Record<string, string>;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** What nono's `system_write_linux` group grants besides `/tmp` and `$TMPDIR`. */
const LINUX_DEVICE_WRITES = {
  write: ["/dev/fd", "/dev/pts", "/proc/self/fd"],
  write_file: ["/dev/null", "/dev/zero", "/dev/full", "/dev/tty", "/dev/stdout", "/dev/stderr"],
};

/**
 * Linux: nono's default profile blocks system reads (/etc, /sys, /run),
 * which breaks the v1 "reads stay open" policy in practice — ssh cannot
 * resolve uids without /etc/passwd, and Chromium needs /etc/fonts + sysfs.
 * Profiles are nono's documented composition mechanism (`--profile` is not
 * repeatable, but a profile file can extend several bases: list fields
 * merge, rightmost base wins single-value conflicts). So generate a profile
 * extending the built-in linux-host-compat (runtime state, sysfs, /tmp
 * reads) plus the harness pack profile when installed — last, so its
 * harness-specific settings win. /etc is granted here too: no built-in
 * group covers it (system_read_linux is libraries and locale data only).
 *
 * With `privateTemp`, the built-in group that makes all of /tmp writable is
 * replaced by its device entries: Landlock cannot deny inside a granted
 * directory, so the shared temp directory must not be granted at all.
 */
function linuxCompositeProfile(
  packProfile: string | undefined,
  privateTemp: boolean,
): { file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "devintern-nono-"));
  const file = join(dir, "profile.jsonc");
  const profile = {
    extends: ["linux-host-compat", ...(packProfile ? [packProfile] : [])],
    meta: {
      name: "devintern-linux",
      description: "DevIntern: Linux host compatibility plus the harness pack profile",
    },
    ...(privateTemp ? { groups: { exclude: ["system_write_linux"] } } : {}),
    filesystem: { read: ["/etc"], ...(privateTemp ? LINUX_DEVICE_WRITES : {}) },
  };
  writeFileSync(file, JSON.stringify(profile, null, 2));
  return { file, dir };
}

/**
 * Pick the `--profile` for a run and the teardown for any profile generated
 * for it.
 *
 * An explicit AGENT_SANDBOX_NONO_PROFILE is respected verbatim (users can
 * multi-extend in their own profile file) and never removed; otherwise Linux
 * composes the host-compat and pack profiles into a per-run temp dir that the
 * returned `cleanup` removes, and macOS uses the pack profile directly.
 */
function selectNonoProfile(
  harnessName: string,
  privateTemp: boolean,
): {
  profile: string | undefined;
  cleanup?: () => Promise<void>;
} {
  const envProfile = process.env.AGENT_SANDBOX_NONO_PROFILE;
  if (envProfile) return { profile: envProfile };
  const packProfile = builtinProfileFor(harnessName);
  // An explicit AGENT_SANDBOX_NONO_PROFILE replaces the pack, so the
  // missing-pack note would be misleading — only warn when nono is left to
  // pick the profile itself.
  if (!packProfile) warnMissingPackOnce(harnessName);
  if (process.platform !== "linux") return { profile: packProfile };
  const composite = linuxCompositeProfile(packProfile, privateTemp);
  return {
    profile: composite.file,
    cleanup: async () => {
      rmSync(composite.dir, { recursive: true, force: true });
    },
  };
}

const preflightCache = new Map<string, NonoGrant[]>();

/**
 * Linux-only: dry-run the grant set (`nono run <grants> -- true`) and refine
 * it until nono accepts the policy. Non-conflict failures (nono missing, any
 * other startup error) return the grants unchanged so the real spawn
 * surfaces the actual error. Results are cached per process — long-lived
 * hosts pay the probe cost once per distinct grant set.
 */
function preflightLandlockGrants(
  prefix: readonly string[],
  grants: NonoGrant[],
  suffix: readonly string[],
): NonoGrant[] {
  if (process.platform !== "linux") return grants;
  const key = JSON.stringify([prefix, grants, suffix]);
  const cached = preflightCache.get(key);
  if (cached) return cached;

  let current = grants;
  const denies = new Set<string>();
  for (let round = 0; round < MAX_PREFLIGHT_ROUNDS; round++) {
    const result = spawnSync(
      "nono",
      [...prefix, ...flattenGrants(current), ...suffix, "--", "true"],
      { encoding: "utf8", stdio: "pipe", timeout: 15_000, env: process.env },
    );
    if (result.error || result.status === 0) break;
    const found = parseDenyOverlaps(`${result.stderr ?? ""}\n${result.stdout ?? ""}`);
    if (found.length === 0) break;
    for (const deny of found) denies.add(deny);
    const next = refineGrantsAgainstDenies(current, [...denies]);
    if (JSON.stringify(next) === JSON.stringify(current)) break;
    current = next;
  }
  preflightCache.set(key, current);
  return current;
}

/**
 * Grants for the policy's working set: everything writable, or for a read-only
 * run the working directory read-only plus the temp directory.
 *
 * @param policy - The run's sandbox policy.
 * @param bunCache - Bun's per-workspace cache, when the overlay applies.
 */
function workingGrants(policy: SandboxPolicy, bunCache: string | undefined): NonoGrant[] {
  const writable = policy.readOnlyWorkingDir
    ? readOnlyRunWritable(policy)
    : new Set([policy.workingDir, ...policy.writablePaths, ...(bunCache ? [bunCache] : [])]);
  const grants: NonoGrant[] = [...writable].flatMap((path) => {
    const grant = grantForPath(path, "--allow");
    return grant ? [grant] : [];
  });
  if (policy.readOnlyWorkingDir && existsSync(policy.workingDir)) {
    grants.push({ flag: "--read", path: policy.workingDir });
  }
  return grants;
}

/**
 * Writable paths for a read-only run: the temp directory only, and not even
 * the shared one when the working directory lives inside it.
 *
 * @param policy - The run's sandbox policy.
 */
function readOnlyRunWritable({ workingDir, tempDir }: SandboxPolicy): Set<string> {
  const temp = process.platform === "darwin" ? dirname(tmpdir()) : tmpdir();
  const rel = relative(temp, workingDir);
  const insideTemp = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  // Only the generated Linux profile takes the shared temp directory away.
  const sharedTempWritable =
    !tempDir || process.platform !== "linux" || Boolean(process.env.AGENT_SANDBOX_NONO_PROFILE);
  if (insideTemp && sharedTempWritable) {
    // The base profiles keep the temp directory writable, and nono cannot deny
    // inside an allowed path, so this run is not read-only.
    console.warn(
      `⚠️  ${workingDir} is inside the temp directory, which nono keeps writable: ` +
        "this read-only run can still write to it.",
    );
  }
  if (tempDir) return new Set([tempDir]);
  return new Set(insideTemp ? [] : [temp]);
}

export class NonoSandboxProvider implements SandboxProvider {
  readonly name = "nono";
  readonly displayName = "nono (kernel sandbox)";
  readonly priority = 30;
  readonly docsUrl = "https://nono.sh/docs";

  /**
   * @param stateEnv - Trusted startup environment that gates the custom
   *   `DSH_HOME` root opt-in. Defaults to the snapshot captured before the
   *   host merges the repository `.env`; tests pass `process.env`. `DSH_HOME`
   *   itself is read from the environment the harness child receives.
   */
  constructor(private readonly stateEnv?: NodeJS.ProcessEnv) {}

  async detect(): Promise<SandboxDetection> {
    const platform = unsupportedPlatform();
    if (platform) return platform;

    const path = findInPath("nono");
    if (!path) {
      return {
        available: false,
        reason:
          "nono not found on PATH. Install: " +
          (process.platform === "linux"
            ? '"curl -fsSL https://nono.sh/install.sh | sh"'
            : '"brew install nono"') +
          " or see https://nono.sh",
      };
    }
    const version = probeCommand(path, ["--version"]) ?? undefined;
    // Surface the claude-code pack requirement at doctor time: without it,
    // claude-code runs on macOS start logged out (Keychain access lives in
    // the pack profile, not in flags).
    if (probeCommand(path, ["profile", "show", "claude-code"]) === null) {
      return {
        available: true,
        version: `${version ?? "installed"} — for claude-code runs, first install the Claude pack: "nono pull nolabs-ai/claude"`,
      };
    }
    return { available: true, version };
  }

  wrapCommand(path: string, args: readonly string[], policy: SandboxPolicy): WrappedCommand {
    const harnessName = policy.harnessName ?? "claude-code";
    const { profile, cleanup } = selectNonoProfile(harnessName, policy.tempDir !== undefined);
    const nonoArgs = profile ? ["run", "--profile", profile] : ["run"];

    const home = resolveHomeDir();
    const grants: NonoGrant[] = [];

    // Bun defaults BUN_INSTALL to ~/.bun, which stays read-only under the
    // sandbox. Point the child at a per-workspace cache that is created here
    // and explicitly granted below so `bun install`/`bun add` works on the
    // first try instead of failing with "EACCES accessing temporary directory".
    // A cache that cannot be created safely only loses the overlay (with a
    // one-time warning from the shared helper); it must not prevent the agent
    // from starting.
    const bun = trySandboxBunEnv(undefined, policy.workingDir);

    // Read+write: the policy's writable set. A read-only run keeps only the
    // temp directory (unless it contains the working directory); the working
    // directory itself is readable, not writable.
    grants.push(...workingGrants(policy, bun?.writablePath));

    // Browser launch support: --no-sandbox Chromium and agent-browser's socket.
    const browser = browserOverlay(policy);
    grants.push(...browser.grants);

    // Read+write: the harness's own state (session files, settings). Without
    // this the agent exits at startup (observed with claude-code, which also
    // writes ~/.claude/projects during a run). A trusted custom DSH_HOME is
    // created first: providers skip missing paths, so a fresh directory would
    // otherwise get no grant at all.
    ensureHarnessStateDir(harnessName, this.stateEnv);
    for (const p of harnessStateAbsolutePaths(harnessName, home, this.stateEnv)) {
      if (!existsSync(p)) continue;
      grants.push({ flag: p.endsWith(".json") ? "--allow-file" : "--allow", path: p });
    }

    // v1 policy keeps reads open. nono rejects any grant overlapping its
    // state root (~/.local/state/nono), so grant $HOME per top-level entry,
    // skip .local, and re-grant the safe subtrees beneath it.
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(home, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (entry.name === ".local") continue;
      const grant = grantForEntry(entry, join(home, entry.name), "--read");
      if (grant) grants.push(grant);
    }
    for (const rel of [".local/share", ".local/bin"]) {
      const p = join(home, rel);
      if (existsSync(p)) grants.push({ flag: "--read", path: p });
    }

    // Extra readable roots from the policy.
    for (const p of policy.readablePaths ?? []) {
      if (existsSync(p)) grants.push({ flag: "--read", path: p });
    }

    // PTY master: lefthook (and similar) open /dev/ptmx per hook command.
    // Write-only is not enough — openpty needs O_RDWR (--allow-file).
    if (existsSync("/dev/ptmx")) {
      grants.push({ flag: "--allow-file", path: "/dev/ptmx" });
    }

    const suffix: string[] = [];

    // ssh-agent socket for git push over ssh.
    const sshAgentSocket = process.env.SSH_AUTH_SOCK;
    if (sshAgentSocket) {
      suffix.push("--allow-unix-socket", sshAgentSocket);
    }
    for (const socket of policy.unixSockets ?? []) {
      suffix.push("--allow-unix-socket", socket);
    }

    // Network: open by default in nono; a policy allowlist maps to the proxy
    // filter. (Programs that ignore proxy env vars lose connectivity when an
    // allowlist is set.)
    if (policy.network !== "open") {
      for (const domain of policy.network.allowedDomains) {
        suffix.push("--allow-domain", domain);
      }
    }

    const refined = preflightLandlockGrants(
      nonoArgs,
      (policy.denyReadPaths ?? []).length > 0
        ? refineGrantsAgainstDenies(grants, policy.denyReadPaths ?? [])
        : grants,
      suffix,
    );
    const bunEnv = bunEnvForGrants(bun, refined, policy.env ?? process.env);
    const browserDir = browser.dir;
    const runCleanup =
      cleanup || browserDir
        ? async () => {
            await cleanup?.();
            if (browserDir) rmSync(browserDir, { recursive: true, force: true });
          }
        : undefined;
    return {
      path: "nono",
      args: [...nonoArgs, ...flattenGrants(refined), ...suffix, "--", path, ...args],
      env: mergeEnv(bunEnv, browser.env),
      ...(runCleanup ? { cleanup: runCleanup } : {}),
    };
  }
}
