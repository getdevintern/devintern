import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AntigravityHarness } from "../src/harnesses/antigravity.js";
import { ClaudeCodeHarness } from "../src/harnesses/claude-code.js";
import { ClineHarness } from "../src/harnesses/cline.js";
import { CodexHarness } from "../src/harnesses/codex.js";
import { CursorHarness } from "../src/harnesses/cursor.js";
import {
  DEEPSEEK_HEADLESS_PROFILE_PATH,
  DEEPSEEK_TESTED_VERSION,
  DeepSeekHarness,
} from "../src/harnesses/deepseek.js";
import { GeminiHarness } from "../src/harnesses/gemini.js";
import { GooseHarness } from "../src/harnesses/goose.js";
import { GrokHarness } from "../src/harnesses/grok.js";
import { KiloCodeHarness } from "../src/harnesses/kilo-code.js";
import { KimiHarness } from "../src/harnesses/kimi.js";
import { MuseHarness } from "../src/harnesses/muse.js";
import { OpencodeHarness } from "../src/harnesses/opencode.js";
import { PiHarness, composePiModelWithEffort } from "../src/harnesses/pi.js";
import { QwenCodeHarness } from "../src/harnesses/qwen.js";
import { ReasonixHarness } from "../src/harnesses/reasonix.js";

describe("ClaudeCodeHarness", () => {
  const h = new ClaudeCodeHarness();

  test("metadata", () => {
    expect(h.name).toBe("claude-code");
    expect(h.displayName).toBe("Claude Code");
    expect(h.defaultPath).toBe("claude");
    expect(h.promptFlag).toBe("-p");
    expect(h.supportsMaxTurns).toBe(true);
    expect(h.supportsStructuredOutput).toBe(true);
    expect(h.supportsEffort).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual([]);
  });

  test("buildArgs with all options", () => {
    expect(h.buildArgs({ skipPermissions: true, model: "opus", maxTurns: 5 })).toEqual([
      "--dangerously-skip-permissions",
      "--model",
      "opus",
      "--max-turns",
      "5",
    ]);
  });

  test("buildArgs partial options", () => {
    expect(h.buildArgs({ model: "sonnet" })).toEqual(["--model", "sonnet"]);
  });

  test("buildArgs structured output", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual(["--output-format", "json"]);
    expect(h.buildArgs({ skipPermissions: true, model: "opus", structuredOutput: true })).toEqual([
      "--dangerously-skip-permissions",
      "--model",
      "opus",
      "--output-format",
      "json",
    ]);
  });

  test("buildArgs emits effort via the --effort flag", () => {
    expect(h.buildArgs({ model: "sonnet", effort: "high" })).toEqual([
      "--model",
      "sonnet",
      "--effort",
      "high",
    ]);
    expect(h.buildArgs({ effort: "low" })).toEqual(["--effort", "low"]);
    expect(h.buildArgs({ effort: "medium" })).toEqual(["--effort", "medium"]);
  });

  test("buildArgs omits effort when unset (default behavior unchanged)", () => {
    expect(h.buildArgs({ model: "sonnet" })).toEqual(["--model", "sonnet"]);
  });
});

describe("ClineHarness", () => {
  const h = new ClineHarness();

  test("metadata", () => {
    expect(h.name).toBe("cline");
    expect(h.displayName).toBe("Cline");
    expect(h.defaultPath).toBe("cline");
    expect(h.promptFlag).toBeUndefined();
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual(["task"]);
  });

  test("buildArgs with all options", () => {
    expect(h.buildArgs({ skipPermissions: true, model: "gpt-4" })).toEqual([
      "task",
      "--yolo",
      "--model",
      "gpt-4",
    ]);
  });

  test("buildArgs emits effort via the --thinking flag (cline's reasoning-effort control)", () => {
    expect(h.buildArgs({ model: "claude-sonnet-4-5", effort: "high" })).toEqual([
      "task",
      "--model",
      "claude-sonnet-4-5",
      "--thinking",
      "high",
    ]);
    expect(h.buildArgs({ effort: "low" })).toEqual(["task", "--thinking", "low"]);
    expect(h.buildArgs({ effort: "medium" })).toEqual(["task", "--thinking", "medium"]);
  });

  test("buildArgs structured output", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual(["task", "--json"]);
    expect(h.buildArgs({ skipPermissions: true, structuredOutput: true })).toEqual([
      "task",
      "--yolo",
      "--json",
    ]);
  });
});

describe("CodexHarness", () => {
  const h = new CodexHarness();

  test("metadata", () => {
    expect(h.name).toBe("codex");
    expect(h.displayName).toBe("Codex");
    expect(h.defaultPath).toBe("codex");
    expect(h.promptFlag).toBeUndefined();
    expect(h.supportsMaxTurns).toBeUndefined();
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual(["exec", "--skip-git-repo-check"]);
  });

  test("buildArgs structured output", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual([
      "exec",
      "--skip-git-repo-check",
      "--json",
    ]);
  });

  test("buildArgs with all options", () => {
    expect(h.buildArgs({ skipPermissions: true, model: "gpt-4o" })).toEqual([
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
      "-c",
      'approval_policy="never"',
      "-c",
      "sandbox_workspace_write.network_access=true",
      "-c",
      "features.network_proxy.enabled=true",
      "-c",
      "features.network_proxy.allow_local_binding=true",
      "-c",
      'features.network_proxy.domains={ "*" = "allow" }',
      "--model",
      "gpt-4o",
    ]);
  });

  test("buildArgs emits effort as a model_reasoning_effort config override", () => {
    expect(h.buildArgs({ model: "gpt-5.2", effort: "high" })).toEqual([
      "exec",
      "--skip-git-repo-check",
      "--model",
      "gpt-5.2",
      "-c",
      'model_reasoning_effort="high"',
    ]);
    expect(h.buildArgs({ effort: "low" })).toEqual([
      "exec",
      "--skip-git-repo-check",
      "-c",
      'model_reasoning_effort="low"',
    ]);
    expect(h.buildArgs({ effort: "medium" })).toEqual([
      "exec",
      "--skip-git-repo-check",
      "-c",
      'model_reasoning_effort="medium"',
    ]);
  });

  test("buildArgs omits effort override when unset (default behavior unchanged)", () => {
    expect(h.buildArgs({})).toEqual(["exec", "--skip-git-repo-check"]);
    expect(h.buildArgs({ model: "gpt-5.2" })).toEqual([
      "exec",
      "--skip-git-repo-check",
      "--model",
      "gpt-5.2",
    ]);
  });
});

describe("CursorHarness", () => {
  const h = new CursorHarness();

  test("metadata", () => {
    expect(h.name).toBe("cursor");
    expect(h.displayName).toBe("Cursor");
    expect(h.defaultPath).toBe("cursor-agent");
    expect(h.promptFlag).toBeUndefined();
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual(["-p"]);
  });

  test("buildArgs structured output", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual(["-p", "--output-format", "json"]);
  });

  test("buildArgs with all options", () => {
    expect(h.buildArgs({ skipPermissions: true, model: "claude-3" })).toEqual([
      "-p",
      "--force",
      "--trust",
      "--approve-mcps",
      "--model",
      "claude-3",
    ]);
  });
});

describe("AntigravityHarness", () => {
  const h = new AntigravityHarness();

  test("metadata", () => {
    expect(h.name).toBe("antigravity");
    expect(h.displayName).toBe("Antigravity CLI");
    expect(h.defaultPath).toBe("agy");
    expect(h.promptFlag).toBe("-p");
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual([]);
  });

  test("buildArgs structured output", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual(["--output-format", "json"]);
  });

  test("buildArgs with skipPermissions", () => {
    expect(h.buildArgs({ skipPermissions: true })).toEqual(["--dangerously-skip-permissions"]);
  });

  test("buildArgs does not emit yolo/skip flags when skipPermissions is false", () => {
    expect(h.buildArgs({ skipPermissions: false })).toEqual([]);
  });

  test("buildArgs with model (stable CLI flag since v1.0.5)", () => {
    expect(h.buildArgs({ model: "gemini-3.5-flash-medium" })).toEqual([
      "--model",
      "gemini-3.5-flash-medium",
    ]);
  });

  test("buildArgs with skipPermissions and model", () => {
    expect(h.buildArgs({ skipPermissions: true, model: "gemini-3.5-flash-medium" })).toEqual([
      "--dangerously-skip-permissions",
      "--model",
      "gemini-3.5-flash-medium",
    ]);
  });

  test("buildArgs ignores maxTurns (not a stable CLI flag)", () => {
    expect(h.buildArgs({ maxTurns: 10 })).toEqual([]);
  });

  test("buildArgs emits effort via the --effort flag (agy v1.1.5+)", () => {
    expect(h.buildArgs({ model: "gemini-3.5-flash-medium", effort: "high" })).toEqual([
      "--model",
      "gemini-3.5-flash-medium",
      "--effort",
      "high",
    ]);
    expect(h.buildArgs({ effort: "low" })).toEqual(["--effort", "low"]);
    expect(h.buildArgs({ effort: "medium" })).toEqual(["--effort", "medium"]);
  });
});

describe("GeminiHarness (deprecated re-export)", () => {
  test("is AntigravityHarness (does not target the retired gemini binary)", () => {
    const h = new GeminiHarness();
    expect(h).toBeInstanceOf(AntigravityHarness);
    expect(h.name).toBe("antigravity");
    expect(h.defaultPath).toBe("agy");
    expect(h.buildArgs({ skipPermissions: true })).toEqual(["--dangerously-skip-permissions"]);
  });
});

describe("GooseHarness", () => {
  const h = new GooseHarness();

  test("metadata", () => {
    expect(h.name).toBe("goose");
    expect(h.displayName).toBe("Goose");
    expect(h.defaultPath).toBe("goose");
    expect(h.promptFlag).toBe("-t");
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual(["run"]);
  });

  test("buildArgs structured output", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual(["run", "--output-format", "json"]);
  });

  test("buildArgs with all options", () => {
    expect(h.buildArgs({ skipPermissions: true, model: "gpt-4" })).toEqual([
      "run",
      "--no-session",
      "--model",
      "gpt-4",
    ]);
  });
});

describe("KiloCodeHarness", () => {
  const h = new KiloCodeHarness();

  test("metadata", () => {
    expect(h.name).toBe("kilo-code");
    expect(h.displayName).toBe("Kilo Code");
    expect(h.defaultPath).toBe("kilo");
    expect(h.promptFlag).toBeUndefined();
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual(["run"]);
  });

  test("buildArgs structured output", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual(["run", "--format", "json"]);
  });

  test("buildArgs with all options", () => {
    expect(h.buildArgs({ skipPermissions: true, model: "claude" })).toEqual([
      "run",
      "--auto",
      "--model",
      "claude",
    ]);
  });

  test("buildArgs emits effort via the --variant flag (provider-specific reasoning effort)", () => {
    expect(h.buildArgs({ model: "openai/gpt-5.2", effort: "high" })).toEqual([
      "run",
      "--model",
      "openai/gpt-5.2",
      "--variant",
      "high",
    ]);
    expect(h.buildArgs({ effort: "low" })).toEqual(["run", "--variant", "low"]);
    expect(h.buildArgs({ effort: "medium" })).toEqual(["run", "--variant", "medium"]);
  });
});

describe("KimiHarness", () => {
  const h = new KimiHarness();

  test("metadata", () => {
    expect(h.name).toBe("kimi");
    expect(h.displayName).toBe("Kimi CLI");
    expect(h.defaultPath).toBe("kimi");
    expect(h.promptFlag).toBe("--prompt");
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual(["--print"]);
  });

  test("buildArgs structured output (stream-json is Kimi's only structured format)", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual([
      "--print",
      "--output-format",
      "stream-json",
    ]);
  });

  test("buildArgs with all options", () => {
    expect(h.buildArgs({ skipPermissions: true, model: "kimi-k2" })).toEqual([
      "--print",
      "--yolo",
      "--model",
      "kimi-k2",
    ]);
  });

  test("buildArgs for Kimi Code omits --print and --yolo", () => {
    expect(
      h.buildArgs(
        { skipPermissions: true, model: "kimi-k2", structuredOutput: true },
        { printFlag: false },
      ),
    ).toEqual(["--model", "kimi-k2", "--output-format", "stream-json"]);
  });

  test.skipIf(process.platform === "win32")("probe tells the two Kimi CLIs apart", () => {
    const dir = mkdtempSync(join(tmpdir(), "kimi-probe-"));
    try {
      const cli = (name: string, body: string): string => {
        const path = join(dir, name);
        writeFileSync(path, `#!/bin/sh\n${body}\n`);
        chmodSync(path, 0o755);
        return path;
      };
      expect(h.probe(cli("legacy", "echo '--print --prompt'"))).toEqual({ printFlag: true });
      expect(h.probe(cli("code", "echo '-p, --prompt [prompt]'"))).toEqual({ printFlag: false });
      expect(h.probe(cli("broken", "exit 1"))).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MuseHarness", () => {
  const h = new MuseHarness();

  test("metadata", () => {
    expect(h.name).toBe("muse");
    expect(h.displayName).toBe("Muse Code");
    expect(h.defaultPath).toBe("muse");
    expect(h.promptFlag).toBeUndefined();
    expect(h.promptFileFlag).toBe("--prompt-file");
    expect(h.endOfOptionsMarker).toBe("--");
    expect(h.supportsMaxTurns).toBe(true);
    expect(h.supportsStructuredOutput).toBe(true);
    expect(h.supportsEffort).toBe(true);
    expect(h.supportedModes).toEqual(["readonly"]);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual(["exec", "--disable-request-user-input"]);
  });

  test("rejects known Muse versions older than 1.4.9 before spawning", () => {
    expect(() => h.buildArgs({}, { version: "muse 1.4.8", major: 1, minor: 4, patch: 8 })).toThrow(
      /Muse Code 1\.4\.9 or newer is required/,
    );
  });

  test("emits the headless question guard on 1.4.9+, newer versions, and unknown versions", () => {
    expect(h.buildArgs({}, { version: "1.4.9", major: 1, minor: 4, patch: 9 })).toEqual([
      "exec",
      "--disable-request-user-input",
    ]);
    expect(h.buildArgs({}, { version: "1.5.0", major: 1, minor: 5, patch: 0 })).toContain(
      "--disable-request-user-input",
    );
    expect(h.buildArgs({})).toContain("--disable-request-user-input");
  });

  test("buildArgs with all options", () => {
    expect(
      h.buildArgs({
        skipPermissions: true,
        model: "muse-spark-1.2",
        effort: "high",
        maxTurns: 25,
        workingDir: "/tmp/wt",
        structuredOutput: true,
      }),
    ).toEqual([
      "exec",
      "--disable-request-user-input",
      "--disable-approval",
      "--sandbox-network",
      "enabled",
      "--workspace",
      "/tmp/wt",
      "--model",
      "muse-spark-1.2",
      "--reasoning-effort",
      "high",
      "--json",
      "--max-model-steps",
      "25",
    ]);
  });

  test("network is opened only when permissions are skipped (headless)", () => {
    const automated = h.buildArgs({ skipPermissions: true });
    expect(automated).toContain("--sandbox-network");
    expect(automated).toContain("enabled");
    expect(automated).not.toContain("unrestricted");

    const interactive = h.buildArgs({ skipPermissions: false });
    expect(interactive).not.toContain("--sandbox-network");
  });

  test("buildArgs does not emit an approval flag when skipPermissions is false", () => {
    expect(h.buildArgs({ skipPermissions: false })).toEqual([
      "exec",
      "--disable-request-user-input",
    ]);
  });

  test("readonly mode uses the built-in read-only profile and never a bypass flag", () => {
    expect(h.buildArgs({ mode: "readonly", skipPermissions: true })).toEqual([
      "exec",
      "--disable-request-user-input",
      "--permission-profile",
      ":read-only",
    ]);
  });

  test("plan mode fails closed (no headless plan surface)", () => {
    expect(() => h.buildArgs({ mode: "plan" })).toThrow(/does not support agent mode "plan"/);
  });

  test("map maxTurns to --max-model-steps only when set", () => {
    expect(h.buildArgs({ maxTurns: 0 })).toContain("--max-model-steps");
    expect(h.buildArgs({})).not.toContain("--max-model-steps");
  });

  test("never puts the Meta API key on argv", () => {
    const previous = process.env.META_API_KEY;
    process.env.META_API_KEY = "sk-muse-test-secret";
    try {
      expect(h.buildArgs({ skipPermissions: true }).join(" ")).not.toContain("sk-muse-test-secret");
    } finally {
      if (previous === undefined) {
        delete process.env.META_API_KEY;
      } else {
        process.env.META_API_KEY = previous;
      }
    }
  });
});

describe("OpencodeHarness", () => {
  const h = new OpencodeHarness();

  test("metadata", () => {
    expect(h.name).toBe("opencode");
    expect(h.displayName).toBe("Opencode");
    expect(h.defaultPath).toBe("opencode");
    expect(h.promptFlag).toBeUndefined();
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual(["run", "--print-logs", "--log-level", "ERROR"]);
  });

  test("buildArgs structured output", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual([
      "run",
      "--print-logs",
      "--log-level",
      "ERROR",
      "--format",
      "json",
    ]);
  });

  test("buildArgs with all options", () => {
    expect(h.buildArgs({ skipPermissions: true, model: "gpt-4", workingDir: "/tmp/wt" })).toEqual([
      "run",
      "--print-logs",
      "--log-level",
      "ERROR",
      "--dangerously-skip-permissions",
      "--dir",
      "/tmp/wt",
      "--model",
      "gpt-4",
    ]);
  });

  test("buildArgs forwards workingDir as --dir (opencode ignores spawn cwd)", () => {
    expect(h.buildArgs({ workingDir: "/tmp/devintern-review-worktree-feature-x" })).toEqual([
      "run",
      "--print-logs",
      "--log-level",
      "ERROR",
      "--dir",
      "/tmp/devintern-review-worktree-feature-x",
    ]);
  });

  test("buildArgs emits effort via the --variant flag (provider-specific reasoning effort)", () => {
    expect(h.buildArgs({ model: "openai/gpt-5.2", effort: "high" })).toEqual([
      "run",
      "--print-logs",
      "--log-level",
      "ERROR",
      "--model",
      "openai/gpt-5.2",
      "--variant",
      "high",
    ]);
    expect(h.buildArgs({ effort: "low" })).toEqual([
      "run",
      "--print-logs",
      "--log-level",
      "ERROR",
      "--variant",
      "low",
    ]);
    expect(h.buildArgs({ effort: "medium" })).toEqual([
      "run",
      "--print-logs",
      "--log-level",
      "ERROR",
      "--variant",
      "medium",
    ]);
  });
});

describe("OpencodeHarness (v2)", () => {
  const h = new OpencodeHarness();
  const v2 = { version: "2.0.23", major: 2 };

  test("v2 drops --print-logs/--log-level and runs a private server", () => {
    expect(h.buildArgs({}, v2)).toEqual(["run", "--standalone"]);
    expect(h.buildArgs({ structuredOutput: true }, v2)).toEqual([
      "run",
      "--standalone",
      "--format",
      "json",
    ]);
  });

  test("v2 folds effort into the model reference and omits --dir/--variant", () => {
    expect(
      h.buildArgs({ skipPermissions: true, model: "openai/gpt-5.2", effort: "high" }, v2),
    ).toEqual([
      "run",
      "--standalone",
      "--dangerously-skip-permissions",
      "--model",
      "openai/gpt-5.2#high",
    ]);
    expect(h.buildArgs({ workingDir: "/tmp/wt" }, v2)).toEqual(["run", "--standalone"]);
  });

  test("v2 constrained mode uses the plan agent without a YOLO flag", () => {
    expect(h.buildArgs({ mode: "plan", skipPermissions: true }, v2)).toEqual([
      "run",
      "--standalone",
      "--agent",
      "plan",
    ]);
  });

  test("v2 effort without a model is dropped (no --variant to attach it to)", () => {
    expect(h.buildArgs({ effort: "high" }, v2)).toEqual(["run", "--standalone"]);
  });

  test("v2 environment enables ERROR logs and pins $PWD to the working dir", () => {
    expect(h.buildEnv({ workingDir: "/tmp/wt" }, v2)).toEqual({
      OPENCODE_PRINT_LOGS: "1",
      OPENCODE_LOG_LEVEL: "ERROR",
      PWD: "/tmp/wt",
    });
    expect(h.buildEnv({}, v2)).toEqual({
      OPENCODE_PRINT_LOGS: "1",
      OPENCODE_LOG_LEVEL: "ERROR",
    });
  });

  test("v1 (probe unknown) keeps the legacy flag surface and no env overlay", () => {
    expect(h.buildArgs({}, { major: 1 })).toEqual(["run", "--print-logs", "--log-level", "ERROR"]);
    expect(h.buildEnv({ workingDir: "/tmp/wt" }, { major: 1 })).toBeUndefined();
  });
});

describe("PiHarness", () => {
  const h = new PiHarness();

  test("metadata", () => {
    expect(h.name).toBe("pi");
    expect(h.displayName).toBe("Pi");
    expect(h.defaultPath).toBe("pi");
    expect(h.promptFlag).toBe("-p");
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual([]);
  });

  test("buildArgs structured output (--mode json pairs with the -p prompt flag)", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual(["--mode", "json"]);
    expect(h.buildArgs({ model: "claude-sonnet-4-6:high", structuredOutput: true })).toEqual([
      "--model",
      "claude-sonnet-4-6:high",
      "--mode",
      "json",
    ]);
  });

  test("buildArgs with model", () => {
    expect(h.buildArgs({ model: "claude-sonnet-4-6:high" })).toEqual([
      "--model",
      "claude-sonnet-4-6:high",
    ]);
  });

  test("buildArgs composes effort into the model string (pi encodes thinking in --model)", () => {
    expect(h.buildArgs({ model: "claude-sonnet-4-6", effort: "high" })).toEqual([
      "--model",
      "claude-sonnet-4-6:high",
    ]);
    expect(h.buildArgs({ model: "openai/gpt-5.2", effort: "low" })).toEqual([
      "--model",
      "openai/gpt-5.2:low",
    ]);
  });

  test("buildArgs keeps an explicit :thinking suffix in the model string", () => {
    expect(h.buildArgs({ model: "claude-sonnet-4-6:low", effort: "high" })).toEqual([
      "--model",
      "claude-sonnet-4-6:low",
    ]);
  });

  test("buildArgs ignores effort without a model (nothing to compose onto) and warns", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message: string) => {
      warnings.push(message);
    };
    try {
      expect(h.buildArgs({ effort: "high" })).toEqual([]);
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("Pi (pi) composes reasoning effort into the model string");
    expect(warnings[0]).toContain("no model is set");
    expect(warnings[0]).toContain('ignoring effort "high"');
  });

  test("composePiModelWithEffort composition rules", () => {
    expect(composePiModelWithEffort(undefined, undefined)).toBeUndefined();
    expect(composePiModelWithEffort("claude-sonnet-4-6", undefined)).toBe("claude-sonnet-4-6");
    expect(composePiModelWithEffort(undefined, "high")).toBeUndefined();
    expect(composePiModelWithEffort("claude-sonnet-4-6", "medium")).toBe(
      "claude-sonnet-4-6:medium",
    );
    expect(composePiModelWithEffort("provider/model:low", "high")).toBe("provider/model:low");
  });
});

describe("Effort no-op for harnesses without support", () => {
  test("cursor ignores effort (no flags, no errors)", () => {
    const h = new CursorHarness();
    expect(h.buildArgs({ effort: "high" })).toEqual(["-p"]);
    expect(h.buildArgs({ model: "claude-3", effort: "low" })).toEqual([
      "-p",
      "--model",
      "claude-3",
    ]);
    expect(h.supportsEffort).toBeUndefined();
  });

  test("goose ignores effort (effort is env/config-only, no goose run flag)", () => {
    const h = new GooseHarness();
    expect(h.buildArgs({ effort: "high" })).toEqual(["run"]);
    expect(h.supportsEffort).toBeUndefined();
  });

  test("qwen ignores effort (slash command / settings only, no headless flag)", () => {
    const h = new QwenCodeHarness();
    expect(h.buildArgs({ effort: "high" })).toEqual([]);
    expect(h.supportsEffort).toBeUndefined();
  });

  test("kimi ignores effort (boolean --thinking toggle only, no effort levels)", () => {
    const h = new KimiHarness();
    expect(h.buildArgs({ effort: "high" })).toEqual(["--print"]);
    expect(h.supportsEffort).toBeUndefined();
  });
});

describe("QwenCodeHarness", () => {
  const h = new QwenCodeHarness();

  test("metadata", () => {
    expect(h.name).toBe("qwen");
    expect(h.displayName).toBe("Qwen Code");
    expect(h.defaultPath).toBe("qwen");
    expect(h.promptFlag).toBe("-p");
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual([]);
  });

  test("buildArgs structured output", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual(["--output-format", "json"]);
  });

  test("buildArgs with skipPermissions", () => {
    expect(h.buildArgs({ skipPermissions: true })).toEqual(["--yolo"]);
  });

  test("buildArgs with model", () => {
    expect(h.buildArgs({ model: "qwen3-coder-plus" })).toEqual(["--model", "qwen3-coder-plus"]);
  });

  test("buildArgs with skipPermissions and model", () => {
    expect(h.buildArgs({ skipPermissions: true, model: "qwen3-coder-plus" })).toEqual([
      "--yolo",
      "--model",
      "qwen3-coder-plus",
    ]);
  });
});

describe("GrokHarness", () => {
  const h = new GrokHarness();

  test("metadata", () => {
    expect(h.name).toBe("grok");
    expect(h.displayName).toBe("Grok Build");
    expect(h.defaultPath).toBe("grok");
    expect(h.promptFlag).toBe("-p");
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual(["--no-auto-update"]);
  });

  test("buildArgs structured output", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual([
      "--no-auto-update",
      "--output-format",
      "json",
    ]);
  });

  test("buildArgs with all options", () => {
    expect(
      h.buildArgs({
        skipPermissions: true,
        model: "grok-4.5",
        workingDir: "/tmp/wt",
      }),
    ).toEqual(["--no-auto-update", "--always-approve", "-m", "grok-4.5", "--cwd", "/tmp/wt"]);
  });

  test("buildArgs ignores maxTurns (not supported)", () => {
    expect(h.buildArgs({ maxTurns: 10 })).toEqual(["--no-auto-update"]);
  });

  test("buildArgs emits effort via the --effort flag (alias --reasoning-effort)", () => {
    expect(h.buildArgs({ model: "grok-4.5", effort: "high" })).toEqual([
      "--no-auto-update",
      "-m",
      "grok-4.5",
      "--effort",
      "high",
    ]);
    expect(h.buildArgs({ effort: "low" })).toEqual(["--no-auto-update", "--effort", "low"]);
    expect(h.buildArgs({ effort: "medium" })).toEqual(["--no-auto-update", "--effort", "medium"]);
  });
});

describe("ReasonixHarness", () => {
  const h = new ReasonixHarness();

  test("metadata", () => {
    expect(h.name).toBe("reasonix");
    expect(h.displayName).toBe("Reasonix");
    expect(h.defaultPath).toBe("reasonix");
    expect(h.promptFlag).toBeUndefined();
    expect(h.supportsStructuredOutput).toBe(true);
  });

  test("buildArgs empty", () => {
    expect(h.buildArgs({})).toEqual(["run"]);
  });

  test("buildArgs structured output", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual(["run", "--output-format", "json"]);
  });

  test("buildArgs with model", () => {
    expect(h.buildArgs({ model: "deepseek-pro" })).toEqual(["run", "--model", "deepseek-pro"]);
  });

  test("buildArgs emits effort via the --effort flag (reasonix session override)", () => {
    expect(h.buildArgs({ model: "deepseek-pro", effort: "high" })).toEqual([
      "run",
      "--model",
      "deepseek-pro",
      "--effort",
      "high",
    ]);
    expect(h.buildArgs({ effort: "low" })).toEqual(["run", "--effort", "low"]);
    expect(h.buildArgs({ effort: "medium" })).toEqual(["run", "--effort", "medium"]);
  });

  test("buildArgs ignores skipPermissions and maxTurns", () => {
    expect(h.buildArgs({ skipPermissions: true, maxTurns: 10 })).toEqual(["run"]);
  });
});

describe("DeepSeekHarness (official dsh, experimental)", () => {
  const h = new DeepSeekHarness();

  test("metadata", () => {
    expect(h.name).toBe("deepseek");
    expect(h.displayName).toBe("DeepSeek Harness (experimental)");
    expect(h.defaultPath).toBe("dsh");
    expect(h.promptFlag).toBeUndefined();
    expect(h.supportsStructuredOutput).toBe(true);
    expect(h.supportsEffort).toBe(false);
  });

  test("buildArgs empty uses the documented headless invocation", () => {
    expect(h.buildArgs({})).toEqual(["headless"]);
  });

  test("buildArgs structured output adds --json", () => {
    expect(h.buildArgs({ structuredOutput: true })).toEqual(["headless", "--json"]);
  });

  test("buildArgs ignores unsupported headless flags but warns about the model", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message: string) => {
      warnings.push(message);
    };
    try {
      expect(
        h.buildArgs({
          model: "deepseek-v4-pro",
          effort: "high",
          skipPermissions: true,
          maxTurns: 10,
          structuredOutput: true,
        }),
      ).toEqual(["headless", "--json"]);
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("selects its model from the dsh headless profile");
    expect(warnings[0]).toContain('ignoring model "deepseek-v4-pro"');
    expect(warnings[0]).toContain("$DSH_HOME/profiles/headless/cordis.patch.yml");
  });

  test("stays quiet for DevIntern's internal turn caps and permission-skip", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message: string) => {
      warnings.push(message);
    };
    try {
      // Code passes these on every implementation (500) and analysis (10) run;
      // PM passes 100 for every story run.
      expect(h.buildArgs({ skipPermissions: true, maxTurns: 500 })).toEqual(["headless"]);
      expect(h.buildArgs({ skipPermissions: true, maxTurns: 100 })).toEqual(["headless"]);
      expect(h.buildArgs({ skipPermissions: true, maxTurns: 10 })).toEqual(["headless"]);
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings).toEqual([]);
  });

  test("warns when a user requests a non-default max-turns value", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message: string) => {
      warnings.push(message);
    };
    try {
      expect(h.buildArgs({ skipPermissions: true, maxTurns: 2000 })).toEqual(["headless"]);
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("maxTurns=2000");
    expect(warnings[0]).not.toContain("skipPermissions");
  });

  test("does not warn when no unsupported option is configured", () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message: string) => {
      warnings.push(message);
    };
    try {
      expect(h.buildArgs({ structuredOutput: true })).toEqual(["headless", "--json"]);
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings).toEqual([]);
  });

  test("buildEnv requests autonomous execution for unattended runs", () => {
    const originalMode = process.env.DSH_PERMISSION_MODE;
    delete process.env.DSH_PERMISSION_MODE;
    try {
      expect(h.buildEnv({ skipPermissions: true })).toEqual({
        DSH_PERMISSION_MODE: "danger-full-access",
      });
      // A spawn that does not request permission-skip leaves the profile's
      // workspace-write/ask default in place.
      expect(h.buildEnv({ skipPermissions: false })).toBeUndefined();
      expect(h.buildEnv({})).toBeUndefined();

      // An explicit profile mode wins, so users can keep dsh's own sandbox.
      process.env.DSH_PERMISSION_MODE = "workspace-write";
      expect(h.buildEnv({ skipPermissions: true })).toBeUndefined();
    } finally {
      if (originalMode === undefined) delete process.env.DSH_PERMISSION_MODE;
      else process.env.DSH_PERMISSION_MODE = originalMode;
    }
  });

  test("probe warns when the installed dsh differs from the verified version", () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-probe-"));
    const cli = join(dir, "dsh");
    writeFileSync(cli, '#!/bin/sh\necho "0.9.0-rc.1"\n');
    chmodSync(cli, 0o755);
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message: string) => {
      warnings.push(message);
    };
    try {
      expect(h.probe(cli)).toEqual({ version: "0.9.0-rc.1", major: 0 });
    } finally {
      console.warn = originalWarn;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("0.9.0-rc.1");
    expect(warnings[0]).toContain(DEEPSEEK_TESTED_VERSION);
  });

  test("probe stays quiet on the verified version and when the CLI is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-probe-"));
    const cli = join(dir, "dsh");
    writeFileSync(cli, `#!/bin/sh\necho "${DEEPSEEK_TESTED_VERSION}"\n`);
    chmodSync(cli, 0o755);
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message: string) => {
      warnings.push(message);
    };
    try {
      expect(h.probe(cli)).toEqual({ version: DEEPSEEK_TESTED_VERSION, major: 0 });
      expect(h.probe(join(dir, "missing-dsh"))).toEqual({});
    } finally {
      console.warn = originalWarn;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(warnings).toEqual([]);
  });

  test("records the verified upstream version", () => {
    expect(DEEPSEEK_TESTED_VERSION).toBe("0.2.1-rc.2");
    expect(DEEPSEEK_HEADLESS_PROFILE_PATH).toContain("profiles/headless/cordis.patch.yml");
  });
});

describe("ClaudeCodeHarness disallowedTools", () => {
  test("emits --disallowedTools only when requested", () => {
    const h = new ClaudeCodeHarness();
    expect(h.buildArgs({ disallowedTools: ["ReportFindings"] })).toEqual([
      "--disallowedTools",
      "ReportFindings",
    ]);
    expect(h.buildArgs({ skipPermissions: true })).not.toContain("--disallowedTools");
    expect(h.buildArgs({ disallowedTools: [] })).toEqual([]);
  });
});
