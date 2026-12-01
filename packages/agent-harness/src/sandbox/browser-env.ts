/**
 * Chromium launch support inside Claude Code's native Bash sandbox (Linux).
 *
 * Claude Code's Linux sandbox sets `no_new_privs` and a seccomp filter that
 * forbids creating namespaces. Chromium builds its own sandbox from a user
 * namespace, and without one falls back to the setuid `chrome-sandbox`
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
 * - agent-browser: `AGENT_BROWSER_ARGS` (keeps its own bundled Chrome)
 * - Puppeteer: `PUPPETEER_EXECUTABLE_PATH`
 * - chrome-launcher / Lighthouse: `CHROME_PATH`
 * - anything else: `DEVINTERN_CHROMIUM`, the launcher's path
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
