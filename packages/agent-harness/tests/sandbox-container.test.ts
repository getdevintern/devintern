import { describe, expect, spyOn, test } from "bun:test";
import {
  CONTAINER_ASSERT_ENV,
  ContainerSandboxProvider,
  containerEvidence,
} from "../src/sandbox/providers/container.js";
import type { ContainerDetectDeps } from "../src/sandbox/providers/container.js";
import { applyNestingGuard } from "../src/spawn-agent.js";
import type { SandboxPolicy } from "../src/sandbox/types.js";

function deps(overrides: Partial<ContainerDetectDeps> = {}): ContainerDetectDeps {
  return { env: {}, exists: () => false, read: () => "0::/\n", ...overrides };
}

function policy(overrides: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return { writablePaths: ["/work"], network: "open", workingDir: "/work", ...overrides };
}

describe("containerEvidence", () => {
  test("reads the usual container markers", () => {
    expect(containerEvidence(deps({ exists: (p) => p === "/.dockerenv" }))).toBe("/.dockerenv");
    expect(containerEvidence(deps({ exists: (p) => p === "/run/.containerenv" }))).toBe(
      "/run/.containerenv",
    );
    expect(containerEvidence(deps({ env: { container: "podman" } }))).toBe("container=podman");
    expect(containerEvidence(deps({ env: { KUBERNETES_SERVICE_HOST: "10.0.0.1" } }))).toBe(
      "Kubernetes pod",
    );
    expect(containerEvidence(deps({ read: () => "12:cpu:/docker/abc\n" }))).toBe(
      "container cgroup",
    );
  });

  test("an explicit assertion covers a dedicated VM", () => {
    expect(containerEvidence(deps({ env: { [CONTAINER_ASSERT_ENV]: "1" } }))).toBe(
      `${CONTAINER_ASSERT_ENV}=1`,
    );
  });

  test("a plain host is not a container", () => {
    expect(containerEvidence(deps())).toBeUndefined();
    expect(containerEvidence(deps({ env: { [CONTAINER_ASSERT_ENV]: "0" } }))).toBeUndefined();
  });
});

describe("ContainerSandboxProvider", () => {
  test("is explicit-only and wraps nothing", async () => {
    const provider = new ContainerSandboxProvider(deps({ exists: (p) => p === "/.dockerenv" }));
    expect(provider.priority).toBe(0);
    expect(await provider.detect()).toEqual({ available: true, version: "detected: /.dockerenv" });
    expect(provider.wrapCommand("/usr/bin/codex", ["exec", "x"], policy())).toEqual({
      path: "/usr/bin/codex",
      args: ["exec", "x"],
    });
  });

  test("outside a container it is unavailable and names the override", async () => {
    const detection = await new ContainerSandboxProvider(deps()).detect();
    expect(detection.available).toBe(false);
    expect(detection.reason).toContain(`set ${CONTAINER_ASSERT_ENV}=1`);
  });

  test("warns that read-only and domain allowlists are not enforced", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      new ContainerSandboxProvider(deps()).wrapCommand(
        "/usr/bin/codex",
        [],
        policy({ readOnlyWorkingDir: true, network: { allowedDomains: ["api.openai.com"] } }),
      );
      const messages = warn.mock.calls.map((call) => String(call[0]));
      expect(messages.some((m) => m.includes("does not enforce read-only runs"))).toBe(true);
      expect(messages.some((m) => m.includes("AGENT_SANDBOX_ALLOWED_DOMAINS"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("applyNestingGuard in container mode", () => {
  test("turns codex's own sandbox off on every platform, write and read-only", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      for (const mode of ["workspace-write", "read-only"]) {
        const args = ["exec", "--sandbox", mode, "prompt"];
        expect(applyNestingGuard("container", "codex", args, platform)).toEqual([
          "exec",
          "--sandbox",
          "danger-full-access",
          "prompt",
        ]);
      }
    }
  });

  test("leaves other harnesses alone", () => {
    const claude = ["--dangerously-skip-permissions"];
    expect(applyNestingGuard("container", "claude-code", claude, "linux")).toBe(claude);
    const muse = ["exec", "--disable-approval"];
    expect(applyNestingGuard("container", "muse", muse, "darwin")).toBe(muse);
  });
});
