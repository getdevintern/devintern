/**
 * Chromium launch support inside the Linux agent sandboxes (Claude Code's
 * native Bash sandbox and nono).
 *
 * Both set `no_new_privs` (Landlock requires it), and Claude Code's seccomp
 * filter also forbids creating namespaces. Chromium builds its own sandbox
 * from a user namespace, or falls back to the setuid `chrome-sandbox`
 * helper, which `no_new_privs` neuters. Chromium then refuses to run
 * unsandboxed and aborts at startup ("The SUID sandbox helper binary was
 * found, but is not configured correctly"), dumping core on every launch.
 *
 * The enclosing sandbox is already the boundary for everything the agent
 * runs, so Chromium is started with `--no-sandbox` inside it: a compromised
 * renderer gets the agent's own (already sandboxed) rights, nothing more.
 * Excluding the browser from the sandbox instead would run it with none.
 *
 * Browser tools are opted in through the knobs they already read, never by
 * shadowing `PATH`, and a value the user set is left alone:
 *
 * - agent-browser: `AGENT_BROWSER_ARGS` (keeps its own bundled Chrome), and
 *   `AGENT_BROWSER_SOCKET_DIR`: its daemon listens on a Unix socket under
 *   `$XDG_RUNTIME_DIR`, which neither sandbox lets the agent write
 * - Puppeteer: `PUPPETEER_EXECUTABLE_PATH`
 * - chrome-launcher / Lighthouse: `CHROME_PATH`
 * - anything else: `DEVINTERN_CHROMIUM`, the launcher's path
 *
 * agent-browser still cannot run under the native provider on Linux: its
 * seccomp filter refuses every `AF_UNIX` socket, and each Bash command gets a
 * fresh sandbox that takes the daemon down when the command ends. Under nono
 * both work.
 *
 * Playwright already launches Chromium with `--no-sandbox` by default.
 */

import { writeFileSync } from "fs";
import { join } from "path";
import { findInPath } from "../resolver.js";

/** System Chromium-family browsers, most likely first. */
const CHROMIUM_CANDIDATES = [
  "chromium",
  "chromium-browser",
  "google-chrome-stable",
  "google-chrome",
] as const;

const NO_SANDBOX = "--no-sandbox";

/** Options for {@link chromiumSandboxEnv}; overridable for tests. */
interface ChromiumSandboxEnvOptions {
  platform?: NodeJS.Platform;
  /** Resolve a command on `PATH`; defaults to {@link findInPath}. */
  find?: (command: string) => string | null;
}

/** Quote a value for a POSIX shell single-quoted string. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Env additions that let browser tools start Chromium inside the sandbox.
 *
 * @param dir - Private per-run directory to write the launcher script into.
 * @param childEnv - Environment the agent will be spawned with.
 * @param options - Platform and PATH lookup overrides.
 * @returns Env to merge over the spawn env, or undefined when nothing applies.
 */
export function chromiumSandboxEnv(
  dir: string,
  childEnv: NodeJS.ProcessEnv,
  { platform = process.platform, find = findInPath }: ChromiumSandboxEnvOptions = {},
): Record<string, string> | undefined {
  // Only Linux sandboxes the browser this way; on macOS Seatbelt leaves
  // Chromium's own sandbox working.
  if (platform !== "linux") return undefined;

  const env: Record<string, string> = {};

  // agent-browser takes newline-separated launch args and may run its own
  // Chrome for Testing, so add the flag there rather than swap its browser.
  const agentBrowserArgs = childEnv.AGENT_BROWSER_ARGS;
  if (!agentBrowserArgs) {
    env.AGENT_BROWSER_ARGS = NO_SANDBOX;
  } else if (!agentBrowserArgs.split(/[\n,]/).some((arg) => arg.trim() === NO_SANDBOX)) {
    env.AGENT_BROWSER_ARGS = `${agentBrowserArgs}\n${NO_SANDBOX}`;
  }
  // A per-run directory also keeps one run's daemon away from another's.
  // agent-browser creates it on first use.
  if (!childEnv.AGENT_BROWSER_SOCKET_DIR) {
    env.AGENT_BROWSER_SOCKET_DIR = join(dir, "agent-browser");
  }

  const browser = CHROMIUM_CANDIDATES.map((name) => find(name)).find(Boolean);
  if (browser) {
    const launcher = join(dir, "chromium");
    writeFileSync(launcher, `#!/bin/sh\nexec ${shellQuote(browser)} ${NO_SANDBOX} "$@"\n`, {
      mode: 0o755,
    });
    env.DEVINTERN_CHROMIUM = launcher;
    for (const key of ["PUPPETEER_EXECUTABLE_PATH", "CHROME_PATH"]) {
      if (!childEnv[key]) env[key] = launcher;
    }
  }

  return Object.keys(env).length > 0 ? env : undefined;
}
