/**
 * `AGENT_SANDBOX=container`: the container (or a dedicated, isolated VM) the
 * agent already runs in is the boundary. Nothing is wrapped.
 *
 * Useful where per-run sandboxes cannot start: Docker's default seccomp
 * profile blocks the user namespaces bubblewrap needs, so Codex's own sandbox
 * and the native provider fail inside most containers. In this mode harness
 * sandboxes that cannot start are turned off (see `applyNestingGuard`), so
 * read-only runs and domain allowlists are not enforced by DevIntern: the
 * container's own mounts, network, and user are the controls.
 *
 * Explicit-only (priority 0): `auto` never picks it, because choosing to trust
 * the environment as the boundary is the operator's decision.
 */

import { existsSync, readFileSync } from "fs";
import type { SandboxDetection, SandboxPolicy, SandboxProvider, WrappedCommand } from "../types.js";

/** Asserts the environment is an isolated container or VM when detection can't tell. */
export const CONTAINER_ASSERT_ENV = "DEVINTERN_IN_CONTAINER";

/** Host access, injectable for tests. */
export interface ContainerDetectDeps {
  env: NodeJS.ProcessEnv;
  exists: (path: string) => boolean;
  read: (path: string) => string | undefined;
}

const defaultDeps: ContainerDetectDeps = {
  get env() {
    return process.env;
  },
  exists: existsSync,
  read: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
};

const CGROUP_MARKERS = /docker|containerd|kubepods|libpod|lxc|crio/;

/**
 * Why this process looks like it runs in a container, or undefined.
 *
 * @param deps - Host access.
 * @returns A short evidence string (for the doctor), or undefined.
 */
export function containerEvidence(deps: ContainerDetectDeps = defaultDeps): string | undefined {
  if (deps.env[CONTAINER_ASSERT_ENV] === "1") return `${CONTAINER_ASSERT_ENV}=1`;
  if (deps.exists("/.dockerenv")) return "/.dockerenv";
  if (deps.exists("/run/.containerenv")) return "/run/.containerenv";
  if (deps.env.container) return `container=${deps.env.container}`;
  if (deps.env.KUBERNETES_SERVICE_HOST) return "Kubernetes pod";
  if (CGROUP_MARKERS.test(deps.read("/proc/1/cgroup") ?? "")) return "container cgroup";
  return undefined;
}

export class ContainerSandboxProvider implements SandboxProvider {
  readonly name = "container";
  readonly displayName = "Container boundary (no per-run sandbox)";
  readonly priority = 0;
  // Wraps nothing, so an enclosing sandbox never stops it from "starting".
  readonly canNestInSandbox = true;
  readonly docsUrl = "https://devintern.com/docs/code/sandboxing#container";

  constructor(private readonly deps: ContainerDetectDeps = defaultDeps) {}

  async detect(): Promise<SandboxDetection> {
    const evidence = containerEvidence(this.deps);
    if (evidence) return { available: true, version: `detected: ${evidence}` };
    return {
      available: false,
      reason:
        "not running inside a container (no /.dockerenv, /run/.containerenv, container env, or container cgroup). " +
        `If this machine is a dedicated, isolated VM, set ${CONTAINER_ASSERT_ENV}=1`,
    };
  }

  wrapCommand(path: string, args: readonly string[], policy: SandboxPolicy): WrappedCommand {
    if (policy.readOnlyWorkingDir) {
      console.warn(
        "⚠️  AGENT_SANDBOX=container does not enforce read-only runs: the agent can write to " +
          `${policy.workingDir}. Use nono for a read-only boundary.`,
      );
    }
    if (policy.network !== "open") {
      console.warn(
        "⚠️  AGENT_SANDBOX=container does not enforce AGENT_SANDBOX_ALLOWED_DOMAINS; restrict egress in the container's network settings.",
      );
    }
    return { path, args: [...args] };
  }
}
