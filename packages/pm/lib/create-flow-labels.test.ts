import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { runCreateFlow, runDirectCreate } from "./create-flow";
import type { PmEngine } from "./engine";

type CreateTaskArgs = Parameters<PmEngine["createTask"]>;

function mockEngine(options: { supportsLabels?: boolean; labelsApplyError?: string } = {}) {
  const calls: CreateTaskArgs[] = [];
  const engine = {
    backendName: "Jira",
    supportsAttachments: true,
    supportsLabels: options.supportsLabels ?? true,
    generateStory: async () => ({ summary: "S", description: "D" }),
    createTask: async (...args: CreateTaskArgs) => {
      calls.push(args);
      return {
        task: { key: "PROJ-1", url: "http://t/PROJ-1" },
        epicLinked: false,
        labelsApplied: !options.labelsApplyError,
        labelsApplyError: options.labelsApplyError,
        attachmentsUploaded: 0,
      };
    },
  } as unknown as PmEngine;
  return { engine, calls };
}

const paths = {
  direct: (engine: PmEngine, labels: string[]) =>
    runDirectCreate(engine, {
      draft: { summary: "S", description: "D" },
      issueType: "Task",
      labels,
    }),
  agent: (engine: PmEngine, labels: string[]) =>
    runCreateFlow({
      source: { type: "prompt", content: "Add login" },
      promptStyle: "pm",
      decompose: false,
      confirm: false,
      issueType: "Task",
      labels,
      interactiveHandle: null,
      config: { agent: { harness: { displayName: "Test" } } } as unknown as Parameters<
        typeof runCreateFlow
      >[0]["config"],
      engine,
    }),
};

describe.each(["direct", "agent"] as const)("--label in the %s create path", (path) => {
  const originalExitCode = process.exitCode;
  let errors: string[] = [];
  let spies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    errors = [];
    process.exitCode = 0;
    spies = [
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        errors.push(args.join(" "));
      }),
    ];
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    // Bun ignores `undefined` here, so reset explicitly or the runner exits non-zero.
    process.exitCode = originalExitCode ?? 0;
  });

  test("passes labels through to createTask", async () => {
    const { engine, calls } = mockEngine();
    await paths[path](engine, ["site", "backend"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1].labels).toEqual(["site", "backend"]);
    expect(calls[0]?.[1]).not.toHaveProperty("labelsPrevalidated");
    expect(process.exitCode).toBe(0);
  });

  test("an unknown label warns on stderr and sets a non-zero exit code", async () => {
    const { engine, calls } = mockEngine({ labelsApplyError: "Unknown label(s): nope" });
    await paths[path](engine, ["nope"]);
    expect(calls).toHaveLength(1);
    expect(errors.join("\n")).toContain("Failed to apply labels: Unknown label(s): nope");
    expect(errors.join("\n")).toContain("http://t/PROJ-1 was created without the requested labels");
    expect(process.exitCode).toBe(1);
  });

  test("a tracker without label support warns and still creates", async () => {
    const { engine, calls } = mockEngine({ supportsLabels: false });
    await paths[path](engine, ["site"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1].labels).toBeUndefined();
    expect(errors.join("\n")).toContain("Jira does not support labels; --label site was ignored");
    expect(process.exitCode).toBe(0);
  });
});
