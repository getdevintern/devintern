/** Prompts for the agent that picks the screenshots. It only reads and writes files. */

import { join } from "node:path";

import { untrustedContentBlock } from "../../../code/src/lib/prompts/untrusted-content";
import type { PipelineContext } from "../../../code/src/lib/task/pipeline-registry";
import { MAX_TARGET_TEXT } from "./plan";

/** What both prompts say about the change and the demo. */
export interface PromptInput {
  context: Pick<PipelineContext, "taskContent" | "getDiff">;
  /** Changed files that belong to the dashboard. */
  relevant: string[];
  /** Recorded demo API responses. */
  dataDir: string;
  maxShots: number;
  /** Contents of the operator's `promptFile`, or "". */
  extra: string;
}

/** One captured or failed shot, as the review prompt lists it. */
export interface ReviewedShot {
  title: string;
  route: string;
  path: string;
  /** Set when the capture failed; there is no file at `path` then. */
  error?: string;
}

const FILES_ONLY =
  "Work only with files. The pipeline runs the dashboard and the browser for you: do not start a server or a browser, and do not try to reach one, because neither is available to you. Do not modify repository files, commit, post comments, or upload anything.";

function demoDataSection(dataDir: string): string {
  const api = join(dataDir, "api");
  return [
    "## Demo data",
    "The screenshots show a seeded demo workspace (packages/dashboard-ui/scripts/demo/seed.ts). Its API responses are saved as JSON; search them for real identifiers and for data that makes the change visible:",
    `- Runs: \`${api}/runs.all.json\`, \`runs[].id\` → \`#/runs/<id>\`. One run's page (stages, artifacts, lineage) is \`${api}/runs/<id>.json\`.`,
    `- Automations: \`${api}/automations.json\`, \`automations[].id\` → \`#/automations/<id>\`.`,
    `- Plans: \`${api}/plans.json\`, \`plans[].id\` → \`#/plans/<id>\`, with details in \`${api}/plans/<id>.json\`. The list is empty when the demo has no plans.`,
    `- Pull requests: \`${api}/agent-prs.json\` (open) and \`${api}/agent-prs.state-merged.json\` (merged), \`prs[]\` → \`#/prs/diff?provider=<provider>&repo=<repo, URL-encoded>&number=<prNumber>\`.`,
    `- Inbox: \`${api}/notifications.limit-200.json\` → \`#/inbox\`.`,
    `- Other views: \`overview.json\`, \`stats.window-*.json\`, \`workspace.json\`, \`logs.level-*.json\` and more in \`${api}\`.`,
    "Routes are defined in packages/dashboard-ui/src/lib/routes.ts and rendered by packages/dashboard-ui/src/App.tsx. A file that is missing here was not answered by this version of the dashboard.",
  ].join("\n");
}

function planFormatSection(maxShots: number): string {
  return [
    "## Plan format",
    "```json",
    '{ "shots": [{ "route": "#/prs", "title": "Pull requests: merged list", "reason": "why this view shows the change", "width": 1440, "height": 900, "click": "Merged", "focus": "acme/web" }], "notes": "anything reviewers should know, e.g. what the demo data cannot show" }',
    "```",
    `- At most ${maxShots} shots. Prefer the single most telling view; do not pad the list.`,
    "- `width` is 360 to 2560 (use 390 for a phone) and `height` 480 to 2400 CSS pixels. The image shows one screen of that size, not the whole page.",
    `- \`click\` (optional): the visible label of one tab, toggle or button to activate first, for a state that has no route of its own. Give the whole label; a trailing count can be left out. Links are not clickable, and a button that submits something has no effect.`,
    `- \`focus\` (optional): visible text, such as a section heading, to scroll into view. It runs after \`click\`. Use it instead of a tall image when the change is further down the page.`,
    `- Both are plain text of at most ${MAX_TARGET_TEXT} characters, copied from what the page displays, not selectors.`,
  ].join("\n");
}

function changeSection(input: PromptInput): string[] {
  return [
    input.extra,
    `Changed dashboard files:\n${input.relevant.map((file) => `- ${file}`).join("\n")}`,
    untrustedContentBlock(input.context.taskContent.slice(0, 8_000), "task content"),
    untrustedContentBlock(
      input.context.getDiff().slice(0, 60_000),
      "final diff (possibly truncated)",
    ),
  ];
}

const paragraphs = (parts: string[]): string => parts.filter(Boolean).join("\n\n");

/** Ask for the first plan. */
export function buildPlanPrompt(input: PromptInput, planPath: string): string {
  return paragraphs([
    "# Pick dashboard screenshots for this change",
    "This change touches the DevIntern dashboard. Reviewers will see screenshots of the views it affects on the pull request. Choose the views whose rendered page shows what the change adds or alters, going by the source code and the demo data. You will see the captured images once and can correct the plan then.",
    FILES_ONLY,
    demoDataSection(input.dataDir),
    planFormatSection(input.maxShots),
    `Write the plan as JSON to this exact path: ${JSON.stringify(planPath)}`,
    'If no view can show the change with the demo data, write { "shots": [], "notes": "<why>" }.',
    ...changeSection(input),
  ]);
}

/** Show the captured images and ask to keep or replace the plan. */
export function buildReviewPrompt(
  input: PromptInput,
  review: { plan: string; shots: ReviewedShot[]; rejected: string[]; reviewPath: string },
): string {
  const shots = review.shots.map((shot, index) =>
    shot.error
      ? `${index + 1}. ${shot.title} (${shot.route}): capture failed: ${shot.error}`
      : `${index + 1}. ${shot.title} (${shot.route}): ${shot.path}`,
  );
  const rejected = review.rejected.map((reason) => `- Left out of the plan, ${reason}`);
  return paragraphs([
    "# Review the dashboard screenshots for this change",
    "The pipeline captured the screenshot plan for this change. Open each PNG and check that it visibly shows the change to someone reviewing the pull request.",
    FILES_ONLY,
    `## Captured shots\n${[...shots, ...rejected].join("\n")}`,
    `The plan was:\n\`\`\`json\n${review.plan}\n\`\`\``,
    "## Decide",
    "- If the images show the change, keep the plan: write no file and finish.",
    `- Otherwise write a complete replacement plan to this exact path: ${JSON.stringify(review.reviewPath)}. It replaces every shot, so repeat the ones to keep. It is captured once and used as is; there is no further review.`,
    '- If no view can show the change, write { "shots": [], "notes": "<why>" } there and no screenshot is published.',
    demoDataSection(input.dataDir),
    planFormatSection(input.maxShots),
    ...changeSection(input),
  ]);
}
