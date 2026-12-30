import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import type { ArtifactInput } from "../../../code/src/lib/artifacts/types";
import type { PipelineContext } from "../../../code/src/lib/task/pipeline-registry";
import type { TaskStepResult } from "../../../code/src/lib/task/step-runner";
import type { DemoRequest } from "./demo";
import { changedFiles, createDashboardScreenshotsStep } from "./step";
import type { StepRuntime } from "./step";

const DIFF =
  "diff --git a/packages/dashboard-ui/src/App.tsx b/packages/dashboard-ui/src/App.tsx\n+x\n";
const shots = (...routes: string[]): string =>
  JSON.stringify({ shots: routes.map((route) => ({ route })), notes: "note" });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shots-step-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** What the fake agent does on a call: write this plan, nothing, or throw. */
type Turn = string | null | Error;

interface Outcome {
  result: TaskStepResult;
  prompts: string[];
  captured: string[];
  artifacts: ArtifactInput[];
}

async function runStep(options: {
  turns?: Turn[];
  diff?: string;
  /** Routes whose capture fails. */
  broken?: string[];
  config?: Record<string, unknown>;
  runtime?: Partial<StepRuntime>;
  context?: Partial<Pick<PipelineContext, "pipelineDir" | "outputDir">>;
}): Promise<Outcome> {
  const { turns = [], broken = [] } = options;
  const prompts: string[] = [];
  const captured: string[] = [];
  const artifacts: ArtifactInput[] = [];
  const step = createDashboardScreenshotsStep({
    findChromium: () => "chromium",
    startDemo: async ({ stepDir }) => ({
      baseUrl: "http://127.0.0.1:1",
      dataDir: join(stepDir, "demo-data"),
    }),
    captureShot: async ({ shot, path }) => {
      captured.push(shot.route);
      if (broken.includes(shot.route)) throw new Error("boom");
      writeFileSync(path, "png");
    },
    ...options.runtime,
  }).create(options.config ?? {});
  const context = {
    taskContent: "Task body",
    workingDir: dir,
    pipelineDir: null,
    outputDir: join(dir, "out"),
    getDiff: () => options.diff ?? DIFF,
    artifacts: {
      addFile: async (input: ArtifactInput) => {
        artifacts.push(input);
        return { id: `id-${input.key}` };
      },
    },
    runAgentPrompt: async (prompt: string) => {
      const turn = turns[prompts.length];
      prompts.push(prompt);
      if (turn instanceof Error) throw turn;
      const path = /exact path: ("[^"]+")/.exec(prompt)?.[1];
      if (turn && path) writeFileSync(JSON.parse(path) as string, turn);
      return "";
    },
    ...options.context,
  } as unknown as PipelineContext;
  const result = (await step.run(context)) as TaskStepResult;
  return { result, prompts, captured, artifacts };
}

test("changedFiles lists both sides of every file in a diff", () => {
  const diff =
    "diff --git a/old.ts b/new.ts\n--- a/old.ts\ndiff --git a/x b/x\n+diff --git a/n b/n\n";
  expect(changedFiles(diff)).toEqual(["old.ts", "new.ts", "x"]);
  expect(changedFiles("")).toEqual([]);
});

test("a change outside the dashboard skips the step", async () => {
  const { result, prompts } = await runStep({ diff: "diff --git a/README.md b/README.md\n" });
  expect(result).toEqual({ kind: "continue", data: { skipped: "no dashboard changes" } });
  expect(prompts).toEqual([]);
  expect(existsSync(join(dir, "out"))).toBe(false);
});

test("the paths option replaces the trigger paths", async () => {
  const { result } = await runStep({ config: { paths: ["docs/"] } });
  expect(result.data).toHaveProperty("skipped");
});

test("an empty plan warns without a review", async () => {
  const { result, prompts, captured } = await runStep({ turns: [shots()] });
  expect(result).toMatchObject({ kind: "warn", reason: expect.stringContaining("note") });
  expect(prompts).toHaveLength(1);
  expect(captured).toEqual([]);
});

test("a missing or malformed first plan warns", async () => {
  for (const turn of [null, "nonsense", new Error("agent died")]) {
    const { result, artifacts } = await runStep({ turns: [turn] });
    expect(result.kind).toBe("warn");
    expect(artifacts).toEqual([]);
  }
});

test("a kept plan registers the first captures", async () => {
  const { result, prompts, captured, artifacts } = await runStep({
    turns: [shots("#/a", "#/b"), null],
    config: { keyPrefix: "shot" },
  });
  expect(result).toMatchObject({ kind: "continue", data: { review: "kept" } });
  expect(prompts).toHaveLength(2);
  expect(captured).toEqual(["#/a", "#/b"]);
  expect(artifacts.map((artifact) => artifact.key)).toEqual(["shot-1", "shot-2"]);
  for (const { path } of artifacts) expect(prompts[1]).toContain(path);
});

test("writing the same plan again does not capture twice", async () => {
  const { captured } = await runStep({ turns: [shots("#/a"), shots("#/a")] });
  expect(captured).toEqual(["#/a"]);
});

test("a replaced plan is captured once and only it is registered", async () => {
  const { result, prompts, captured, artifacts } = await runStep({
    turns: [shots("#/a", "#/b"), shots("#/c"), shots("#/d")],
  });
  expect(result).toMatchObject({ kind: "continue", data: { review: "replaced" } });
  expect(prompts).toHaveLength(2);
  expect(captured).toEqual(["#/a", "#/b", "#/c"]);
  expect(artifacts.map(({ key, title }) => [key, title])).toEqual([
    ["dashboard-screenshot-1", "Dashboard #/c"],
  ]);
});

test("a review that drops every shot publishes none", async () => {
  const { result, artifacts } = await runStep({ turns: [shots("#/a"), shots()] });
  expect(result.kind).toBe("warn");
  expect(artifacts).toEqual([]);
});

test("a failed or invalid review keeps the first captures", async () => {
  for (const turn of [new Error("agent died"), "nonsense", "{}", shots("https://evil.example")]) {
    const { result, artifacts } = await runStep({ turns: [shots("#/a"), turn] });
    expect(result).toMatchObject({ kind: "warn", data: { review: "failed" } });
    expect(artifacts.map((artifact) => artifact.title)).toEqual(["Dashboard #/a"]);
  }
});

test("a replacement that cannot be captured keeps the first captures", async () => {
  const { result, artifacts } = await runStep({
    turns: [shots("#/a"), shots("#/bad")],
    broken: ["#/bad"],
  });
  expect(result.kind).toBe("warn");
  expect(artifacts.map((artifact) => artifact.title)).toEqual(["Dashboard #/a"]);
});

test("one failed shot keeps the others and is reported to the review", async () => {
  const { result, prompts, artifacts } = await runStep({
    turns: [shots("#/a", "#/bad", "#/c"), null],
    broken: ["#/bad"],
  });
  expect(result).toMatchObject({ kind: "warn", reason: expect.stringContaining("#/bad: boom") });
  expect(prompts[1]).toContain("capture failed: boom");
  expect(artifacts.map((artifact) => artifact.key)).toEqual([
    "dashboard-screenshot-1",
    "dashboard-screenshot-3",
  ]);
});

test("prompts are file-only and frame external content as untrusted", async () => {
  const { prompts } = await runStep({ turns: [shots("#/a"), null] });
  for (const prompt of prompts) {
    expect(prompt).toContain("BEGIN UNTRUSTED EXTERNAL CONTENT: task content");
    expect(prompt).toContain("BEGIN UNTRUSTED EXTERNAL CONTENT: final diff");
    expect(prompt).toContain("runs.all.json");
    expect(prompt).not.toMatch(/127\.0\.0\.1|curl|--headless/);
  }
});

/** Write `prompts/x.md` under `base` and return its text. */
function writePrompt(base: string, text: string): string {
  mkdirSync(join(base, "prompts"), { recursive: true });
  writeFileSync(join(base, "prompts/x.md"), text);
  return text;
}

test("a relative promptFile is read next to the pipeline file, not from the worktree", async () => {
  const pipelineDir = join(dir, "pipelines");
  const wanted = writePrompt(pipelineDir, "PIPELINE_MARKER");
  const unwanted = writePrompt(dir, "WORKTREE_MARKER");
  const { result, prompts } = await runStep({
    turns: [shots("#/a"), null],
    config: { promptFile: "./prompts/x.md" },
    context: { pipelineDir },
  });
  expect(result.kind).toBe("continue");
  expect(prompts[0]).toContain(wanted);
  expect(prompts[0]).not.toContain(unwanted);
});

test("a relative promptFile is read from the worktree without a pipeline file", async () => {
  const wanted = writePrompt(dir, "WORKTREE_MARKER");
  const { prompts } = await runStep({
    turns: [shots("#/a"), null],
    config: { promptFile: "./prompts/x.md" },
    context: { pipelineDir: null },
  });
  expect(prompts[0]).toContain(wanted);
});

test("an absolute promptFile is read as written", async () => {
  const wanted = writePrompt(dir, "ABSOLUTE_MARKER");
  const { prompts } = await runStep({
    turns: [shots("#/a"), null],
    config: { promptFile: join(dir, "prompts/x.md") },
    context: { pipelineDir: join(dir, "pipelines") },
  });
  expect(prompts[0]).toContain(wanted);
});

test("a missing promptFile is reported, without falling back to the worktree", async () => {
  const pipelineDir = join(dir, "pipelines");
  const unwanted = writePrompt(dir, "WORKTREE_MARKER");
  const missing = join(pipelineDir, "prompts/x.md");
  for (const [turns, published] of [
    [[shots("#/a"), null], 1],
    [[shots("#/a"), shots()], 0],
    [[shots()], 0],
  ] as Array<[Turn[], number]>) {
    const { result, prompts, artifacts } = await runStep({
      turns,
      config: { promptFile: "./prompts/x.md" },
      context: { pipelineDir },
    });
    expect(result).toMatchObject({
      kind: "warn",
      reason: expect.stringContaining(missing),
      data: { problems: [expect.stringContaining(missing)] },
    });
    expect(prompts[0]).not.toContain(unwanted);
    expect(artifacts).toHaveLength(published);
  }
});

test("a relative outputDir becomes absolute for processes in another directory", async () => {
  let request: DemoRequest | undefined;
  const { result, artifacts } = await runStep({
    turns: [shots("#/a"), null],
    context: { outputDir: "./out" },
    runtime: {
      startDemo: async (received, resources) => {
        request = received;
        const cwd = join(dir, "packages/dashboard-ui");
        mkdirSync(cwd, { recursive: true });
        const log = join(received.stepDir, "server.log");
        await resources.spawn(["echo", "up"], { cwd, log }).exited;
        return { baseUrl: "http://127.0.0.1:1", dataDir: join(received.stepDir, "demo-data") };
      },
    },
  });
  expect(result.kind).toBe("continue");
  const stepDir = request?.stepDir ?? "";
  expect(stepDir.startsWith(join(dir, "out/"))).toBe(true);
  expect(readFileSync(join(stepDir, "server.log"), "utf8")).toBe("up\n");
  expect(artifacts[0]?.path.startsWith(stepDir)).toBe(true);
});

test("processes and temp directories are gone after an error", async () => {
  let workspace = "";
  let server: ReturnType<typeof Bun.spawn> | undefined;
  const { result } = await runStep({
    runtime: {
      startDemo: async (_request, resources) => {
        workspace = resources.tempDir("shots-step-test-data-");
        server = resources.spawn(["sleep", "60"]);
        throw new Error("seed failed");
      },
    },
  });
  expect(result).toMatchObject({ kind: "warn", reason: expect.stringContaining("seed failed") });
  expect(workspace).not.toBe("");
  expect(existsSync(workspace)).toBe(false);
  expect(server?.signalCode).toBe("SIGTERM");
});

test("a command that outlives its timeout is stopped", async () => {
  const { result } = await runStep({
    runtime: {
      startDemo: async (_request, resources) => {
        await resources.run(["sleep", "60"], dir, 50);
        throw new Error("unreachable");
      },
    },
  });
  expect(result).toMatchObject({ kind: "warn", reason: expect.stringContaining("timed out") });
});

test("loads as a plugin from a pipeline file in another directory", () => {
  const pipelineDir = join(dir, "pipelines");
  mkdirSync(pipelineDir);
  const lib = join(import.meta.dir, "../../../code/src/lib/task");
  // A separate process, so the step resolves its imports without this package's setup.
  const script = `
    const { loadPipelinePlugins } = await import(${JSON.stringify(join(lib, "pipeline-config.ts"))});
    const { getStep } = await import(${JSON.stringify(join(lib, "pipeline-registry.ts"))});
    await loadPipelinePlugins(
      [${JSON.stringify(relative(pipelineDir, join(import.meta.dir, "step.ts")))}],
      process.cwd(),
    );
    console.log(getStep("dashboard-screenshots").create({ maxShots: 2 }).name);`;
  const child = Bun.spawnSync([process.execPath, "-e", script], { cwd: pipelineDir });
  expect(child.stderr.toString()).toBe("");
  expect(child.stdout.toString().trim()).toBe("dashboard-screenshots");
});
