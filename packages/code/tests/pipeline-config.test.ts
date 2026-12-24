import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DEFAULT_PIPELINE, resolvePipelineSteps } from "../src/lib/task/pipeline-config";
import { registerStep } from "../src/lib/task/pipeline-registry";

let projectRoot: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "pipeline-config-"));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

describe("pipeline configuration", () => {
  test("exposes the plugin API through the package subpath", async () => {
    const api = await import("@getdevintern/code/pipeline");
    expect(api.registerStep).toBeFunction();
    expect(api.StepExecutionError).toBeFunction();
    expect(api.untrustedContentBlock).toBeFunction();
    expect(api.UNTRUSTED_CONTENT_NOTICE).toBeString();
    const name = `public-api-${randomUUID()}`;
    api.registerStep({ name, create: () => ({ name, run: async () => {} }) });
    expect(api.getStep(name)).toBeDefined();
  });

  test("keeps the existing delivery order when settings omit pipeline", async () => {
    expect(DEFAULT_PIPELINE.map((step) => step.use)).toEqual([
      "implement",
      "commit",
      "auto-review",
      "finalize",
    ]);
    expect((await resolvePipelineSteps(undefined, projectRoot)).map((step) => step.use)).toEqual([
      "commit",
      "auto-review",
      "finalize",
    ]);
  });

  test("allows multiple configured verifiers and a registered plugin", async () => {
    const name = `fixture-${randomUUID()}`;
    registerStep({
      name,
      create: (config) => ({
        name,
        run: async (context) => {
          context.warnings.push(String(config.threshold));
          return { kind: "continue" };
        },
      }),
    });
    const steps = await resolvePipelineSteps(
      {
        steps: [
          { use: "clarity" },
          { use: "implement" },
          { use: "commit" },
          { use: "verify", prompt: "functional", maxIterations: 2 },
          { use: name, threshold: 0.9 },
          { use: "verify", prompt: "security", onFail: "warn" },
          { use: "finalize" },
        ],
      },
      projectRoot,
    );

    expect(steps.map((step) => step.use)).toEqual([
      "commit",
      "verify",
      "plugin",
      "verify",
      "finalize",
    ]);
    expect(steps[1]).toEqual({ use: "verify", config: { prompt: "functional", maxIterations: 2 } });
    if (steps[2]?.use !== "plugin") throw new Error("plugin was not resolved");
    const warnings: string[] = [];
    await steps[2].step.run({ warnings } as never);
    expect(warnings).toEqual(["0.9"]);
  });

  test("loads a project-relative plugin module", async () => {
    const name = `plugin-${randomUUID()}`;
    writeFileSync(
      join(projectRoot, "my-step.ts"),
      `export default {
      name: ${JSON.stringify(name)},
      create(config) { return { name: ${JSON.stringify(name)}, async run(context) {
        context.warnings.push(String(config.label));
        return { kind: "continue" };
      } }; }
    };`,
    );
    const steps = await resolvePipelineSteps(
      {
        plugins: ["./my-step.ts"],
        steps: [
          { use: "implement" },
          { use: "commit" },
          { use: name, label: "loaded" },
          { use: "finalize" },
        ],
      },
      projectRoot,
    );

    expect(steps.map((step) => step.use)).toEqual(["commit", "plugin", "finalize"]);
    if (steps[1]?.use !== "plugin") throw new Error("plugin was not loaded");
    const warnings: string[] = [];
    await steps[1].step.run({ warnings } as never);
    expect(warnings).toEqual(["loaded"]);
  });

  test("rejects invalid ordering and unknown steps before running an agent", async () => {
    await expect(resolvePipelineSteps({ steps: [{ use: "commit" }] }, projectRoot)).rejects.toThrow(
      "follow implement",
    );
    await expect(
      resolvePipelineSteps(
        {
          steps: [{ use: "implement" }, { use: "verify" }, { use: "commit" }, { use: "finalize" }],
        },
        projectRoot,
      ),
    ).rejects.toThrow("follow commit");
    await expect(
      resolvePipelineSteps({ steps: [{ use: "implement" }, { use: "commit" }] }, projectRoot),
    ).rejects.toThrow("include implement, commit, and finalize");
    await expect(
      resolvePipelineSteps(
        {
          steps: [{ use: "implement" }, { use: "commit" }, { use: "unknown" }, { use: "finalize" }],
        },
        projectRoot,
      ),
    ).rejects.toThrow("Unknown pipeline step");
  });

  for (const use of ["verify", "auto-review"]) {
    const resolveStep = (options: Record<string, unknown>) =>
      resolvePipelineSteps(
        {
          steps: [
            { use: "implement" },
            { use: "commit" },
            { use, ...options },
            { use: "finalize" },
          ],
        },
        projectRoot,
      );

    test(`${use} takes its own harness, model, effort and fixModel`, async () => {
      const options = { harness: "claude", model: " sonnet ", effort: "medium", fixModel: "opus" };
      expect((await resolveStep(options))[1]).toMatchObject({
        use,
        config: { harness: "claude-code", model: "sonnet", effort: "medium", fixModel: "opus" },
      });
    });

    test.each([
      [{ harness: "nope" }, `${use}.harness "nope" is not a known agent harness`],
      [{ harness: "codex,grok" }, `${use}.harness must name a single agent harness`],
      [{ harness: 1 }, `${use}.harness must be a non-empty string`],
      [{ model: "" }, `${use}.model must be a non-empty string`],
      [{ effort: "huge" }, `${use}.effort "huge" must be one of low, medium, or high`],
      [{ fixModel: 5 }, `${use}.fixModel must be a non-empty string`],
    ])(`${use} rejects %p`, async (options, message) => {
      await expect(resolveStep(options)).rejects.toThrow(message);
    });
  }

  test("rejects malformed plugin and verifier configuration", async () => {
    await expect(resolvePipelineSteps({ plugins: [""] }, projectRoot)).rejects.toThrow("nonempty");
    await expect(
      resolvePipelineSteps(
        {
          steps: [
            { use: "implement" },
            { use: "commit" },
            { use: "verify", maxIterations: 0 },
            { use: "finalize" },
          ],
        },
        projectRoot,
      ),
    ).rejects.toThrow("positive integer");
    await expect(
      resolvePipelineSteps(
        {
          steps: [
            { use: "implement" },
            { use: "commit" },
            { use: "auto-review", maxIterations: 0 },
            { use: "finalize" },
          ],
        },
        projectRoot,
      ),
    ).rejects.toThrow("auto-review.maxIterations");
    writeFileSync(join(projectRoot, "invalid.ts"), "export default {};\n");
    await expect(resolvePipelineSteps({ plugins: ["./invalid.ts"] }, projectRoot)).rejects.toThrow(
      "name and create",
    );
  });
});
