import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const repoRoot = join(import.meta.dir, "..", "..", "..");

/** Binary names `scripts/install.sh` probes to decide whether to print the "install a coding agent" hint. */
function installScriptAgentNames(): string[] {
  const script = readFileSync(join(repoRoot, "scripts", "install.sh"), "utf8");
  const match = /have_agent_cli\(\) \{\n\s*for agent in ([^;]+);/.exec(script);
  if (!match?.[1]) throw new Error("have_agent_cli loop not found in scripts/install.sh");
  return match[1].trim().split(/\s+/).sort();
}

/** Default CLI binary of every harness in `@devintern/agent-harness`. */
function harnessDefaultPaths(): string[] {
  const dir = join(repoRoot, "packages", "agent-harness", "src", "harnesses");
  const names = new Set<string>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const source = readFileSync(join(dir, file), "utf8");
    for (const m of source.matchAll(/readonly defaultPath = "([^"]+)"/g)) {
      if (m[1]) names.add(m[1]);
    }
  }
  return [...names].sort();
}

/** A shell function's full definition, copied out of `scripts/install.sh`. */
function installScriptFunction(name: string): string {
  const script = readFileSync(join(repoRoot, "scripts", "install.sh"), "utf8");
  const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "m").exec(script);
  if (!match) throw new Error(`${name} not found in scripts/install.sh`);
  return match[0];
}

/** Runs `apparmor_userns_note` under `sh` against fake host files; returns its exit code and output. */
function runAppArmorNote(host: { restrict?: string; profiles?: string[]; loaded?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "install-apparmor-"));
  try {
    const restrictFile = join(dir, "apparmor_restrict_unprivileged_userns");
    const profileDir = join(dir, "apparmor.d");
    const loadedFile = join(dir, "profiles");
    mkdirSync(profileDir);
    if (host.restrict !== undefined) writeFileSync(restrictFile, `${host.restrict}\n`);
    for (const profile of host.profiles ?? []) writeFileSync(join(profileDir, profile), "");
    if (host.loaded !== undefined) writeFileSync(loadedFile, host.loaded);
    const program = [
      "set -eu",
      installScriptFunction("say"),
      installScriptFunction("apparmor_userns_note"),
      'apparmor_userns_note "$1" "$2" "$3"',
    ].join("\n");
    const result = Bun.spawnSync(["sh", "-c", program, "sh", restrictFile, profileDir, loadedFile]);
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SANDBOX_DOCS =
  "https://devintern.com/docs/code/sandboxing#native-sandbox-on-ubuntu-2310-and-later";

describe("scripts/install.sh", () => {
  test("agent CLI probe matches every harness default binary", () => {
    const harnesses = harnessDefaultPaths();
    expect(harnesses.length).toBeGreaterThan(0);
    expect(installScriptAgentNames()).toEqual(harnesses);
  });

  describe("AppArmor user-namespace note", () => {
    test("restricted host without a bwrap profile gets the note", () => {
      const result = runAppArmorNote({ restrict: "1" });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("AGENT_SANDBOX=nono");
      expect(result.stdout).toContain(SANDBOX_DOCS);
      expect(result.stderr).toBe("");
    });

    test("an unreadable loaded-profile list still gets the note", () => {
      const result = runAppArmorNote({ restrict: "1", loaded: "snap.lxd (enforce)\n" });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(SANDBOX_DOCS);
    });

    test("a loaded profile that only mentions bwrap in its name still gets the note", () => {
      const result = runAppArmorNote({ restrict: "1", loaded: "my-bwrap-wrapper (enforce)\n" });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(SANDBOX_DOCS);
    });

    test.each([
      ["no restriction sysctl (not Ubuntu 23.10+)", {}],
      ["restriction off", { restrict: "0" }],
      ["bwrap-userns-restrict installed", { restrict: "1", profiles: ["bwrap-userns-restrict"] }],
      ["bwrap profile installed", { restrict: "1", profiles: ["bwrap"] }],
      [
        "bwrap profile loaded",
        { restrict: "1", loaded: "unpriv_bwrap (enforce)\nbwrap (unconfined)\n" },
      ],
    ])("%s: no note", (_label, host) => {
      const result = runAppArmorNote(host);
      expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    });
  });
});
