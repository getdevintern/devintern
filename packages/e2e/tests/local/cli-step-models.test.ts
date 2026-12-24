import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { AGENT_TEST_TIMEOUT_MS, checkedCommand } from "../../helpers/process";

/**
 * Stands in for both CLIs. It rejects the first verdict it is asked for and
 * approves later ones; any other prompt edits the greeting.
 */
const AGENT = `#!/usr/bin/env bun
import { existsSync, writeFileSync } from "node:fs";
const prompt = process.argv.join(" ");
if (process.argv[2] === "--version") {
  console.log("1.0.0");
} else if (prompt.includes('"approved"')) {
  const first = !existsSync(process.env.E2E_JUDGED);
  writeFileSync(process.env.E2E_JUDGED, "");
  console.log(JSON.stringify(first
    ? { summary: "Missing", approved: false, items: [{ priority: "high", category: "bug", issue: "Greeting is incomplete", suggestion: "Finish it" }] }
    : { summary: "Good", approved: true, items: [] }));
} else {
  const text = existsSync(process.env.E2E_JUDGED) ? "Hello, world!" : "Hello, w";
  writeFileSync("src/greeting.ts", \`export const greeting = "\${text}";\\n\`);
  console.log("Updated src/greeting.ts to export the requested greeting and ran the fixture tests, which pass. ".repeat(3));
}
`;

async function runSteps(codexAgent: string) {
  const run = new FixtureWorkspace();
  try {
    const remote = join(run.root, "remote.git");
    await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
    await run.prepare(remote, "test-token", {});
    writeFileSync(join(run.root, "bin/agent.ts"), AGENT);
    const codex = join(run.root, "bin/codex");
    writeFileSync(codex, codexAgent);
    chmodSync(codex, 0o700);
    const pipeline = join(run.root, "pipeline.json");
    writeFileSync(
      pipeline,
      JSON.stringify({
        steps: [
          { use: "implement" },
          { use: "commit" },
          { use: "verify", harness: "codex", model: "judge", effort: "high", fixModel: "opus" },
          { use: "auto-review", model: "haiku" },
          { use: "finalize" },
        ],
      }),
    );
    Object.assign(run.env, {
      AGENT_MODEL: "sonnet",
      CODEX_CLI_PATH: codex,
      CODEX_HOME: run.root,
      DEVINTERN_WORKSPACE_PIPELINE_DEFAULT: pipeline,
      E2E_JUDGED: join(run.root, "judged"),
    });
    const result = await run.runTask({ extraArgs: ["--auto-review"] });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(await run.git("show", "HEAD:src/greeting.ts")).toBe(
      'export const greeting = "Hello, world!";',
    );
    expect(await run.remoteSha(run.head)).toBe(await run.git("rev-parse", "HEAD"));
    const db = new Database(run.env.WEBHOOK_QUEUE_DB, { readonly: true });
    const usage = db.query("SELECT step, harness, model FROM run_agent_usage ORDER BY id").values();
    db.close();
    return { usage, output: result.stdout + result.stderr };
  } finally {
    run.dispose();
  }
}

test.skipIf(!existsSync(cliPath))(
  "verify and auto-review judge on their own agent, repairs stay on the implementation's",
  async () => {
    const { usage } = await runSteps(AGENT);
    expect(usage).toEqual([
      ["implement", "claude-code", "sonnet"],
      ["verify", "codex", "judge"],
      ["verify-fix", "claude-code", "opus"],
      ["verify", "codex", "judge"],
      ["auto-review", "claude-code", "haiku"],
    ]);
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "a usage-limited step harness hands the pass to the run's agent without its model",
  async () => {
    const { usage, output } = await runSteps(
      '#!/bin/sh\necho "You\'ve hit your usage limit. Try again later."\nexit 1\n',
    );
    expect(usage).toEqual([
      ["implement", "claude-code", "sonnet"],
      ["verify", "codex", "judge"],
      ["verify", "claude-code", "sonnet"],
      ["verify-fix", "claude-code", "opus"],
      ["verify", "claude-code", "sonnet"],
      ["auto-review", "claude-code", "haiku"],
    ]);
    expect(output).toContain('Running this pass on Claude Code instead, without model "judge"');
  },
  AGENT_TEST_TIMEOUT_MS,
);
