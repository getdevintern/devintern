import { describe, expect, test } from "bun:test";
import { ClaudeCodeHarness } from "../src/harnesses/claude-code";
import { CodexHarness } from "../src/harnesses/codex";
import {
  CursorHarness,
  GrokHarness,
  OpencodeHarness,
  PiHarness,
} from "../src/harnesses";
import type { AgentHarness } from "../src/types";

const ID = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000";
const output = (stdout: string, stderr: string) => ({ stdout, stderr });

describe("claude-code session resume", () => {
  const harness = new ClaudeCodeHarness();
  const resume = harness.sessionResume;

  test("creates a UUID for each new session", () => {
    const first = resume.createSessionId!();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(resume.createSessionId!()).not.toBe(first);
  });

  test("starts a new run under the given id", () => {
    expect(harness.buildArgs({ skipPermissions: true, newSessionId: ID })).toEqual([
      "--dangerously-skip-permissions",
      "--session-id",
      ID,
    ]);
  });

  test("resumes with --resume and never combines it with --session-id", () => {
    expect(
      harness.buildArgs({ skipPermissions: true, resumeSessionId: ID, newSessionId: "other" }),
    ).toEqual(["--dangerously-skip-permissions", "--resume", ID]);
  });

  test("recognizes a missing session", () => {
    const message = `No conversation found with session ID: ${ID}`;
    expect(resume.isSessionMissing(output("", message), ID)).toBe(true);
    expect(resume.isSessionMissing(output(message, ""), ID)).toBe(true);
    expect(resume.isSessionMissing(output("", "API Error: 500"), ID)).toBe(false);
    expect(resume.isSessionMissing(output("", message), "another-id")).toBe(false);
  });
});

describe("codex session resume", () => {
  const harness = new CodexHarness();
  const resume = harness.sessionResume;
  const header = [
    "OpenAI Codex v0.178.0",
    "--------",
    "workdir: /work",
    "sandbox: workspace-write",
    `session id: ${ID}`,
    "--------",
    "user",
    "session id: 11111111-2222-3333-4444-555555555555",
  ].join("\n");

  test("leaves the id to the CLI and reads it from the stderr header", () => {
    expect(resume.createSessionId).toBeUndefined();
    expect(resume.readSessionId!(output("", header))).toBe(ID);
    expect(resume.readSessionId!(output(header, ""))).toBeUndefined();
    expect(resume.readSessionId!(output("", "Error: Not logged in."))).toBeUndefined();
  });

  test("resumes with the resume subcommand after the exec options", () => {
    const args = harness.buildArgs({
      skipPermissions: true,
      model: "gpt-test",
      resumeSessionId: ID,
    });
    expect(args.slice(0, 4)).toEqual([
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
    ]);
    expect(args.slice(-4)).toEqual(["--model", "gpt-test", "resume", ID]);
  });

  test("ignores newSessionId", () => {
    expect(harness.buildArgs({ newSessionId: ID })).toEqual(harness.buildArgs({}));
  });

  test("recognizes a missing session", () => {
    const message = `Error: thread/resume: thread/resume failed: no rollout found for thread id ${ID} (code -32600)`;
    expect(resume.isSessionMissing(output("", message), ID)).toBe(true);
    expect(resume.isSessionMissing(output("", "Error: Not logged in."), ID)).toBe(false);
    expect(resume.isSessionMissing(output("", message), "another-id")).toBe(false);
  });
});

describe("harnesses without session resume", () => {
  test.each([
    new CursorHarness(),
    new GrokHarness(),
    new OpencodeHarness(),
    new PiHarness(),
  ])("$name does not declare the capability", (harness: AgentHarness) => {
    expect(harness.sessionResume).toBeUndefined();
  });
});
