/**
 * Harness capability probing.
 *
 * Some harness CLIs change their flag surface between major versions (Opencode
 * v2 removed `--log-level`, `--dir`, and `--variant` and moved the working
 * directory to `$PWD`). Because users upgrade on their own schedule, we probe
 * the installed CLI once per executable and let a harness pick the right flags
 * for the version it finds, rather than assuming one version. Only a probe that
 * got an answer is remembered; an inconclusive one is repeated for the next
 * invocation.
 *
 * Probing is best-effort: a missing or unparseable version resolves to `{}`,
 * and a harness must then fall back to its baseline (oldest supported)
 * behavior. `deepseek` is the exception: an unverifiable `dsh` is refused by
 * {@link buildHarnessInvocation} rather than spawned, because a same-named
 * unrelated program would receive the prompt.
 */

import { spawnSync } from "child_process";
import { accessSync, constants } from "fs";
import { delimiter, isAbsolute, join, resolve } from "path";
import { DEEPSEEK_REASONIX_MIGRATION_HINT, isReasonixBinary } from "./deepseek-migration.js";
import { warnEffortUnsupported } from "./effort.js";
import { HarnessUnavailableError } from "./errors.js";
import { writeMcpConfigFile } from "./mcp-config.js";
import { assertRunFeaturesSupported } from "./run-features.js";
import type {
  AgentHarness,
  AgentRunOptions,
  HarnessInvocation,
  HarnessProbe,
  HarnessProbeOptions,
} from "./types.js";

/**
 * Probes in flight or answered, keyed by `harness name` + executable path.
 * Inconclusive probes are removed as soon as they settle.
 */
const probeCache = new Map<string, Promise<HarnessProbe>>();

/** Fallback warnings already printed, so repeated probes do not repeat them. */
const printedWarnings = new Set<string>();

/**
 * Longest a single probe process may run.
 *
 * A cold start on a loaded machine can take more than 5 seconds, and giving up
 * early selects flags the CLI rejects. One longer attempt is used rather than a
 * short one plus a retry: it has the same worst case, but does not throw away a
 * start that is nearly done. The probe blocks the event loop, so the limit stays
 * well below the length of an agent run; healthy CLIs answer in under a second.
 */
export const PROBE_TIMEOUT_MS = 15_000;

/**
 * Parse the major version from a CLI version string.
 *
 * Accepts the common `X.Y.Z` / `X.Y` shapes and ignores any surrounding text
 * (e.g. `"opencode 2.0.23"`), returning `undefined` when no version is present.
 *
 * @param output - Raw `--version` output.
 * @returns The major version number, or `undefined`.
 */
export function parseMajorVersion(output: string): number | undefined {
  const match = output.match(/(\d+)\.\d+(?:\.\d+)?/);
  if (!match?.[1]) {
    return undefined;
  }
  const major = Number.parseInt(match[1], 10);
  return Number.isNaN(major) ? undefined : major;
}

/**
 * Parse a full `major.minor.patch` version from a CLI version string.
 *
 * Accepts `X.Y.Z` and `X.Y` shapes (a missing patch is `0`) and ignores any
 * surrounding text (e.g. `"muse 1.4.11"`). Returns `undefined` when no
 * version is present.
 *
 * @param output - Raw `--version` output.
 * @returns The parsed components, or `undefined`.
 */
export function parseVersion(
  output: string,
): { major: number; minor: number; patch: number } | undefined {
  const match = output.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match?.[1] || !match[2]) {
    return undefined;
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = match[3] ? Number.parseInt(match[3], 10) : 0;
  if ([major, minor, patch].some((n) => Number.isNaN(n))) {
    return undefined;
  }
  return { major, minor, patch };
}

/** Outcome of running `<executable> --version`. */
export interface CliVersionProbeResult {
  /** Version text when one could be read (possibly despite a non-zero exit). */
  output?: string;
  /** Concise reason the version could not be read; set only when `output` is absent. */
  failure?: string;
}

/**
 * A line that is only a version, optionally prefixed by one word (e.g.
 * `opencode v2.1.2`). The prefix is captured so callers can require it to be
 * the CLI's own program name rather than error text such as `Error 1.2`.
 */
const VERSION_LINE = /^(?:([\w.@/-]+)\s+)?v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?$/;
const MAX_FAILURE_REASON = 160;

/** Collapse whitespace and cap a probe failure reason to one short line. */
export function summarizeFailure(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > MAX_FAILURE_REASON
    ? `${oneLine.slice(0, MAX_FAILURE_REASON - 1)}…`
    : oneLine;
}

/**
 * Find the first standalone version line in `text`.
 *
 * A prefixed line is accepted only when the prefix is `programName`
 * (case-insensitive); without a `programName` only bare versions match.
 */
function findVersionLine(text: string, programName?: string): string | undefined {
  const expected = programName?.toLowerCase();
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => {
      const match = VERSION_LINE.exec(line);
      if (!match) {
        return false;
      }
      const prefix = match[1];
      return prefix === undefined || prefix.toLowerCase() === expected;
    });
}

/** Outcome of one probe process. */
export interface CliProbeRun {
  stdout: string;
  stderr: string;
  /** Exit code, or `null` when the process was killed or never started. */
  status: number | null;
  /** Concise reason the process did not exit with code 0. */
  failure?: string;
}

/**
 * Run a CLI synchronously with a bounded duration and describe the outcome.
 *
 * Never throws. On timeout the process is killed with SIGKILL, because
 * `spawnSync` keeps waiting for a CLI that ignores SIGTERM.
 *
 * @param executablePath - Resolved path/command of the CLI.
 * @param args - Arguments, e.g. `["--help"]`.
 * @param options - Optional spawn environment and time limit.
 * @returns Trimmed output, the exit code, and a failure reason if any.
 */
export function runCliProbe(
  executablePath: string,
  args: string[],
  options: HarnessProbeOptions = {},
): CliProbeRun {
  const timeout = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  try {
    const result = spawnSync(executablePath, args, {
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env ?? process.env,
    });
    const stdout = (result.stdout ?? "").trim();
    const stderr = (result.stderr ?? "").trim();
    if (result.error) {
      const timedOut = (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
      const failure = timedOut
        ? `timed out after ${timeout / 1000}s`
        : summarizeFailure(result.error.message);
      return { stdout, stderr, status: null, failure };
    }
    if (result.status === 0) {
      return { stdout, stderr, status: 0 };
    }
    const exit =
      result.status === null ? `signal ${result.signal ?? "unknown"}` : `exit ${result.status}`;
    const detail = stderr || stdout;
    const failure = detail ? `${exit}: ${summarizeFailure(detail)}` : exit;
    return { stdout, stderr, status: result.status, failure };
  } catch (error) {
    const failure = summarizeFailure(error instanceof Error ? error.message : String(error));
    return { stdout: "", stderr: "", status: null, failure };
  }
}

/**
 * Warn that a harness falls back to its baseline flags.
 *
 * An inconclusive probe is repeated for every invocation, so the same message
 * is printed only once per process; a different reason is printed again.
 *
 * @param message - Full warning text, including the reason.
 */
export function warnProbeFallback(message: string): void {
  if (!printedWarnings.has(message)) {
    printedWarnings.add(message);
    console.warn(message);
  }
}

/**
 * Run `<executable> --version` synchronously and describe the outcome.
 *
 * A zero exit returns the combined output. A failed or timed-out run still
 * returns a version when stdout/stderr contains a standalone version line (some CLIs
 * print the version and then fail on unrelated startup work, e.g. opening a
 * log file); that line must be a bare version or one prefixed by
 * `programName`, so error text like `Error 1.2` is not mistaken for a
 * version. Otherwise `failure` carries a trimmed reason for diagnostics.
 * Never throws.
 *
 * @param executablePath - Resolved path/command of the CLI.
 * @param options - Optional spawn environment.
 * @param programName - The CLI's own name as printed before its version
 *   (e.g. `opencode`); only consulted on a non-zero exit.
 * @returns The version output or a failure reason.
 */
export function probeCliVersion(
  executablePath: string,
  options: HarnessProbeOptions = {},
  programName?: string,
): CliVersionProbeResult {
  const { stdout, stderr, status, failure } = runCliProbe(executablePath, ["--version"], options);
  if (status === 0) {
    // Keep the streams on separate lines: `1.2.3` + `4 plugins` must not
    // fuse into `1.2.34 plugins`.
    const output = [stdout, stderr].filter(Boolean).join("\n");
    return output ? { output } : { failure: "empty output" };
  }
  const version = findVersionLine(stdout, programName) ?? findVersionLine(stderr, programName);
  return version ? { output: version } : { failure };
}

/**
 * Run `<executable> --version` synchronously and return the raw output.
 *
 * Best-effort: returns `undefined` on a spawn failure, timeout, empty output,
 * or a non-zero exit without a recognizable version line, rather than
 * throwing. See {@link probeCliVersion} for the failure reason.
 *
 * @param executablePath - Resolved path/command of the CLI.
 * @param options - Optional spawn environment.
 * @param programName - See {@link probeCliVersion}.
 * @returns Version output trimmed, or `undefined`.
 */
export function readCliVersion(
  executablePath: string,
  options: HarnessProbeOptions = {},
  programName?: string,
): string | undefined {
  return probeCliVersion(executablePath, options, programName).output;
}

/**
 * Whether a command resolves to an executable file (path or PATH lookup).
 *
 * Kept local instead of importing `resolver.ts`: resolver imports the harness
 * registry, which imports the harnesses that import this module, so that would
 * form an import cycle. Used only to distinguish a missing CLI (whose existing
 * "CLI not found" error must win) from a different program answering `dsh`.
 *
 * @param command - Executable name or path.
 * @param pathEnv - PATH to search for a bare command (defaults to `process.env.PATH`).
 * @returns True when the command exists and is executable.
 */
function executableExists(
  command: string,
  pathEnv: string | undefined = process.env.PATH,
): boolean {
  const isPath =
    isAbsolute(command) || command.includes(":") || command.includes("/") || command.includes("\\");
  const suffixes =
    process.platform === "win32"
      ? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")]
      : [""];
  const candidates = isPath
    ? [isAbsolute(command) ? command : resolve(command)]
    : (pathEnv ?? "")
        .split(delimiter)
        .filter(Boolean)
        .flatMap((dir) => suffixes.map((suffix) => join(dir, `${command}${suffix}`)));
  return candidates.some((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Whether a probe determined anything a harness can choose flags from.
 *
 * Raw `version` text alone does not count: it is what remains when the output
 * could not be parsed.
 */
function isConclusive({ version: _version, ...capabilities }: HarnessProbe): boolean {
  return Object.values(capabilities).some((value) => value !== undefined);
}

/**
 * Probe a harness CLI (cached per harness + executable path).
 *
 * Concurrent callers share one probe. An answer is kept for the life of the
 * process; an inconclusive result (timeout, spawn error, unreadable output) goes
 * to the callers already waiting, and the next call probes again.
 *
 * Harnesses without a {@link AgentHarness.probe} implementation resolve to `{}`
 * without any I/O. Probe failures are swallowed so a run is never aborted by an
 * inability to determine the CLI version.
 *
 * The cache only covers probes against the ambient `process.env`. A probe with
 * an explicit `env` (e.g. an isolated HOME) can see a different result, so it
 * bypasses the cache entirely.
 *
 * @param harness - Harness to probe.
 * @param executablePath - Resolved path/command of the CLI.
 * @param options - Optional environment for the probe process.
 * @returns The capability snapshot (possibly empty).
 */
export async function probeHarness(
  harness: AgentHarness,
  executablePath: string,
  options: HarnessProbeOptions = {},
): Promise<HarnessProbe> {
  if (!harness.probe) {
    return {};
  }
  const command = executablePath || harness.defaultPath;
  const run = (): Promise<HarnessProbe> =>
    Promise.resolve()
      .then(() => harness.probe!(command, options))
      .then((probe) => probe ?? {})
      .catch(() => ({}));
  if (options.env) {
    return run();
  }
  const key = `${harness.name}\0${command}`;
  let pending = probeCache.get(key);
  if (!pending) {
    pending = run().then((probe) => {
      if (!isConclusive(probe) && probeCache.get(key) === pending) {
        probeCache.delete(key);
      }
      return probe;
    });
    probeCache.set(key, pending);
  }
  return pending;
}

/**
 * Build the complete invocation (args + env) for a harness run.
 *
 * Probes the CLI first so version-dependent harnesses can adapt, then delegates
 * to {@link AgentHarness.buildArgs} and {@link AgentHarness.buildEnv}.
 *
 * Every invocation path (the Bun/Node runners and the Code package's direct
 * spawns) goes through this function, so the effort capability warning is
 * emitted here rather than in each caller.
 *
 * @param harness - Harness being run.
 * @param executablePath - Resolved path/command of the CLI.
 * @param options - Per-run options.
 * @param probeOptions - Optional environment for the version probe; pass the
 *   environment the run will use when it differs from `process.env`.
 * @returns Args (prompt excluded) and any environment overlay.
 * @throws {HarnessUnavailableError} When `deepseek` resolves to the community
 *   Reasonix binary. `reasonix` accepts `run`, not `headless`, so spawning it
 *   as dsh only produces a usage error; fail with the migration guidance
 *   instead. The error type lets a worker fail over to the next harness entry
 *   rather than treating the task as a failed attempt.
 * @throws {HarnessUnavailableError} When `deepseek` resolves to a `dsh` that
 *   does not report a parseable version. Debian/Ubuntu's `dsh` package
 *   (Dancer's distributed shell) installs the same binary name but has no
 *   `--version`; spawning it would run the prompt as a remote shell command.
 * @throws {UnsupportedHarnessFeatureError} When `streamEvents`,
 *   `resumeSessionId` or `mcpServers` is requested from a harness without
 *   that capability (see `assertRunFeaturesSupported`).
 */
export async function buildHarnessInvocation(
  harness: AgentHarness,
  executablePath: string,
  options: AgentRunOptions,
  probeOptions: HarnessProbeOptions = {},
): Promise<HarnessInvocation> {
  if (harness.name === "deepseek" && isReasonixBinary(executablePath)) {
    throw new HarnessUnavailableError(
      `AGENT_HARNESS=deepseek resolves to the community Reasonix CLI (${executablePath}), ` +
        `but deepseek now selects DeepSeek's official experimental harness (dsh). ` +
        DEEPSEEK_REASONIX_MIGRATION_HINT,
      { harnessName: harness.name },
    );
  }
  const probe = await probeHarness(harness, executablePath, probeOptions);
  if (
    harness.name === "deepseek" &&
    !probe.version &&
    executableExists(executablePath || harness.defaultPath, probeOptions.env?.PATH)
  ) {
    throw new HarnessUnavailableError(
      `AGENT_HARNESS=deepseek resolved ${executablePath || harness.defaultPath}, but it did not ` +
        `report a DeepSeek Harness version (dsh --version). Another program named "dsh" (for ` +
        `example Debian/Ubuntu's distributed shell) may be on PATH. Install the official CLI ` +
        `(npm i -g @deepseek-ai/dsh) or set DEEPSEEK_CLI_PATH to it.`,
      { harnessName: harness.name },
    );
  }
  warnEffortUnsupported(harness, options);
  assertRunFeaturesSupported(harness, options);
  const mcpConfig = writeMcpConfigFile(harness, options);
  try {
    const invocation: HarnessInvocation = {
      args: harness.buildArgs(options, probe, { mcpConfigPath: mcpConfig?.path }),
      env: harness.buildEnv?.(options, probe),
    };
    if (mcpConfig) {
      invocation.cleanup = mcpConfig.cleanup;
    }
    return invocation;
  } catch (error) {
    mcpConfig?.cleanup();
    throw error;
  }
}

/** Clear the probe cache and printed warnings. Exposed for tests that swap CLI versions. */
export function resetHarnessProbeCache(): void {
  printedWarnings.clear();
  probeCache.clear();
}
