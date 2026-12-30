/**
 * Pipeline step `dashboard-screenshots`: put screenshots of the dashboard views
 * a change affects on its pull request.
 *
 * To use it, reference this file from a workspace pipeline file (the
 * `pipeline_file` of a repo in `~/.devintern/workspace.toml`). The path may be
 * absolute or relative to that file; imports resolve from this checkout, which
 * needs `bun install`:
 *
 *   {
 *     "plugins": ["/path/to/devintern/packages/dashboard-ui/scripts/dashboard-screenshots/step.ts"],
 *     "steps": [
 *       { "use": "implement" },
 *       { "use": "commit" },
 *       { "use": "dashboard-screenshots", "maxShots": 4 },
 *       { "use": "finalize" }
 *     ]
 *   }
 *
 * Options: `paths` (prefixes that trigger the step), `maxShots` (1 to 8, default
 * 4), `keyPrefix` (default `dashboard-screenshot`), `promptFile` (extra
 * instructions; absolute or relative to the pipeline file, or to the task
 * worktree when no pipeline file declared the step) and `chromium` (path to the
 * browser). Needs bubblewrap and Chromium or Chrome.
 *
 * When the diff touches the dashboard, the step builds it from the task
 * worktree and serves the seeded demo workspace. The agent runs in a sandbox
 * that can reach neither that server nor a browser, so it only exchanges files
 * with the step: it reads recorded API responses and writes a plan, the step
 * captures it, and the agent looks at the images once and may replace the plan.
 * The final images are registered as artifacts `<keyPrefix>-<n>`; publishing
 * them is configured by `artifacts.publish` in the pipeline file.
 *
 * Every failure is advisory (`warn`); PR delivery always continues.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { PipelineContext, StepDefinition } from "../../../code/src/lib/task/pipeline-registry";
import type { TaskStepResult } from "../../../code/src/lib/task/step-runner";
import { captureShot } from "./browser";
import type { CaptureRequest } from "./browser";
import { startDemo } from "./demo";
import type { Demo, DemoRequest } from "./demo";
import { parsePlan } from "./plan";
import type { ScreenshotPlan, Shot } from "./plan";
import { buildPlanPrompt, buildReviewPrompt } from "./prompt";
import type { PromptInput } from "./prompt";
import { StepResources } from "./resources";

const NAME = "dashboard-screenshots";
const DEFAULT_PATHS = [
  "packages/dashboard-ui/src/",
  "packages/dashboard-ui/index.html",
  "packages/dashboard-ui/public/",
  "packages/code/src/dashboard-server.ts",
  "packages/code/src/lib/observability/dashboard",
];

interface Options {
  paths: string[];
  maxShots: number;
  keyPrefix: string;
  promptFile?: string;
  chromium?: string;
}

/** The parts that need bubblewrap and a browser, replaceable in tests. */
export interface StepRuntime {
  /** Path of the browser to use; throws when there is none. */
  findChromium(configured?: string): string;
  startDemo(request: DemoRequest, resources: StepResources): Promise<Demo>;
  captureShot(request: CaptureRequest, resources: StepResources): Promise<void>;
}

interface ShotResult {
  shot: Shot;
  key: string;
  path: string;
  error?: string;
}

/** The shots to publish, and what went wrong on the way to them. */
interface FinalSet {
  results: ShotResult[];
  notes: string;
  review: "kept" | "replaced" | "failed";
  problems: string[];
}

function parseOptions(config: Record<string, unknown>): Options {
  const { paths, maxShots, keyPrefix, promptFile, chromium } = config;
  return {
    paths: Array.isArray(paths)
      ? paths.filter((path): path is string => typeof path === "string" && path.length > 0)
      : DEFAULT_PATHS,
    maxShots:
      typeof maxShots === "number" && Number.isInteger(maxShots)
        ? Math.min(Math.max(maxShots, 1), 8)
        : 4,
    keyPrefix:
      typeof keyPrefix === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(keyPrefix)
        ? keyPrefix
        : "dashboard-screenshot",
    promptFile: typeof promptFile === "string" ? promptFile : undefined,
    chromium: typeof chromium === "string" ? chromium : undefined,
  };
}

/** Paths touched by a unified diff (both sides, so deletions and renames count). */
export function changedFiles(diff: string): string[] {
  const files = new Set<string>();
  for (const match of diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) {
    for (const file of match.slice(1)) files.add(file);
  }
  return [...files];
}

function findChromium(configured?: string): string {
  const found =
    configured ??
    Bun.which("chromium") ??
    Bun.which("google-chrome") ??
    Bun.which("chromium-browser");
  if (!found) throw new Error("no chromium or google-chrome on PATH");
  return found;
}

/** The extra instructions, or why the configured file could not be read. */
function readPromptFile(
  promptFile: string | undefined,
  context: PipelineContext,
): { extra: string; problems: string[] } {
  if (!promptFile) return { extra: "", problems: [] };
  const path = resolve(context.pipelineDir ?? context.workingDir, promptFile);
  try {
    return { extra: readFileSync(path, "utf8"), problems: [] };
  } catch (error) {
    return { extra: "", problems: [`cannot read promptFile ${path}: ${errorText(error)}`] };
  }
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1_500);
}

const succeeded = (result: ShotResult): boolean => result.error === undefined;

function failures(results: ShotResult[]): string[] {
  return results.flatMap(({ shot, error }) => (error ? [`${shot.route}: ${error}`] : []));
}

/** One run of the step: the demo is up, and shots and plans go through it. */
class ScreenshotRun {
  constructor(
    private readonly context: PipelineContext,
    private readonly options: Options,
    private readonly stepDir: string,
    private readonly promptInput: PromptInput,
    private readonly capture: (shot: Shot, path: string) => Promise<void>,
  ) {}

  /** The agent's first plan. */
  async plan(): Promise<ScreenshotPlan> {
    const planPath = join(this.stepDir, "plan.json");
    await this.context.runAgentPrompt(buildPlanPrompt(this.promptInput, planPath));
    if (!existsSync(planPath)) throw new Error("the agent did not write a screenshot plan");
    return parsePlan(readFileSync(planPath, "utf8"), this.options.maxShots);
  }

  /** Capture `plan`, let the agent look at it once, and capture its replacement if any. */
  async captureAndReview(plan: ScreenshotPlan): Promise<FinalSet> {
    const first = await this.captureAll(plan.shots, "first");
    const kept = (review: FinalSet["review"], problems: string[] = []): FinalSet => ({
      results: first,
      notes: plan.notes,
      review,
      problems: [...plan.rejected, ...failures(first), ...problems],
    });

    let replacement: ScreenshotPlan | null;
    try {
      replacement = await this.review(plan, first);
    } catch (error) {
      return kept("failed", [`the review failed: ${errorText(error)}`]);
    }
    if (!replacement) return kept("kept");

    const second = await this.captureAll(replacement.shots, "replacement");
    if (second.length > 0 && !second.some(succeeded) && first.some(succeeded)) {
      return kept("failed", ["no shot of the replacement plan worked", ...failures(second)]);
    }
    return {
      results: second,
      notes: replacement.notes,
      review: "replaced",
      problems: [...replacement.rejected, ...failures(second)],
    };
  }

  /** The replacement plan, or null when the agent keeps the first one. */
  private async review(
    plan: ScreenshotPlan,
    results: ShotResult[],
  ): Promise<ScreenshotPlan | null> {
    const reviewPath = join(this.stepDir, "replacement-plan.json");
    const prompt = buildReviewPrompt(this.promptInput, {
      plan: JSON.stringify({ shots: plan.shots, notes: plan.notes }, null, 2),
      shots: results.map(({ shot, path, error }) => ({ ...shot, path, error })),
      rejected: plan.rejected,
      reviewPath,
    });
    await this.context.runAgentPrompt(prompt, { label: `${NAME} review` });
    if (!existsSync(reviewPath)) return null;
    const replacement = parsePlan(readFileSync(reviewPath, "utf8"), this.options.maxShots);
    if (replacement.shots.length === 0 && replacement.rejected.length > 0) {
      throw new Error(`the replacement plan has no usable shot (${replacement.rejected[0]})`);
    }
    return isDeepStrictEqual(replacement.shots, plan.shots) ? null : replacement;
  }

  /** Capture every shot into its own directory; a failed one does not stop the rest. */
  private async captureAll(shots: Shot[], round: string): Promise<ShotResult[]> {
    const dir = join(this.stepDir, round);
    mkdirSync(dir, { recursive: true });
    const results: ShotResult[] = [];
    for (const [index, shot] of shots.entries()) {
      const key = `${this.options.keyPrefix}-${index + 1}`;
      const path = join(dir, `${key}.png`);
      try {
        await this.capture(shot, path);
        results.push({ shot, key, path });
      } catch (error) {
        results.push({ shot, key, path, error: errorText(error) });
      }
    }
    return results;
  }

  /** Register the captured images; returns the registered shots and any failure. */
  async register(
    results: ShotResult[],
  ): Promise<{ shots: Array<Shot & { key: string; artifactId: string }>; problems: string[] }> {
    const shots: Array<Shot & { key: string; artifactId: string }> = [];
    const problems: string[] = [];
    for (const { shot, key, path } of results.filter(succeeded)) {
      try {
        const artifact = await this.context.artifacts.addFile({
          key,
          path,
          title: shot.title,
          kind: "image",
          mediaType: "image/png",
        });
        if (!artifact) throw new Error("not captured");
        shots.push({ ...shot, key, artifactId: artifact.id });
      } catch (error) {
        problems.push(`artifact ${key}: ${errorText(error)}`);
      }
    }
    return { shots, problems };
  }
}

async function takeScreenshots(
  context: PipelineContext,
  options: Options,
  runtime: StepRuntime,
  relevant: string[],
  resources: StepResources,
): Promise<TaskStepResult> {
  const chromium = runtime.findChromium(options.chromium);
  const prompt = readPromptFile(options.promptFile, context);
  // Relative when DEVINTERN_OUTPUT_DIR is; the demo's processes run in another directory.
  const outputDir = resolve(context.workingDir, context.outputDir);
  mkdirSync(outputDir, { recursive: true });
  const stepDir = mkdtempSync(join(outputDir, `${NAME}-`));
  const demo = await runtime.startDemo({ workingDir: context.workingDir, stepDir }, resources);
  const run = new ScreenshotRun(
    context,
    options,
    stepDir,
    {
      context,
      relevant,
      dataDir: demo.dataDir,
      maxShots: options.maxShots,
      extra: prompt.extra,
    },
    (shot, path) => runtime.captureShot({ chromium, baseUrl: demo.baseUrl, shot, path }, resources),
  );

  const plan = await run.plan();
  if (plan.shots.length === 0) {
    const why = [plan.notes, ...plan.rejected].filter(Boolean).join("; ") || "empty plan";
    return {
      kind: "warn",
      reason: `${NAME}: no screenshot taken: ${[why, ...prompt.problems].join("; ")}.`,
      data: { relevant, notes: plan.notes, problems: [...plan.rejected, ...prompt.problems] },
    };
  }
  const final = await run.captureAndReview(plan);
  const registered = await run.register(final.results);
  const shotProblems = [...final.problems, ...registered.problems];
  const problems = [...shotProblems, ...prompt.problems];
  const data = {
    relevant,
    notes: final.notes,
    review: final.review,
    shots: registered.shots,
    problems,
  };
  if (registered.shots.length === 0) {
    const why =
      [...shotProblems, final.notes].filter(Boolean).join("; ") || "the review dropped them";
    return {
      kind: "warn",
      reason: `${NAME}: no screenshot published: ${[why, ...prompt.problems].join("; ")}.`,
      data,
    };
  }
  return problems.length > 0
    ? { kind: "warn", reason: `${NAME}: ${problems.join("; ")}.`, data }
    : { kind: "continue", data };
}

/** The step on a given runtime; the default export uses the real one. */
export function createDashboardScreenshotsStep(runtime: StepRuntime): StepDefinition {
  return {
    name: NAME,
    create(config) {
      const options = parseOptions(config);
      return {
        name: NAME,
        async run(context): Promise<TaskStepResult> {
          const resources = new StepResources();
          try {
            const relevant = changedFiles(context.getDiff()).filter((file) =>
              options.paths.some((prefix) => file.startsWith(prefix)),
            );
            if (relevant.length === 0) {
              return { kind: "continue", data: { skipped: "no dashboard changes" } };
            }
            return await takeScreenshots(context, options, runtime, relevant, resources);
          } catch (error) {
            return {
              kind: "warn",
              reason: `${NAME}: ${errorText(error)}. PR delivery continues without screenshots.`,
            };
          } finally {
            await resources.dispose();
          }
        },
      };
    },
  };
}

export default createDashboardScreenshotsStep({ findChromium, startDemo, captureShot });
