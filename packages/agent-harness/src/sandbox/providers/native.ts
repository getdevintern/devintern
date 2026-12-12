/**
 * Native sandbox provider: use the harness's own built-in OS sandbox.
 *
 * Two harnesses ship real OS-level sandboxing; this provider turns it on
 * and translates the DevIntern policy into each harness's config surface
 * instead of wrapping the process externally:
 *
 * - claude-code: native Bash-tool sandbox (Seatbelt/bubblewrap), configured
 *   via a generated settings file passed with `--settings`. Scope caveat:
 *   it confines Bash commands and their children, not the agent's own file
 *   Write/Edit tools (those go through the permission system we disable).
 * - codex: `--sandbox workspace-write` (already emitted by the codex
 *   harness) plus network/local-binding and
 *   `sandbox_workspace_write.writable_roots=[...]` config overrides.
 *
 * Both harnesses also receive a per-workspace writable Bun install/temp root
 * and its bin directory appended to PATH: `auto` selects this provider for
 * claude-code and codex, so leaving BUN_INSTALL at the read-only `~/.bun` would
 * keep `bun install` failing exactly as it did under nono before that fix.
 * Scoping the root per workspace and appending the bin directory keeps planted
 * launchers from shadowing system tools or leaking across repositories.
 *
 * Antigravity (the Gemini CLI successor) is deliberately not wired: its
 * `--sandbox` confines shell commands only (agent file tools bypass it),
 * exposes no writable-roots or network config, and under
 * --dangerously-skip-permissions the model's bypassSandbox retry is
 * auto-approved, voiding the boundary (antigravity-cli#36, #45). The
 * policy contract cannot be honored; revisit if those issues land.
 *
 * Zero install, so it has the highest auto priority. It cannot nest inside an
 * enclosing sandbox (same as the kernel wrappers): its boundary is the
 * harness's own OS sandbox, which would have to set up its namespaces under
 * the outer confinement and can exit before the agent starts.
 * The trade-off versus the external wrappers: the boundary is configured
 * and enforced inside the harness process rather than by the parent, and
 * (for claude-code) covers a narrower scope. Users who want the stronger
 * parent-enforced guarantee choose nono explicitly.
 *
 * On Linux both harnesses sandbox with bubblewrap, so detection runs an inert
 * bwrap probe per harness (see `bwrap-probe.ts`): a host where bwrap cannot
 * create namespaces (Ubuntu 23.10+ AppArmor userns restriction) reports the
 * harness unavailable, `auto` moves on to nono, and an explicit
 * `AGENT_SANDBOX=native` fails with the reason instead of every command failing.
 */

import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { applyCodexNetworkArgs } from "../../harnesses/codex.js";
import { bunSandboxOverlay, isPathWithin, trySandboxBunEnv } from "../bun-env.js";
import type { BunSandboxOverlay } from "../bun-env.js";
import { chromiumSandboxEnv } from "../browser-env.js";
import { defaultBwrapProbeDeps, probeNativeHarnesses } from "../bwrap-probe.js";
import type { BwrapProbeDeps } from "../bwrap-probe.js";
import { unsupportedPlatform } from "../probe.js";
import type { SandboxDetection, SandboxPolicy, SandboxProvider, WrappedCommand } from "../types.js";

/** Harnesses with a usable built-in OS sandbox. */
const NATIVE_CAPABLE = ["claude-code", "codex"];

/**
 * Built-in Claude Code tools a file-rule-confined run may use without a
 * prompt. Bash is confined by the sandbox itself; Edit and Write get
 * path-scoped rules; anything else (NotebookEdit, MCP tools not listed) is
 * denied by `dontAsk`.
 */
const CLAUDE_READ_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "LS",
  "Bash",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
];

/** Claude Code permission rule for an absolute path (`//abs/path`). */
function claudePathRule(tool: string, path: string, subtree: boolean): string {
  const absolute = `/${path.replace(/\/+$/, "")}`;
  return `${tool}(${absolute}${subtree ? "/**" : ""})`;
}

/**
 * `permissions` settings that confine Claude Code's own file tools to
 * {@link SandboxPolicy.fileToolWritablePaths}, or undefined when the policy
 * does not ask for it.
 *
 * `defaultMode: "dontAsk"` denies every tool call no allow rule matches
 * (instead of prompting, which a `-p` run cannot answer), so Edit and Write
 * work only under the listed paths. Deny rules win over allow rules, so
 * reads of `denyReadPaths` are refused even though Read is allowed. The run
 * must not also pass `--dangerously-skip-permissions`, which bypasses these
 * rules' mode.
 *
 * WebFetch runs in the Claude Code process, outside the Bash sandbox, so under
 * a network allowlist it is allowed for those hosts only.
 */
function claudeFileToolPermissions(
  policy: SandboxPolicy,
): { defaultMode: "dontAsk"; allow: string[]; deny: string[] } | undefined {
  const writable = policy.fileToolWritablePaths;
  if (!writable) return undefined;
  const { network } = policy;
  const readTools =
    network === "open"
      ? CLAUDE_READ_TOOLS
      : CLAUDE_READ_TOOLS.flatMap((tool) =>
          tool === "WebFetch"
            ? network.allowedDomains.map((domain) => `WebFetch(domain:${domain})`)
            : [tool],
        );
  const allow = [
    ...readTools,
    ...writable.flatMap((path) => [
      claudePathRule("Edit", path, true),
      claudePathRule("Write", path, true),
    ]),
  ];
  const deny = (policy.denyReadPaths ?? []).flatMap((path) => [
    claudePathRule("Read", path, false),
    claudePathRule("Read", path, true),
  ]);
  return { defaultMode: "dontAsk", allow, deny };
}

export class NativeSandboxProvider implements SandboxProvider {
  readonly name = "native";
  readonly displayName = "Harness native sandbox";
  readonly priority = 40; // above the external wrappers: zero install, nothing to set up
  readonly docsUrl =
    "https://devintern.com/docs/code/sandboxing#claude-code-native-sandbox-details";

  /** bwrap probe results per binary path; one provider instance per process. */
  private readonly probeCache = new Map<string, Promise<SandboxDetection>>();

  constructor(private readonly probeDeps: BwrapProbeDeps = defaultBwrapProbeDeps) {}

  async detect(): Promise<SandboxDetection> {
    const platform = unsupportedPlatform();
    if (platform) return platform;
    if (this.probeDeps.platform !== "linux") {
      // Nothing to install: the sandbox ships inside the harness CLI itself.
      return { available: true, version: `built into ${NATIVE_CAPABLE.join(", ")}` };
    }
    const harnesses = await probeNativeHarnesses(NATIVE_CAPABLE, this.probeDeps, this.probeCache);
    const usable = NATIVE_CAPABLE.filter((name) => harnesses[name]?.available);
    if (usable.length > 0) {
      const versions = [...new Set(usable.map((name) => harnesses[name]?.version))];
      return {
        available: true,
        version:
          `built into ${usable.join(", ")}` +
          (versions.length === 1 && versions[0] ? `, ${versions[0]}` : ""),
        harnesses,
      };
    }
    const reasons = [...new Set(NATIVE_CAPABLE.map((name) => harnesses[name]?.reason))];
    return {
      available: false,
      reason:
        reasons.length === 1
          ? (reasons[0] ?? "unavailable")
          : NATIVE_CAPABLE.map((name) => `${name}: ${harnesses[name]?.reason}`).join("; "),
      harnesses,
    };
  }

  supportsHarness(harnessName: string): boolean {
    return NATIVE_CAPABLE.includes(harnessName);
  }

  wrapCommand(path: string, args: readonly string[], policy: SandboxPolicy): WrappedCommand {
    const harnessName = policy.harnessName ?? "claude-code";
    switch (harnessName) {
      case "claude-code":
        return this.wrapClaudeCode(path, args, policy);
      case "codex":
        return this.wrapCodex(path, args, policy);
      default:
        throw new Error(
          `The "${harnessName}" harness has no built-in sandbox. ` +
            `Native sandboxing supports: ${NATIVE_CAPABLE.join(", ")}. ` +
            "Use AGENT_SANDBOX=nono for other harnesses.",
        );
    }
  }

  /**
   * Enable Claude Code's Bash-tool sandbox via a per-run settings file.
   *
   * `allowUnsandboxedCommands: false` closes the dangerouslyDisableSandbox
   * escape hatch, and `failIfUnavailable: true` makes a missing dependency a
   * hard failure instead of a silent unsandboxed fallback — matching the
   * resolver's "explicitly requested isolation never silently degrades" rule.
   *
   * Network must be granted explicitly: the sandbox default is deny-with-
   * prompt, and in `-p` print mode there is nobody to approve the prompt —
   * with the escape hatch also closed, network commands would hard-fail.
   * So the "open" policy is expressed as `allowedDomains: ["*"]`, and the
   * pieces agent runs rely on are pre-allowed: localhost binding (dev
   * servers, Playwright CDP) and the ssh-agent socket (git push over ssh).
   * Commands the sandbox cannot run at all (per upstream docs: docker;
   * Go CLIs like gh fail TLS under Seatbelt) are excluded so they run
   * outside it rather than hard-failing — exactly today's (unsandboxed)
   * behavior for those two commands, and no worse.
   */
  private wrapClaudeCode(
    path: string,
    args: readonly string[],
    policy: SandboxPolicy,
  ): WrappedCommand {
    const sshAgentSocket = process.env.SSH_AUTH_SOCK;
    const overlay = this.bunOverlay(policy);
    const allowWrite = [...policy.writablePaths];
    if (overlay?.usesCache && !isPathWithin(overlay.writablePath, allowWrite)) {
      allowWrite.push(overlay.writablePath);
    }
    const fileRules = claudeFileToolPermissions(policy);
    const denyRead = policy.denyReadPaths ?? [];
    const settings = {
      ...(fileRules ? { permissions: fileRules } : {}),
      sandbox: {
        enabled: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        failIfUnavailable: true,
        // With file-tool rules every command stays inside the sandbox: an
        // excluded `gh` could run shell aliases outside it.
        excludedCommands: fileRules ? [] : ["docker *", "gh *"],
        filesystem: {
          allowWrite,
          ...(denyRead.length > 0 ? { denyRead } : {}),
        },
        network: {
          allowedDomains: policy.network === "open" ? ["*"] : policy.network.allowedDomains,
          // On macOS local binding also lets commands connect to localhost.
          allowLocalBinding: !policy.blockLoopback,
          ...(policy.blockLoopback ? { deniedDomains: ["localhost", "127.0.0.1", "::1"] } : {}),
          ...(sshAgentSocket ? { allowUnixSockets: [sshAgentSocket] } : {}),
        },
      },
    };
    const settingsDir = mkdtempSync(join(tmpdir(), "devintern-native-sandbox-"));
    const settingsFile = join(settingsDir, "sandbox-settings.json");
    writeFileSync(settingsFile, JSON.stringify(settings, null, 2));

    // Chromium cannot build its own sandbox inside this one on Linux and
    // aborts at launch; point browser tools at a --no-sandbox launch.
    const browserEnv = chromiumSandboxEnv(settingsDir, policy.env ?? process.env);
    const env = overlay?.env || browserEnv ? { ...overlay?.env, ...browserEnv } : undefined;

    return {
      path,
      args: [...args, "--settings", settingsFile],
      env,
      // The settings dir is per run; remove it once the child has exited so
      // every sandboxed spawn does not leave a directory behind in tmpdir.
      cleanup: async () => {
        rmSync(settingsDir, { recursive: true, force: true });
      },
    };
  }

  /**
   * Codex already runs with `--sandbox workspace-write` (the codex harness
   * emits it alongside skip-permissions); ensure it is present and widen the
   * writable roots to the policy's extra paths via config overrides.
   */
  private wrapCodex(path: string, args: readonly string[], policy: SandboxPolicy): WrappedCommand {
    const outArgs = [...args];
    if (!outArgs.includes("--sandbox")) {
      outArgs.unshift("--sandbox", "workspace-write");
    }
    const configuredArgs = applyCodexNetworkArgs(outArgs, policy.network);
    const overlay = this.bunOverlay(policy);
    const writable = [...policy.writablePaths];
    if (overlay?.usesCache && !isPathWithin(overlay.writablePath, writable)) {
      writable.push(overlay.writablePath);
    }
    const extraRoots = writable.filter((p) => p !== policy.workingDir);
    if (extraRoots.length > 0) {
      configuredArgs.push(
        "-c",
        `sandbox_workspace_write.writable_roots=${JSON.stringify(extraRoots)}`,
      );
    }
    return { path, args: configuredArgs, env: overlay?.env };
  }

  /**
   * Adapt the child env (and report the root to grant) for Bun installs.
   *
   * Auto mode selects this provider for claude-code and codex, so the writable
   * Bun root has to be applied here too: without it `bun install` inside the
   * harness's own sandbox still hits the read-only `~/.bun`. The shared helper
   * keeps this aligned with nono instead of re-implementing the overlay.
   */
  private bunOverlay(policy: SandboxPolicy): BunSandboxOverlay | undefined {
    const bun = trySandboxBunEnv(undefined, policy.workingDir);
    if (!bun) return undefined;
    return bunSandboxOverlay(bun, policy.writablePaths, policy.env ?? process.env);
  }
}
