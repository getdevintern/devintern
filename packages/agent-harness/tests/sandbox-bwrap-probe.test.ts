import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  APPARMOR_USERNS_HINT,
  bwrapProbeDetection,
  findCodexBundledBwrap,
} from "../src/sandbox/bwrap-probe.js";
import type { BwrapProbeDeps, BwrapProbeRun } from "../src/sandbox/bwrap-probe.js";
import { NativeSandboxProvider } from "../src/sandbox/providers/native.js";
import { NonoSandboxProvider } from "../src/sandbox/providers/nono.js";
import { decideHarnessSandbox } from "../src/sandbox/selection.js";
import type { DetectedSandboxProvider } from "../src/sandbox/detect.js";

const RTM_NEWADDR = "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n";

interface FakeHost {
  deps: BwrapProbeDeps;
  calls: string[];
}

function fakeHost(options: {
  platform?: NodeJS.Platform;
  path?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  run?: (command: string) => BwrapProbeRun;
}): FakeHost {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      platform: options.platform ?? "linux",
      env: options.env ?? {},
      findOnPath: (command) => options.path?.[command],
      run: async (command) => {
        calls.push(command);
        return options.run?.(command) ?? { status: 0, stderr: "" };
      },
    },
  };
}

/** Native (with the fake host) plus an available nono. */
async function detectionsFor(host: FakeHost): Promise<DetectedSandboxProvider[]> {
  const native = new NativeSandboxProvider(host.deps);
  return [
    { provider: native, detection: await native.detect() },
    { provider: new NonoSandboxProvider(), detection: { available: true, version: "nono 0.69" } },
  ];
}

describe("NativeSandboxProvider bwrap probe (Linux)", () => {
  test("probe succeeds → available for both harnesses", async () => {
    const host = fakeHost({ path: { bwrap: "/usr/bin/bwrap" } });
    const detection = await new NativeSandboxProvider(host.deps).detect();
    expect(detection.available).toBe(true);
    expect(detection.version).toContain("/usr/bin/bwrap");
    expect(detection.harnesses?.["claude-code"]?.available).toBe(true);
    expect(detection.harnesses?.codex?.available).toBe(true);
    // Both harnesses use the same PATH bwrap: probed once.
    expect(host.calls).toEqual(["/usr/bin/bwrap"]);
  });

  test("RTM_NEWADDR failure → unavailable with the AppArmor/nono hint", async () => {
    const host = fakeHost({
      path: { bwrap: "/usr/bin/bwrap" },
      run: () => ({ status: 1, stderr: RTM_NEWADDR }),
    });
    const detection = await new NativeSandboxProvider(host.deps).detect();
    expect(detection.available).toBe(false);
    expect(detection.reason).toContain("Failed RTM_NEWADDR");
    expect(detection.reason).toContain(APPARMOR_USERNS_HINT);
    expect(detection.harnesses?.codex?.available).toBe(false);
  });

  test("RTM_NEWADDR: auto falls through to nono; explicit native fails with the reason", async () => {
    const host = fakeHost({
      path: { bwrap: "/usr/bin/bwrap" },
      run: () => ({ status: 1, stderr: RTM_NEWADDR }),
    });
    const detections = await detectionsFor(host);
    const auto = decideHarnessSandbox({ sandboxName: "auto", harnessName: "codex", detections });
    expect(auto.kind === "provider" && auto.provider.name).toBe("nono");

    const explicit = decideHarnessSandbox({
      sandboxName: "native",
      harnessName: "codex",
      detections,
    });
    expect(explicit.kind).toBe("error");
    if (explicit.kind !== "error") return;
    expect(explicit.reason).toBe("unavailable");
    expect(explicit.message).toContain("AGENT_SANDBOX=nono (Landlock, no user namespaces)");
  });

  test("bwrap missing everywhere → unavailable with an install hint, no probe", async () => {
    const host = fakeHost({});
    const detection = await new NativeSandboxProvider(host.deps).detect();
    expect(detection.available).toBe(false);
    expect(detection.harnesses?.["claude-code"]?.reason).toContain("not found on PATH");
    expect(detection.harnesses?.codex?.reason).toContain("codex-resources/bwrap");
    expect(detection.reason).toContain("apt install bubblewrap");
    expect(host.calls).toEqual([]);
  });

  test("non-zero exit without a userns signature → generic reason, no AppArmor hint", () => {
    const detection = bwrapProbeDetection("/usr/bin/bwrap", {
      status: 1,
      stderr: "bwrap: Can't mount proc on /newroot/proc: Device or resource busy\n",
    });
    expect(detection.available).toBe(false);
    expect(detection.reason).toContain("Device or resource busy");
    expect(detection.reason).not.toContain("AppArmor");
    expect(detection.reason).toContain("AGENT_SANDBOX=nono");
  });

  test("timeout is reported as unavailable", () => {
    const detection = bwrapProbeDetection("/usr/bin/bwrap", {
      status: null,
      stderr: "",
      error: new Error("timed out after 5000ms"),
    });
    expect(detection.available).toBe(false);
    expect(detection.reason).toContain("timed out");
  });

  test("results are cached per process (one provider instance)", async () => {
    const host = fakeHost({ path: { bwrap: "/usr/bin/bwrap" } });
    const provider = new NativeSandboxProvider(host.deps);
    await provider.detect();
    await provider.detect();
    expect(host.calls).toEqual(["/usr/bin/bwrap"]);
  });

  test("non-Linux platforms are not probed", async () => {
    const host = fakeHost({ platform: "darwin" });
    const detection = await new NativeSandboxProvider(host.deps).detect();
    expect(detection.available).toBe(true);
    expect(detection.harnesses).toBeUndefined();
    expect(host.calls).toEqual([]);
  });
});

describe("Codex bundled bwrap", () => {
  let dir: string;

  beforeEach(() => {
    // realpath: the lookup follows symlinks (macOS tmpdir is one).
    dir = realpathSync(mkdtempSync(join(tmpdir(), "codex-bwrap-")));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function executable(path: string): string {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "#!/bin/sh\n");
    chmodSync(path, 0o755);
    return path;
  }

  test("npm layout: wrapper bin/codex.js → sibling platform package's codex-resources/bwrap", () => {
    const wrapper = executable(join(dir, "@openai", "codex", "bin", "codex.js"));
    const bwrap = executable(
      join(
        dir,
        "@openai",
        "codex-linux-x64",
        "vendor",
        "x86_64-unknown-linux-musl",
        "codex-resources",
        "bwrap",
      ),
    );
    expect(findCodexBundledBwrap(wrapper)).toBe(bwrap);
  });

  test("native layout: bin/codex → ../codex-resources/bwrap", () => {
    const codex = executable(join(dir, "bin", "codex"));
    const bwrap = executable(join(dir, "codex-resources", "bwrap"));
    expect(findCodexBundledBwrap(codex)).toBe(bwrap);
  });

  test("no PATH bwrap: codex probes its bundled copy; claude-code stays unavailable", async () => {
    const codex = executable(join(dir, "bin", "codex"));
    executable(join(dir, "codex-resources", "bwrap"));
    const host = fakeHost({ path: { codex } });
    const detections = await detectionsFor(host);
    const native = detections[0]!.detection;
    expect(native.available).toBe(true);
    expect(native.harnesses?.codex?.version).toContain("bundled");
    expect(host.calls).toEqual([join(dir, "codex-resources", "bwrap")]);

    const forCodex = decideHarnessSandbox({ sandboxName: "auto", harnessName: "codex", detections });
    expect(forCodex.kind === "provider" && forCodex.provider.name).toBe("native");
    const forClaude = decideHarnessSandbox({
      sandboxName: "auto",
      harnessName: "claude-code",
      detections,
    });
    expect(forClaude.kind === "provider" && forClaude.provider.name).toBe("nono");

    const explicit = decideHarnessSandbox({
      sandboxName: "native",
      harnessName: "claude-code",
      detections,
    });
    expect(explicit.kind === "error" && explicit.message).toContain('for the "claude-code" harness');
  });

  test("CODEX_CLI_PATH is honored when locating the bundled bwrap", async () => {
    const codex = executable(join(dir, "bin", "codex"));
    executable(join(dir, "codex-resources", "bwrap"));
    const host = fakeHost({ env: { CODEX_CLI_PATH: codex } });
    const detection = await new NativeSandboxProvider(host.deps).detect();
    expect(detection.harnesses?.codex?.available).toBe(true);
  });
});
