import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { publishImplementation } from "../src/lib/agent/run-harness-finalize";
import { beginShutdown, resetShutdownState } from "../src/lib/cli/shutdown-state";
import { MAX_SESSION_CONTEXT_CHARS, parseSessionContext } from "../src/lib/relay/session-context";
import { AgentSessionStore } from "../src/lib/state/agent-sessions";
import { appendLinearGuidance, formatLinearGuidance } from "../src/lib/task/linear-guidance";

describe("Linear guidance", () => {
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "linear-guidance-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  test("guidance rules reach a labeled section after the issue content", () => {
    const store = new AgentSessionStore(join(tempDir(), "queue.db"));
    const context = parseSessionContext({
      guidance: [{ body: "Use the api repo." }, { body: "Write tests." }],
      promptContext: "<issue>Add search</issue>",
    });
    store.open("session-1", "ENG-1", "", Date.now(), context);
    const file = join(tempDir(), "task-details.md");
    writeFileSync(file, "# Issue\n");

    appendLinearGuidance(file, store.get("session-1")?.context);
    store.close();

    const prompt = readFileSync(file, "utf8");
    expect(prompt).toStartWith("# Issue\n\n## Instructions from the Linear workspace/team");
    expect(prompt).toContain("Use the api repo.\n\nWrite tests.");
    // Issue text comes back in the prompt context, so it is framed as data.
    expect(prompt).toContain("BEGIN UNTRUSTED EXTERNAL CONTENT: Linear prompt context");
  });

  test.each([{}, { guidance: [] }, { guidance: "  " }, { guidance: [{ origin: "team" }] }])(
    "adds no section for %p",
    (envelope) => {
      expect(formatLinearGuidance(parseSessionContext(envelope))).toBe("");
    },
  );

  test("truncates long guidance", () => {
    const guidance = parseSessionContext({ guidance: "x".repeat(10_000) })?.guidance;
    expect(guidance).toBe(`${"x".repeat(MAX_SESSION_CONTEXT_CHARS)}\n[truncated]`);
  });
});

describe("stopped run", () => {
  afterEach(resetShutdownState);

  test("neither pushes nor opens a pull request once the run is being stopped", async () => {
    const calls: string[] = [];
    beginShutdown();
    const result = await publishImplementation({
      hookValidated: true,
      context: {
        enableGit: true,
        taskKey: "ENG-1",
        taskSummary: "Add search",
        createPr: true,
        prTargetBranch: "no-such-base",
        task: {},
      },
      helpers: {
        pushWithHookRetry: async () => calls.push("push"),
        createPrAndTransition: async () => calls.push("pr"),
      },
    } as unknown as Parameters<typeof publishImplementation>[0]);

    expect(result).toMatchObject({ kind: "halt", haltKind: "stop" });
    expect(calls).toEqual([]);
  });
});
