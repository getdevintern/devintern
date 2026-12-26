import { describe, expect, test } from "bun:test";

import { pauseAutomationEntry } from "../src/lib/automation/pause-entry";

const TRICKY = `# enabled = true
[[automations]]
id = "first"
enabled = true
prompt = """
[[automations]]
id = "second"
enabled = true  # not TOML: inside "the prompt"
\\"""
"""

  [[ automations ]] # indented
  # enabled = true
  "enabled"   =   true   # keep me
  id = 'second'
  note = '''
enabled = true
'''
  allowed = [
    "[[automations]]",
    # ]
  ]
[automations.extra]
enabled = true

[[automations]]
id = "third"
enabled = false

[worker]
enabled = true
`;

const paused = (text: string, id: string): string => {
  const result = pauseAutomationEntry(text, id);
  if (!result.ok) throw new Error(result.reason);
  return result.text;
};

describe("pauseAutomationEntry", () => {
  test("changes only the value of the named entry", () => {
    expect(paused(TRICKY, "second")).toBe(
      TRICKY.replace('"enabled"   =   true   # keep me', '"enabled"   =   false   # keep me'),
    );
    expect(paused(TRICKY, "first")).toBe(
      TRICKY.replace('id = "first"\nenabled = true', 'id = "first"\nenabled = false'),
    );
  });

  test("keeps Windows line ends and a missing final newline", () => {
    const text = '[[automations]]\r\nid = "a"\r\nenabled = true';
    expect(paused(text, "a")).toBe('[[automations]]\r\nid = "a"\r\nenabled = false');
  });

  test("a string can end in quotes", () => {
    const text = '[[automations]]\nid = "a"\nprompt = """say "hi""""\nenabled = true\n';
    expect(paused(text, "a")).toBe(text.replace("true", "false"));
  });

  test("a long prompt is no problem", () => {
    const prompt = 'Say "hi" to [everyone].\n'.repeat(20_000);
    const text = `[[automations]]\nid = "a"\nprompt = """\n${prompt}"""\nenabled = true\n`;
    expect(paused(text, "a")).toBe(text.replace("enabled = true", "enabled = false"));
  });

  test("refuses what it cannot find or edit", () => {
    expect(pauseAutomationEntry(TRICKY, "nope")).toEqual({ ok: false, reason: "not_found" });
    expect(pauseAutomationEntry("", "nope")).toEqual({ ok: false, reason: "not_found" });
    expect(pauseAutomationEntry(TRICKY, "third")).toEqual({ ok: false, reason: "already_paused" });
    expect(pauseAutomationEntry('automations = [{ id = "a", enabled = true }]\n', "a")).toEqual({
      ok: false,
      reason: "unsupported",
    });
  });
});
