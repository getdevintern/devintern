import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopProcessTree } from "../../../code/src/lib/worker/process-group";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { checkedCommand } from "../../helpers/process";

const preload = join(import.meta.dir, "../../helpers/slow-shutdown-preload.cjs");

test.skipIf(!existsSync(cliPath))(
  "a run stopped during verification is not recorded as succeeded and pushes nothing",
  async () => {
    const run = new FixtureWorkspace();
    try {
      const remote = join(run.root, "remote.git");
      await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
      await run.prepare(remote, "test-token", {});
      const pipeline = join(run.root, "pipeline.json");
      writeFileSync(
        pipeline,
        JSON.stringify({
          steps: [
            { use: "implement" },
            { use: "commit" },
            { use: "verify", prompt: "E2EVERIFYVERDICT" },
            { use: "finalize" },
          ],
        }),
      );

      const child = Bun.spawn(
        [
          process.execPath,
          "--preload",
          preload,
          cliPath,
          join(run.root, `${run.id}.md`),
          "--agent-path",
          join(run.root, "bin/agent.ts"),
          "--skip-clarity-check",
          "--skip-comments",
          "--create-pr",
          "--pr-target-branch",
          run.base,
          "--no-update",
        ],
        {
          cwd: run.cwd,
          env: {
            ...run.env,
            DEVINTERN_WORKSPACE_PIPELINE_DEFAULT: pipeline,
            E2E_AGENT_HANG_MODE: "verify",
          },
          stdout: "pipe",
          stderr: "pipe",
          detached: true,
        },
      );
      const output = Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);

      const deadline = Date.now() + 30_000;
      while (!run.agentInvocations().some((invocation) => invocation.mode === "verify")) {
        if (Date.now() > deadline || child.exitCode !== null) {
          child.kill("SIGKILL");
          throw new Error(`Verification never started:\n${(await output).join("\n")}`);
        }
        await Bun.sleep(50);
      }
      // The worker's own stop: the agent runs in a process group of its own.
      await stopProcessTree(child.pid, { graceMs: 10_000 });

      expect(await child.exited).toBe(143);
      const [stdout] = await output;
      expect(stdout).not.toContain("as actioned");
      expect(run.runRecords()).toEqual([
        expect.objectContaining({ status: "in_progress", pr_url: null }),
      ]);
      // The stopped verify agent is recorded like the finished implementation.
      const db = new Database(run.env.WEBHOOK_QUEUE_DB, { readonly: true });
      const usage = db
        .query(
          "SELECT step, harness FROM run_agent_usage WHERE duration_ms IS NOT NULL ORDER BY id",
        )
        .all();
      db.close();
      expect(usage).toEqual([
        { step: "implement", harness: "claude-code" },
        { step: "verify", harness: "claude-code" },
      ]);
      expect(await run.git("ls-remote", "origin", "refs/heads/feature/*")).toBe("");
    } finally {
      run.dispose();
    }
  },
  60_000,
);
