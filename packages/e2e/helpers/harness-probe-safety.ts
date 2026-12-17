/**
 * Keep harness probes from invoking version-manager shims that would install a
 * CLI into the developer's toolchain.
 *
 * A mise shim starts an install when its tool is missing for the current home.
 * Probes run with an isolated home, so a shim would download the whole harness
 * again for every probe. Resolve shims to the real installed executable under
 * the developer's normal environment and build a shim-free child `PATH`.
 */

import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { detectMiseShim } from "@devintern/agent-harness";
import { isolatedEnvironment } from "./environment";

/** Extra mise settings that suppress auto-install while resolving a shim. */
export const MISE_NO_INSTALL_ENV: Readonly<Record<string, string>> = {
  MISE_AUTO_INSTALL: "0",
  MISE_EXEC_AUTO_INSTALL: "0",
  MISE_NOT_FOUND_AUTO_INSTALL: "0",
};

const MISE_WHICH_TIMEOUT_MS = 10_000;
const MAX_SHIM_SCRIPT_SCAN_ENTRIES = 500;
const SHEBANG_READ_BYTES = 512;
const MISE_BINARY_NAME = /^mise(?:\.exe)?$/i;

/** Whether a path is an executable regular file (following symlinks). */
function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Locate an executable by path or through `PATH` without spawning `which`. */
export function locateExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  if (!command) return undefined;
  if (isAbsolute(command) || /^[A-Za-z]:[\\/]/.test(command)) {
    return isExecutableFile(command) ? command : undefined;
  }
  if (command.includes("/") || command.includes("\\")) {
    const resolved = resolve(cwd, command);
    return isExecutableFile(resolved) ? resolved : undefined;
  }
  const pathValue = env.PATH ?? env.Path ?? "";
  const suffixes =
    process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")] : [""];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, `${command}${suffix}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Find the mise binary on `PATH`, falling back to a shim's symlink target. */
function findMiseBinary(shimPath: string, env: NodeJS.ProcessEnv): string | undefined {
  const fromPath = locateExecutable("mise", env);
  if (fromPath) return fromPath;
  try {
    const target = realpathSync(shimPath);
    return MISE_BINARY_NAME.test(basename(target)) && isExecutableFile(target) ? target : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a path is a mise shim: a symlink to the mise binary (mise 2026+) or
 * a small wrapper script that runs `mise use`/`mise x`.
 *
 * @param path - Candidate executable path.
 * @param env - Environment used to locate the mise binary for comparison.
 */
export function isMiseShim(path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (MISE_BINARY_NAME.test(basename(path))) return false;
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return false;
  }
  if (stats.isSymbolicLink()) {
    let target: string;
    try {
      target = realpathSync(path);
    } catch {
      return false;
    }
    if (MISE_BINARY_NAME.test(basename(target))) return true;
    const mise = locateExecutable("mise", env);
    if (!mise) return false;
    try {
      return realpathSync(mise) === target;
    } catch {
      return false;
    }
  }
  if (!stats.isFile() || stats.size === 0) return false;
  return detectMiseShim(path).shim;
}

/** Resolve a mise shim to the real executable installed in the developer environment. */
function resolveMiseShim(shimPath: string, env: NodeJS.ProcessEnv): string | undefined {
  const toolName = basename(shimPath);
  const mise = findMiseBinary(shimPath, env);
  if (!mise) return undefined;
  const result = spawnSync(mise, ["which", toolName], {
    encoding: "utf8",
    env: { ...env, ...MISE_NO_INSTALL_ENV },
    timeout: MISE_WHICH_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) return undefined;
  const lines = (result.stdout ?? "")
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const candidate = lines[lines.length - 1];
  if (!candidate) return undefined;
  const resolved = isAbsolute(candidate) ? candidate : resolve(candidate);
  if (!isExecutableFile(resolved)) return undefined;
  try {
    if (realpathSync(resolved) === realpathSync(shimPath)) return undefined;
  } catch {
    return undefined;
  }
  return isMiseShim(resolved, env) ? undefined : resolved;
}

/**
 * Resolve a probe command or path to a runnable executable without installing.
 *
 * Plain executables are returned as found. A version-manager shim is resolved
 * to its installed executable under the developer's normal environment through
 * `mise which`; a shim with no installed executable returns `undefined` so the
 * harness is treated as not installed.
 *
 * @param command - Bare command or path from harness resolution.
 * @param env - Developer environment used to locate mise and installed tools.
 * @param cwd - Base directory for relative paths.
 * @returns The executable path, or `undefined` when missing or unresolved.
 */
export function resolveProbeExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  const found = locateExecutable(command, env, cwd);
  if (!found) return undefined;
  if (!isMiseShim(found, env)) return found;
  return resolveMiseShim(found, env);
}

interface PathDirectoryAnalysis {
  shimNames: Set<string>;
  keptNames: string[];
}

/** Split a PATH directory into mise shims (dropped) and other entries (kept). */
function analyzePathDirectory(dir: string, env: NodeJS.ProcessEnv): PathDirectoryAnalysis {
  const shimNames = new Set<string>();
  const keptNames: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { shimNames, keptNames };
  }
  // Avoid reading thousands of small system binaries as possible wrapper
  // scripts; real mise shim directories are small or named for mise.
  const scanScripts = entries.length <= MAX_SHIM_SCRIPT_SCAN_ENTRIES || /mise/i.test(dir);
  for (const entry of entries) {
    const entryPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      if (isMiseShim(entryPath, env)) {
        shimNames.add(entry.name);
      } else {
        keptNames.push(entry.name);
      }
    } else if (entry.isFile() && scanScripts && isMiseShim(entryPath, env)) {
      shimNames.add(entry.name);
    } else {
      keptNames.push(entry.name);
    }
  }
  return { shimNames, keptNames };
}

/** Create a shadow directory containing only a shim directory's kept entries. */
function createShadowDirectory(
  root: string,
  index: number,
  sourceDir: string,
  names: readonly string[],
): string {
  const shadow = join(root, "probe-path", String(index));
  mkdirSync(shadow, { recursive: true });
  for (const name of names) {
    try {
      // Resolve relative PATH segments against the cwd so the shadow link does
      // not resolve relative to its own directory under the probe root.
      symlinkSync(resolve(sourceDir, name), join(shadow, name));
    } catch {
      // Best-effort: an entry that cannot be shadowed is simply unavailable.
    }
  }
  return shadow;
}

/** Remove mise shim directories from a child `PATH`, preserving other entries. */
function sanitizeProbePath(root: string, pathValue: string, env: NodeJS.ProcessEnv): string {
  const segments = pathValue.split(delimiter);
  const output: string[] = [];
  let changed = false;
  let shadowIndex = 0;
  for (const segment of segments) {
    if (!segment) {
      output.push(segment);
      continue;
    }
    const analysis = analyzePathDirectory(segment, env);
    if (analysis.shimNames.size === 0) {
      output.push(segment);
      continue;
    }
    changed = true;
    if (analysis.keptNames.length === 0) continue;
    output.push(createShadowDirectory(root, shadowIndex++, segment, analysis.keptNames));
  }
  return changed ? output.join(delimiter) : pathValue;
}

/** Read the shebang line from a script, if the file starts with one. */
function readShebang(executablePath: string): string | undefined {
  try {
    const fd = openSync(executablePath, "r");
    try {
      const buffer = Buffer.alloc(SHEBANG_READ_BYTES);
      const bytes = readSync(fd, buffer, 0, buffer.length, 0);
      if (bytes < 2) return undefined;
      const firstLine = buffer.subarray(0, bytes).toString("utf8").split(/\r?\n/, 1)[0] ?? "";
      return firstLine.startsWith("#!") ? firstLine.slice(2).trim() : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** Extract the command name from `#!/usr/bin/env [options] <command>` shebangs. */
function envShebangCommand(line: string): string | undefined {
  const parts = line.split(/\s+/).filter(Boolean);
  if (parts.length < 2 || basename(parts[0] ?? "") !== "env") return undefined;
  let index = 1;
  while (index < parts.length) {
    const token = parts[index]!;
    if (token === "--") {
      index += 1;
      break;
    }
    if (!token.startsWith("-")) break;
    index += token === "-u" || token === "--unset" ? 2 : 1;
  }
  return parts[index];
}

/** Real directories for a script CLI's `env`-resolved interpreter, if any. */
function interpreterDirs(executablePath: string, env: NodeJS.ProcessEnv): string[] {
  const shebang = readShebang(executablePath);
  if (!shebang) return [];
  const command = envShebangCommand(shebang);
  if (!command) return [];
  const resolved = resolveProbeExecutable(command, env);
  return resolved ? [dirname(resolved)] : [];
}

/**
 * Build the isolated environment for one harness probe.
 *
 * Keeps the probe's private home/workspace, strips version-manager shims from
 * `PATH` so an interpreter or nested command cannot trigger an install, and
 * prepends the resolved harness/interpreter directories so those tools still
 * resolve from the real install. Also sets mise's no-install switches as a
 * defense in depth.
 *
 * @param root - Probe root containing the isolated home and workspace.
 * @param executablePath - Resolved real harness executable.
 * @param env - Developer environment to derive the safe `PATH` from.
 */
export function buildProbeEnvironment(
  root: string,
  executablePath: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const base = isolatedEnvironment(root, env);
  const extraDirs = [
    ...(isAbsolute(executablePath) ? [dirname(executablePath)] : []),
    ...interpreterDirs(executablePath, env),
  ];
  // Analyze the harness and interpreter directories with the same shim
  // shadowing as PATH: the resolved CLI may live beside an interpreter shim
  // (for example a mixed developer bin directory), and prepending that
  // directory unsanitized would let its `node` shim trigger an install.
  const pathEntries = [...new Set([...extraDirs, ...base.PATH.split(delimiter)])];
  base.PATH = sanitizeProbePath(root, pathEntries.join(delimiter), env);
  Object.assign(base, MISE_NO_INSTALL_ENV);
  return base;
}
