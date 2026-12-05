/**
 * Fixture pieces for the "Try it on this repo first" e2e tests: the fake agent
 * as the fixture's `claude` CLI, and a checkout that has the sample project.
 */
import { chmodSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkedCommand } from "./process";
import type { WorkerInitFixture } from "./worker-init";

const packageRoot = resolve(import.meta.dir, "..");

/**
 * Replace the fixture's stub `claude` with the deterministic fake agent and
 * commit the sample project, so the foreground run has something to change.
 * Returns the path of the invocation record (one JSON line per agent start).
 */
export async function installFakeAgent(
  fixture: WorkerInitFixture,
  extraEnv: Record<string, string> = {},
): Promise<string> {
  const agent = join(fixture.root, "fake-agent.ts");
  cpSync(join(packageRoot, "helpers/fake-agent.ts"), agent);
  chmodSync(agent, 0o700);
  const stub = join(fixture.root, "agent-bin", "claude");
  writeFileSync(stub, `#!/bin/sh\nexec bun ${agent} "$@"\n`);
  chmodSync(stub, 0o755);
  const invocations = join(fixture.root, "agent-invocations.jsonl");
  Object.assign(fixture.env, { E2E_AGENT_INVOCATIONS: invocations, ...extraEnv });
  cpSync(join(packageRoot, "fixtures/simple-project"), fixture.repoDir, { recursive: true });
  const git = (...args: string[]) => checkedCommand(["git", ...args], fixture.repoDir, fixture.env);
  await git("add", ".");
  await git("commit", "-m", "Add the sample project");
  await git("push", "origin", "main");
  return invocations;
}

/** Modes of the recorded agent starts, in order. */
export function agentModes(invocations: string): string[] {
  try {
    return readFileSync(invocations, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { mode: string }).mode);
  } catch {
    return [];
  }
}
