/**
 * Linux availability probe for the native sandbox (bubblewrap).
 *
 * Both native-capable harnesses sandbox commands with bubblewrap on Linux,
 * and a host can have a bwrap binary that still cannot build a sandbox.
 * The common case is Ubuntu 23.10+ (`kernel.apparmor_restrict_unprivileged_userns=1`):
 * an unconfined bwrap gets a user namespace without capabilities, so it dies
 * configuring loopback (`bwrap: loopback: Failed RTM_NEWADDR: Operation not
 * permitted`) before the command runs. Reporting `native` as available there
 * makes every sandboxed command fail, so detection runs a real, inert bwrap
 * invocation instead of trusting that the binary exists.
 *
 * Which binary each harness runs:
 *
 * - claude-code: the system `bwrap` on PATH (sandbox-runtime looks it up).
 * - codex: the system `bwrap` on PATH when present, otherwise the
 *   `codex-resources/bwrap` it ships next to its native executable (verified
 *   against codex-cli 0.163: with PATH bwrap removed it falls back to the
 *   bundled copy, and with neither it aborts with "no system bwrap was found
 *   on PATH and no bundled codex-resources/bwrap binary").
 */

import { spawnSync } from "child_process";
import { accessSync, constants, readdirSync, realpathSync, statSync } from "fs";
import { basename, delimiter, dirname, join } from "path";
import { harnessCliPathEnvKey } from "./shim-detect.js";
import type { SandboxDetection } from "./types.js";

/**
 * Inert probe mirroring the namespaces the harnesses request: a new user and
 * network namespace (the network one is where loopback setup fails), the
 * host root read-only, and a minimal /dev. Runs `true` and exits.
 */
const PROBE_ARGS = [
  "--unshare-user",
  "--unshare-net",
  "--die-with-parent",
  "--ro-bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "true",
];
const PROBE_TIMEOUT_MS = 5_000;

/** Fix shown when bwrap fails the way Ubuntu's AppArmor userns restriction makes it. */
export const APPARMOR_USERNS_HINT =
  "Ubuntu's AppArmor blocks unprivileged user namespaces for bwrap; " +
  "install the system bubblewrap package and load its AppArmor profile " +
  "(https://devintern.com/docs/code/sandboxing#native-sandbox-on-ubuntu-2310-and-later), " +
  "or use AGENT_SANDBOX=nono (Landlock, no user namespaces) or docker";

/** Outcome of running the probe command. */
export interface BwrapProbeRun {
  /** Exit code; `null` when the process was killed or never started. */
  status: number | null;
  stderr: string;
  /** Spawn failure (ENOENT, EACCES) or timeout. */
  error?: Error;
}

/** Injectable host access so tests never need a real bwrap. */
export interface BwrapProbeDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Absolute path of an executable on PATH, or undefined. */
  findOnPath(command: string): string | undefined;
  run(command: string, args: readonly string[], timeoutMs: number): Promise<BwrapProbeRun>;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(command: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Run the probe synchronously, like the other detection probes (`probe.ts`):
 * it exits in milliseconds, and the timeout bounds a wedged bwrap.
 */
async function runProbe(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<BwrapProbeRun> {
  const result = spawnSync(command, args as string[], {
    encoding: "utf8",
    stdio: ["ignore", "ignore", "pipe"],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    // Bun snapshots the spawn env at startup; pass the live process.env.
    env: process.env,
  });
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return {
    status: result.status,
    stderr: result.stderr ?? "",
    ...(result.error
      ? { error: timedOut ? new Error(`timed out after ${timeoutMs}ms`) : result.error }
      : {}),
  };
}

/** Real host access. */
export const defaultBwrapProbeDeps: BwrapProbeDeps = {
  get platform() {
    return process.platform;
  },
  get env() {
    return process.env;
  },
  findOnPath: (command) => findOnPath(command, process.env),
  run: runProbe,
};

function listDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => join(path, entry.name));
  } catch {
    return [];
  }
}

/**
 * Locate the bwrap Codex bundles for its resolved CLI path.
 *
 * Handles the native layout (`<root>/bin/codex` next to
 * `<root>/codex-resources/bwrap`) and the npm wrapper (`@openai/codex/bin/codex.js`,
 * whose native binary lives in an `@openai/codex-<platform>` package, either a
 * sibling or nested under the wrapper's `node_modules`, or in its own `vendor/`).
 *
 * @param codexCli - Path to the `codex` command (symlinks are followed).
 * @returns Path to an executable bundled bwrap, or undefined.
 */
export function findCodexBundledBwrap(codexCli: string): string | undefined {
  let real: string;
  try {
    real = realpathSync(codexCli);
  } catch {
    return undefined;
  }
  const binDir = dirname(real);
  const candidates = [
    join(binDir, "..", "codex-resources", "bwrap"),
    join(binDir, "codex-resources", "bwrap"),
  ];
  if (basename(real) === "codex.js") {
    const pkgRoot = dirname(binDir);
    const platformPackages = [
      ...listDirs(dirname(pkgRoot)),
      ...listDirs(join(pkgRoot, "node_modules", "@openai")),
    ].filter((dir) => basename(dir).startsWith("codex-linux-"));
    for (const root of [pkgRoot, ...platformPackages]) {
      for (const triple of listDirs(join(root, "vendor"))) {
        candidates.push(join(triple, "codex-resources", "bwrap"));
      }
    }
  }
  return candidates.find(isExecutableFile);
}

/** Which bwrap a harness will run, and where it came from. */
interface HarnessBwrap {
  path: string;
  bundled: boolean;
}

function resolveHarnessBwrap(harnessName: string, deps: BwrapProbeDeps): HarnessBwrap | undefined {
  const system = deps.findOnPath("bwrap");
  if (system) return { path: system, bundled: false };
  if (harnessName !== "codex") return undefined;
  const configured = deps.env[harnessCliPathEnvKey("codex")] || "codex";
  const codexCli = configured.includes("/") ? configured : deps.findOnPath(configured);
  const bundled = codexCli ? findCodexBundledBwrap(codexCli) : undefined;
  return bundled ? { path: bundled, bundled: true } : undefined;
}

function missingBwrapReason(harnessName: string): string {
  const install = "install bubblewrap (e.g. apt install bubblewrap) or use AGENT_SANDBOX=nono";
  return harnessName === "codex"
    ? `bubblewrap not found: no bwrap on PATH and no bundled codex-resources/bwrap next to the Codex CLI; ${install}`
    : `bubblewrap (bwrap) not found on PATH; ${install}`;
}

/**
 * Whether bwrap's stderr is the user-namespace/capability failure Ubuntu's
 * AppArmor restriction produces.
 *
 * @param stderr - Probe stderr.
 */
export function isUsernsRestrictionFailure(stderr: string): boolean {
  return /RTM_NEWADDR|Operation not permitted|user namespace|userns|uid map/i.test(stderr);
}

/**
 * Turn a probe run into a detection result.
 *
 * @param bwrap - Probed binary path.
 * @param run - Probe outcome.
 */
export function bwrapProbeDetection(bwrap: string, run: BwrapProbeRun): SandboxDetection {
  if (!run.error && run.status === 0) {
    return { available: true, version: `bubblewrap ${bwrap}` };
  }
  const detail =
    run.stderr
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ??
    run.error?.message ??
    `exit code ${run.status}`;
  if (isUsernsRestrictionFailure(run.stderr)) {
    return {
      available: false,
      reason: `${bwrap} cannot create a sandbox (${detail}). ${APPARMOR_USERNS_HINT}`,
    };
  }
  return {
    available: false,
    reason: `${bwrap} cannot create a sandbox (${detail}); use AGENT_SANDBOX=nono or docker`,
  };
}

/**
 * Probe the bwrap each native-capable harness would use. Linux only.
 *
 * @param harnessNames - Harnesses to check.
 * @param deps - Host access (injected in tests).
 * @param cache - Probe results per bwrap path, shared across calls (per process).
 * @returns Detection per harness name.
 */
export async function probeNativeHarnesses(
  harnessNames: readonly string[],
  deps: BwrapProbeDeps,
  cache: Map<string, Promise<SandboxDetection>>,
): Promise<Record<string, SandboxDetection>> {
  const entries = await Promise.all(
    harnessNames.map(async (name): Promise<[string, SandboxDetection]> => {
      const bwrap = resolveHarnessBwrap(name, deps);
      if (!bwrap) return [name, { available: false, reason: missingBwrapReason(name) }];
      let pending = cache.get(bwrap.path);
      if (!pending) {
        pending = deps
          .run(bwrap.path, PROBE_ARGS, PROBE_TIMEOUT_MS)
          .then((run) => bwrapProbeDetection(bwrap.path, run));
        cache.set(bwrap.path, pending);
      }
      const detection = await pending;
      return [
        name,
        detection.available && bwrap.bundled
          ? { ...detection, version: `bundled ${detection.version}` }
          : detection,
      ];
    }),
  );
  return Object.fromEntries(entries);
}
