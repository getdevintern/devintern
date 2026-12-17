/**
 * Regression corpus for usage-limit classification. Fixtures and the rules for
 * adding one live in `fixtures/usage-limits/`.
 */

import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "child_process";
import { EventEmitter } from "events";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { Readable } from "stream";
import { classifyHarnessLimit } from "../src/classify-limit.js";
import { getHarness } from "../src/registry.js";
import { readCodexSessionLog } from "../src/task-events/codex.js";
import { followTaskEvents } from "../src/task-events/decode-child.js";
import type { AgentHarness, HarnessLimitExit, UsageLimitResult } from "../src/index.js";

const ROOT = join(import.meta.dir, "fixtures", "usage-limits");

/** The built-in harnesses. The global registry also holds what other tests register. */
const SUPPORTED_HARNESSES = [
  "antigravity",
  "claude-code",
  "cline",
  "codex",
  "cursor",
  "deepseek",
  "goose",
  "grok",
  "kilo-code",
  "kimi",
  "muse",
  "opencode",
  "pi",
  "qwen",
  "reasonix",
];

/**
 * Harnesses with no captured or reported limit: their limit fixtures are
 * constructed, so detection of their real limits is unverified. Remove a name
 * when you add such a fixture (and from the readme's list).
 */
const UNVERIFIED_HARNESSES = ["cline", "cursor", "deepseek", "kimi", "reasonix"];

interface RunFixture {
  description: string;
  provenance: "captured" | "reported" | "assumed";
  exitCode: number;
  stdout: string;
  stderr: string;
  events?: boolean;
  sessionLog?: string;
  expect: UsageLimitResult;
}

interface FalseDetectionFixture {
  description: string;
  text: string;
}

function jsonFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
}

function load<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** A run's output as the classifier sees it, decoded from events when it has them. */
function exitOf(harness: AgentHarness, fixture: RunFixture): HarnessLimitExit {
  const { exitCode, stdout, stderr } = fixture;
  if (fixture.sessionLog !== undefined) {
    const log = readCodexSessionLog(fixture.sessionLog, 0);
    if (!log) throw new Error("fixture's session log says nothing about the run");
    return {
      exitCode,
      stdout,
      stderr,
      events: { events: log.events, rawStdout: "", rawStderr: "" },
    };
  }
  if (!fixture.events) return { exitCode, stdout, stderr };
  const support = harness.taskEvents;
  if (!support) throw new Error(`${harness.name} has no task events`);
  const emitter = new EventEmitter();
  const rawOut = new Readable({ read() {} });
  const rawErr = new Readable({ read() {} });
  const child = Object.assign(emitter, { stdout: rawOut, stderr: rawErr });
  const run = followTaskEvents(child as unknown as ChildProcess, support, {
    args: [],
    cwd: "/repo",
    env: {},
    now: () => 0,
  });
  let text = "";
  let diagnostics = "";
  child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (diagnostics += chunk.toString()));
  rawOut.emit("data", Buffer.from(stdout));
  rawErr.emit("data", Buffer.from(stderr));
  rawOut.emit("end");
  rawErr.emit("end");
  emitter.emit("close");
  const events = run.events();
  if (!events) throw new Error("fixture produced no events");
  return { exitCode, stdout: text, stderr: diagnostics, events };
}

const harnessDirs = readdirSync(ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== "false-detections")
  .map((entry) => entry.name)
  .sort();

describe("usage-limit corpus", () => {
  for (const name of harnessDirs) {
    describe(name, () => {
      const harness = getHarness(name);
      for (const file of jsonFiles(join(ROOT, name))) {
        const fixture = load<RunFixture>(join(ROOT, name, file));
        test(`${file.replace(/\.json$/, "")} (${fixture.provenance})`, () => {
          if (!harness) throw new Error(`unknown harness ${name}`);
          const result = classifyHarnessLimit(harness, exitOf(harness, fixture));
          expect({
            limited: result.limited,
            ...(result.limited
              ? {
                  source: result.source,
                  ...(result.resetsAt ? { resetsAt: result.resetsAt } : {}),
                  ...(result.period ? { period: result.period } : {}),
                }
              : {}),
          }).toEqual(fixture.expect);
        });
      }
    });
  }

  test("every registered harness has a fixture of a real or expected limit", () => {
    expect(harnessDirs).toEqual(SUPPORTED_HARNESSES);
    for (const name of SUPPORTED_HARNESSES) {
      const dir = join(ROOT, name);
      const fixtures = jsonFiles(dir).map((file) => load<RunFixture>(join(dir, file)));
      expect({ name, hasLimit: fixtures.some((f) => f.expect.limited) }).toEqual({
        name,
        hasLimit: true,
      });
    }
  });

  test("only the harnesses listed as unverified lack a captured or reported limit", () => {
    const unverified = SUPPORTED_HARNESSES.filter((name) => {
      const dir = join(ROOT, name);
      return !jsonFiles(dir)
        .map((file) => load<RunFixture>(join(dir, file)))
        .some((f) => f.expect.limited && f.provenance !== "assumed");
    });
    expect(unverified).toEqual(UNVERIFIED_HARNESSES);
  });

  describe("past false detections", () => {
    const dir = join(ROOT, "false-detections");
    for (const file of jsonFiles(dir)) {
      const { text } = load<FalseDetectionFixture>(join(dir, file));
      test(file.replace(/\.json$/, ""), () => {
        for (const name of harnessDirs) {
          const harness = getHarness(name);
          if (!harness) throw new Error(`unknown harness ${name}`);
          const onStdout = classifyHarnessLimit(harness, { exitCode: 1, stdout: text, stderr: "" });
          const onStderr = classifyHarnessLimit(harness, { exitCode: 1, stdout: "", stderr: text });
          expect({ name, stdout: onStdout.limited, stderr: onStderr.limited }).toEqual({
            name,
            stdout: false,
            stderr: false,
          });
        }
      });
    }
  });
});
