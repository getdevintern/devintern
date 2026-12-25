import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  chooseModel,
  matchModelRoutingRule,
  MODEL_ROUTING_ENV,
  readModelRoutingEnv,
} from "../src/lib/agent/model-routing";
import { TASK_TRAITS } from "../src/lib/agent/task-prediction";
import { parseWorkspaceConfig, WorkspaceConfigError } from "../src/lib/workspace/config";
import type { WorkspaceConfig } from "../src/lib/workspace/config";
import { applyWorkspaceConfig, serializeWorkspaceConfig } from "../src/lib/workspace/config-reload";
import { buildFleetEventEnv } from "../src/lib/workspace/env";
import { modelRoutingEnvValue } from "../src/lib/workspace/model-routing-env";
import { validateReloadedWorkspaceConfig } from "../src/lib/workspace/worker-reload";

const BASE = `
[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"

[[routing.rules]]
repo = "web"
labels = ["web"]
`;

function parse(rules: string): WorkspaceConfig {
  return parseWorkspaceConfig(BASE + rules);
}

function rule(body: string, id = 'id = "r"'): string {
  return `\n[[model_routing.rules]]\n${id}\n${body}\n`;
}

function problems(rules: string): string[] {
  try {
    parse(rules);
  } catch (error) {
    if (error instanceof WorkspaceConfigError) return error.problems;
    throw error;
  }
  return [];
}

describe("[[model_routing.rules]] config", () => {
  test("parses rules in file order", () => {
    const config = parse(
      rule('traits = ["security"]\nmodel = "opus"', 'id = "sensitive"') +
        rule(
          'size = ["small", "medium"]\nrepos = ["api"]\nharness = "claude"\nsplit = { sonnet = 50, "provider/model" = 25 }',
          'id = "trial"',
        ),
    );
    expect(config.modelRouting).toEqual([
      {
        id: "sensitive",
        traits: ["security"],
        models: [{ model: "opus", weight: 1 }],
        split: false,
      },
      {
        id: "trial",
        size: ["small", "medium"],
        repos: ["api"],
        harness: "claude-code",
        models: [
          { model: "provider/model", weight: 25 },
          { model: "sonnet", weight: 50 },
        ],
        split: true,
      },
    ]);
  });

  test("no rules leave the config as it was", () => {
    expect(parse("")).not.toHaveProperty("modelRouting");
    expect(parse("\n[model_routing]\n")).not.toHaveProperty("modelRouting");
  });

  test("every known trait is accepted", () => {
    const traits = JSON.stringify(TASK_TRAITS.map(({ id }) => id));
    expect(problems(rule(`traits = ${traits}\nmodel = "opus"`))).toEqual([]);
  });

  test.each([
    ["missing id", rule('model = "opus"', ""), ".id is required"],
    ["repeated id", rule('model = "a"') + rule('model = "b"'), "used by more than one rule"],
    ["model and split", rule('model = "a"\nsplit = { a = 1 }'), "exactly one of model and split"],
    ["neither", rule('size = ["small"]'), "exactly one of model and split"],
    ["empty split", rule("split = {}"), "at least one model"],
    ["zero weight", rule("split = { a = 0, b = 1 }"), "positive integer"],
    ["fractional weight", rule("split = { a = 0.5 }"), "positive integer"],
    ["text weight", rule('split = { a = "50" }'), "positive integer"],
    ["unquoted dotted name", rule("split = { gpt-5.2 = 50 }"), "Quote model names"],
    ["unknown size", rule('size = ["huge"]\nmodel = "a"'), 'size "huge" is not known'],
    ["unknown trait", rule('traits = ["fun"]\nmodel = "a"'), 'traits "fun" is not known'],
    ["unknown repo", rule('repos = ["cli"]\nmodel = "a"'), 'repos "cli" is not known'],
    ["unknown harness", rule('harness = "nope"\nmodel = "a"'), 'harness "nope" is not a known'],
    ["unknown rule key", rule('sizes = ["small"]\nmodel = "a"'), ".sizes is not a known setting"],
    ["unknown table key", "\n[model_routing]\nrule = 1\n", "[model_routing].rule is not a known"],
    ["empty matcher", rule('size = []\nmodel = "a"'), "size must not be empty"],
    ["matcher that is no list", rule('size = "small"\nmodel = "a"'), "array of non-empty strings"],
  ])("rejects %s", (_name, rules, message) => {
    expect(problems(rules).join("\n")).toContain(message);
  });

  test("rules follow a live reload, and reordering a split's keys changes nothing", () => {
    const current = parse(rule("split = { a = 1, b = 2 }"));
    const reordered = parse(rule("split = { b = 2, a = 1 }"));
    expect(serializeWorkspaceConfig(reordered)).toBe(serializeWorkspaceConfig(current));

    const next = parse(rule('model = "c"'));
    validateReloadedWorkspaceConfig(next, current, { multiTeam: false, sourceCount: 1 });
    applyWorkspaceConfig(current, next);
    expect(current.modelRouting?.[0]?.models).toEqual([{ model: "c", weight: 1 }]);
    applyWorkspaceConfig(current, parse(""));
    expect(current.modelRouting).toBeUndefined();
  });
});

describe("matchModelRoutingRule", () => {
  const rules =
    parse(
      rule('traits = ["security", "ux"]\nmodel = "a"', 'id = "traits"') +
        rule('size = ["small", "medium"]\nrepos = ["api"]\nmodel = "b"', 'id = "both"') +
        rule('size = ["large"]\nmodel = "c"', 'id = "size"') +
        rule('model = "d"', 'id = "any"'),
    ).modelRouting ?? [];
  const match = (prediction: Parameters<typeof matchModelRoutingRule>[1], repo = "web") =>
    matchModelRoutingRule(rules, prediction, repo)?.id;

  test("the first matching rule decides", () => {
    expect(match({ size: "large", traits: ["docs", "ux"] })).toBe("traits");
    expect(match({ size: "large", traits: [] })).toBe("size");
  });

  test("matchers of one rule all have to match", () => {
    expect(match({ size: "small", traits: [] }, "api")).toBe("both");
    expect(match({ size: "small", traits: [] }, "web")).toBe("any");
    expect(match({ size: "large", traits: [] }, "api")).toBe("size");
  });

  test("a low-confidence size counts", () => {
    expect(match({ size: "large", sizeConfidence: "low" })).toBe("size");
  });

  test("a missing prediction never matches, and a missing size only fails size rules", () => {
    expect(match(undefined)).toBeUndefined();
    expect(match({})).toBeUndefined();
    expect(match({ traits: [] }, "api")).toBe("any");
  });
});

describe("chooseModel", () => {
  const models = [
    { model: "opus", weight: 50 },
    { model: "sonnet", weight: 50 },
  ];

  test("is stable across releases and independent of key order", () => {
    // Changing the hash would move running comparisons to other models.
    const chosen = ["PROJ-1", "PROJ-2", "PROJ-3", "PROJ-4", "PROJ-5", "PROJ-6"].map((key) =>
      chooseModel({ id: "trial", models }, key),
    );
    expect(chosen).toEqual(["opus", "opus", "sonnet", "opus", "sonnet", "sonnet"]);
    for (let i = 0; i < 200; i++) {
      const key = `PROJ-${i}`;
      expect(chooseModel({ id: "trial", models: [...models].reverse() }, key)).toBe(
        chooseModel({ id: "trial", models }, key),
      );
    }
  });

  test("spreads tasks by weight, independently per rule", () => {
    const weighted = [
      { model: "a", weight: 1 },
      { model: "b", weight: 3 },
    ];
    const keys = Array.from({ length: 4000 }, (_, i) => `PROJ-${i}`);
    const share = (id: string) =>
      keys.filter((key) => chooseModel({ id, models: weighted }, key) === "a").length / keys.length;
    expect(share("one")).toBeCloseTo(0.25, 1);
    expect(share("two")).toBeCloseTo(0.25, 1);
    const both = keys.filter(
      (key) =>
        chooseModel({ id: "one", models: weighted }, key) === "a" &&
        chooseModel({ id: "two", models: weighted }, key) === "a",
    ).length;
    expect(both / keys.length).toBeCloseTo(0.0625, 1);
  });
});

describe("rules handed to a task process", () => {
  const dirs: string[] = [];
  const agentHarness = process.env.AGENT_HARNESS;
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    if (agentHarness === undefined) delete process.env.AGENT_HARNESS;
    else process.env.AGENT_HARNESS = agentHarness;
  });
  function workspace(env = ""): string {
    const dir = mkdtempSync(join(tmpdir(), "model-routing-"));
    dirs.push(dir);
    writeFileSync(join(dir, ".env"), env);
    return dir;
  }
  const config = parse(
    rule('model = "a"', 'id = "default"') +
      rule('model = "b"\nharness = "codex"', 'id = "codex-only"'),
  );
  const read = (value: string | undefined) => readModelRoutingEnv({ [MODEL_ROUTING_ENV]: value });

  test("a rule without a harness gets the workspace's first one", () => {
    const value = modelRoutingEnvValue(config, workspace("AGENT_HARNESS=opencode,grok\n"), {});
    expect(read(value).map(({ id, harness }) => [id, harness])).toEqual([
      ["default", "opencode"],
      ["codex-only", "codex"],
    ]);
    delete process.env.AGENT_HARNESS;
    expect(read(modelRoutingEnvValue(config, workspace(), undefined))[0]?.harness).toBe(
      "claude-code",
    );
  });

  test("a task queued with its own harness or model gets no rules; effort alone keeps them", () => {
    const dir = workspace();
    expect(modelRoutingEnvValue(config, dir, { model: "x" })).toBeUndefined();
    expect(modelRoutingEnvValue(config, dir, { harness: "codex" })).toBeUndefined();
    expect(modelRoutingEnvValue(config, dir, { effort: "high" })).toBeDefined();
    expect(modelRoutingEnvValue(parse(""), dir, undefined)).toBeUndefined();
  });

  test("follow-up runs on a PR get no rules", () => {
    expect(buildFleetEventEnv(config, config.repos[0]!, workspace())).not.toHaveProperty(
      MODEL_ROUTING_ENV,
    );
  });

  test("an unreadable value means no rules", () => {
    expect(read(undefined)).toEqual([]);
    expect(read("{")).toEqual([]);
    expect(read('[{"id":"x"}]')).toEqual([]);
  });
});
