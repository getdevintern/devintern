/**
 * Core types for the sandbox provider abstraction.
 *
 * A sandbox provider rewrites an already-resolved agent invocation
 * (`path` + `args`) into a wrapped command that runs the agent under
 * OS-level isolation. Two provider tiers exist:
 *
 * - Exec wrappers (nono): the wrapper `exec`s the agent in place, so
 *   the process-group reaper in `process-reaper.ts` works unchanged and any
 *   registered harness can be wrapped.
 * - MicroVMs (Docker Sandboxes): the agent runs inside a VM whose
 *   lifetime is decoupled from the CLI process, so these providers restrict
 *   `supportsHarness` to agents available inside the guest and implement
 *   `cleanup()` to stop the VM.
 */

export interface SandboxPolicy {
  /**
   * Directories the agent may write. Callers always include the working
   * directory; the default policy adds the task output dir, the OS tmpdir
   * (worktrees, Chromium profile scratch), and browser cache dirs so agents
   * that launch Playwright/Puppeteer keep working under the sandbox.
   */
  writablePaths: string[];
  /** Extra readable roots beyond the provider's defaults. */
  readablePaths?: string[];
  /**
   * Absolute paths the agent must not be able to read, even when a broader
   * grant (a writable state directory, a top-level `$HOME` entry) contains
   * them. Used for credentials that belong to the harness rather than the
   * agent, e.g. `~/.config/muse/auth.json` when Muse's own sandbox is
   * disabled to avoid nested Seatbelt on macOS.
   *
   * nono cannot express deny-over-allow, so it splits the containing grants
   * instead of passing a deny list through.
   */
  denyReadPaths?: string[];
  /**
   * Paths the harness's own file-edit tools may write, for providers whose
   * boundary covers only the shell (`native` with Claude Code). When set,
   * such a provider also restricts the built-in file tools: edits and writes
   * are allowed only under these paths, reads of {@link denyReadPaths} are
   * denied, and any tool call not allowed is denied without a prompt
   * (a `-p` run cannot answer one). Providers that confine the whole process
   * (nono, docker) already enforce `writablePaths` on every tool and ignore it.
   */
  fileToolWritablePaths?: string[];
  /**
   * Unix sockets the agent may connect to, for providers that gate socket
   * connects (nono's `--allow-unix-socket`). Used for a dashboard-owned MCP
   * bridge socket; the ssh-agent socket is added by the provider itself.
   */
  unixSockets?: string[];
  /**
   * Network policy. "open" keeps egress unrestricted — the agent needs LLM
   * APIs, git push, and package registries, so this is the default. Domain
   * allowlists are enforced by providers that support them (nono's proxy
   * filter and Docker's per-sandbox rules).
   */
  network: "open" | { allowedDomains: string[] };
  /**
   * The agent must not connect to servers on this machine, such as the
   * dashboard API, which trusts loopback callers. Set it together with a
   * {@link network} allowlist: nono's allowlist already blocks loopback, and
   * native Claude Code additionally needs local binding off.
   */
  blockLoopback?: boolean;
  /** Absolute path to the directory the agent operates in. */
  workingDir: string;
  /**
   * The wrapper, not the harness, enforces a read-only run: the working
   * directory is granted read-only and only the harness's own state and the
   * temp directory stay writable. Set when a read-only harness sandbox cannot
   * start nested (Codex `--sandbox read-only` inside nono).
   */
  readOnlyWorkingDir?: boolean;
  /**
   * Name of the harness being wrapped (e.g. "claude-code"). MicroVM providers
   * need it to address the agent by name inside the guest.
   */
  harnessName?: string;
  /**
   * Environment the child will actually be spawned with, before any
   * {@link WrappedCommand.env} overlay. Providers that adapt the child env
   * (e.g. nono redirects `BUN_INSTALL`) must decide against this, not against
   * the CLI process's own `process.env`: a caller (or a project env file) can
   * supply a different value in `spawnOptions.env`. Callers that omit it are
   * assumed to spawn with `process.env`.
   */
  env?: NodeJS.ProcessEnv;
}

/** The rewritten invocation returned by {@link SandboxProvider.wrapCommand}. */
export interface WrappedCommand {
  path: string;
  args: string[];
  /** Env additions the wrapper requires, merged over the spawn env. */
  env?: Record<string, string>;
  /**
   * Per-run teardown for resources that outlive the wrapper CLI process
   * (microVMs, per-run settings or profile directories). Callers invoke it
   * after the child exits or is reaped.
   * Kept on the wrapped command (not the provider) so concurrent runs
   * through one provider instance clean up independently.
   */
  cleanup?: () => Promise<void>;
}

export interface SandboxDetection {
  available: boolean;
  /** Human-readable reason when unavailable (missing binary, platform, deps). */
  reason?: string;
  version?: string;
  /**
   * Per-harness availability that overrides the provider-level result for
   * that harness. Set when usability depends on the harness (the native
   * sandbox probes the bwrap each harness runs on Linux); read it through
   * `detectionForHarness`.
   */
  harnesses?: Record<string, SandboxDetection>;
}

export interface SandboxProvider {
  /** Machine-readable identifier, e.g. "nono" or "docker". */
  readonly name: string;
  /** Human-readable name, e.g. "Anthropic Sandbox Runtime". */
  readonly displayName: string;
  /**
   * Selection priority for `AGENT_SANDBOX=auto` (higher wins). Providers with
   * priority <= 0 are never picked by auto and must be selected explicitly.
   */
  readonly priority: number;
  /**
   * Official documentation for installing and configuring the sandbox tool.
   * Surfaced by the `devintern sandbox` doctor so users can find setup steps
   * (auth, policies, packs) without leaving the terminal output.
   */
  readonly docsUrl?: string;
  /** Whether the provider is usable on this machine. */
  detect(): Promise<SandboxDetection>;
  /**
   * Restrict which harnesses this provider can wrap. Undefined means all.
   * MicroVM providers set this: only agents installed inside the guest work.
   */
  supportsHarness?(harnessName: string): boolean;
  /**
   * Whether this provider can run inside an enclosing sandbox. Kernel-namespace
   * wrappers (`nono`) and the in-process `native` sandbox cannot nest:
   * the inner instance cannot set up its namespaces/session state under the
   * outer confinement and exits before the agent starts. MicroVM providers
   * (`docker`) run the agent inside a guest, independent of the host
   * namespaces, so they may nest. Undefined means "cannot nest".
   */
  readonly canNestInSandbox?: boolean;
  /**
   * Rewrite the resolved agent invocation into its sandboxed form. The result
   * must be directly spawn()-able (no shell interpretation by the caller).
   */
  wrapCommand(
    path: string,
    args: readonly string[],
    policy: SandboxPolicy,
  ): WrappedCommand | Promise<WrappedCommand>;
}

export interface ResolvedSandbox {
  provider: SandboxProvider;
  detection: SandboxDetection;
  /** Harness name the sandbox was resolved for; threaded into the policy. */
  harnessName?: string;
}
