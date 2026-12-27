/**
 * Where a one-shot run takes its `clarity` prompt from, proved by the prompt the
 * agent received. Each override is the bundled prompt plus one marker of its
 * own, which `fake-agent.ts` records for every invocation. The checkout is
 * registered in `workspace.toml` by path, so the run knows its repository name.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { AGENT_TEST_TIMEOUT_MS, checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";

const cliTest = test.skipIf(!existsSync(cliPath));
const REPO = "prompt-fixture";
const BUNDLED = readFileSync(resolve(dirname(cliPath), "../prompts/clarity.md"), "utf8");
const BUNDLED_HEADING = "# Task Clarity Assessment";

/** Every place a `clarity.md` can sit, relative to the fixture root. */
const LOCATIONS = {
  WORKSPACE: "workspace/prompts",
  REPO: `workspace/prompts/${REPO}`,
  OTHERREPO: "workspace/prompts/another-repo",
  ENVDIR: "prompts-from-env",
  PROJECT: "repo/.devintern-code/prompts",
} as const;
type Location = keyof typeof LOCATIONS;

const marker = (location: Location) => `E2EPROMPTMARKER${location}`;

/** Run one task with overrides at `locations`; `extra` is added to each of them. */
async function runWithOverrides(locations: Location[], extra = "") {
  const run = new FixtureWorkspace();
  const proxy = await startRecordingProxy();
  try {
    const remote = join(run.root, "remote.git");
    const token = `e2e+${crypto.randomUUID()}/=`;
    await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
    await run.prepare(remote, token, {});
    mkdirSync(join(run.root, "workspace"), { recursive: true });
    writeFileSync(
      join(run.root, "workspace/workspace.toml"),
      `[[repos]]\nname = "${REPO}"\npath = ${JSON.stringify(run.cwd)}\nmanual_only = true\n`,
    );
    for (const location of locations) {
      const dir = join(run.root, LOCATIONS[location]);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "clarity.md"), `${BUNDLED}\n${marker(location)}\n${extra}\n`);
    }
    if (locations.includes("PROJECT")) {
      // Committed, as a pull request would carry it.
      await run.git("add", "--force", ".devintern-code");
      await run.git("commit", "-m", "Add project prompts");
      await run.git("push", "origin", run.base);
    }
    const promptFile = join(run.root, "prompts-received.txt");
    Object.assign(run.env, proxyEnvironment(proxy.url), {
      E2E_AGENT_PROMPT_FILE: promptFile,
      ...(locations.includes("ENVDIR")
        ? { DEVINTERN_PROMPTS_DIR: join(run.root, LOCATIONS.ENVDIR) }
        : {}),
    });

    const result = await run.runTask({ clarityCheck: true });
    const output = result.stdout + result.stderr;
    expect(output.includes(token) || output.includes(encodeURIComponent(token))).toBe(false);
    expect(proxy.requests()).toEqual([]);
    return {
      exitCode: result.exitCode,
      output,
      projectDir: join(run.root, LOCATIONS.PROJECT),
      workspacePrompts: join(run.root, LOCATIONS.WORKSPACE),
      markers: run.agentInvocations().map((invocation) => invocation.promptMarkers ?? []),
      prompts: existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "",
      records: run.runRecords(),
      taskBranch: await run.remoteSha(run.head),
    };
  } finally {
    try {
      await proxy.close();
    } finally {
      run.dispose();
    }
  }
}

for (const { name, locations, used } of [
  {
    name: "a workspace override is used, not another repository's",
    locations: ["WORKSPACE", "OTHERREPO"],
    used: "WORKSPACE",
  },
  {
    name: "the per-repository override wins over the workspace one",
    locations: ["WORKSPACE", "REPO"],
    used: "REPO",
  },
  {
    name: "DEVINTERN_PROMPTS_DIR wins over both",
    locations: ["WORKSPACE", "REPO", "ENVDIR"],
    used: "ENVDIR",
  },
] satisfies { name: string; locations: Location[]; used: Location }[]) {
  cliTest(
    name,
    async () => {
      const run = await runWithOverrides(locations);
      expect(run.exitCode, run.output).toBe(0);
      // The clarity check, then the implementation, whose prompt has no override.
      expect(run.markers).toEqual([[marker(used)], []]);
      expect(run.output).not.toContain("Ignoring prompt overrides");
      expect(run.taskBranch).toBeString();
    },
    AGENT_TEST_TIMEOUT_MS,
  );
}

cliTest(
  "a prompt inside the project checkout is reported and not used",
  async () => {
    const run = await runWithOverrides(["PROJECT"]);
    expect(run.exitCode, run.output).toBe(0);
    expect(run.markers).toEqual([[], []]);
    expect(run.prompts).toContain(BUNDLED_HEADING);
    expect(run.output).toContain(`Ignoring prompt overrides in ${run.projectDir}`);
    expect(run.output).toContain(`Move them to ${run.workspacePrompts}/`);
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "an override with an unknown placeholder fails, names it, and starts no agent",
  async () => {
    const run = await runWithOverrides(["WORKSPACE"], "{{e2eUnknownValue}}");
    expect(run.exitCode, run.output).not.toBe(0);
    expect(run.output).toContain("Prompt 'clarity' has unresolved placeholder(s): e2eUnknownValue");
    expect(run.markers).toEqual([]);
    expect(run.prompts).toBe("");
    expect(run.taskBranch).toBeUndefined();
    expect(run.records).toEqual([expect.objectContaining({ status: "failed", pr_url: null })]);
  },
  AGENT_TEST_TIMEOUT_MS,
);
