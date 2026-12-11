/**
 * A page chat's agent cannot call the dashboard API on this machine.
 *
 * The dashboard treats any loopback request as the worker's owner, so an
 * injected agent that could reach it would apply its own config proposal by
 * forging Host and Origin. Runs the real page chat sandbox policy under nono,
 * with `curl` standing in for the agent. Skipped when nono is not installed.
 */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join } from "path";

import { NonoSandboxProvider } from "@devintern/agent-harness";
import type { SandboxPolicy } from "@devintern/agent-harness";

import { assistantPolicy } from "../src/lib/assistant/turn-policy";
import { resolveDashboardCaller } from "../src/lib/observability/dashboard-access-identity";

const skipReason = Bun.which("nono") ? undefined : "nono is not installed on PATH";

/** nono refuses a HOME under the temp dir, so the fixture home lives in the checkout. */
function fixtureHome(): string {
  const base = join(import.meta.dir, "..", "node_modules", ".cache");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "page-chat-loopback-"));
}

/** Names a sandboxed process could try for a server on this machine. */
const HOSTS = ["127.0.0.1", "localhost", "127.0.0.2", "127.1", "0.0.0.0", "[::1]"];

test.skipIf(skipReason !== undefined)(
  `a page chat cannot apply a proposal over loopback${skipReason ? ` [skipped: ${skipReason}]` : ""}`,
  async () => {
    const home = fixtureHome();
    const savedHome = process.env.HOME;
    const callers: string[] = [];
    const server = Bun.serve({
      hostname: "0.0.0.0",
      port: 0,
      fetch: (request) => {
        const resolved = resolveDashboardCaller(request, { allowedOrigins: [] });
        callers.push(resolved.ok ? resolved.caller.kind : resolved.reason);
        return new Response("ok");
      },
    });
    try {
      process.env.HOME = home;
      const workspaceDir = join(home, ".devintern");
      const chatDir = join(workspaceDir, "assistant", "chats", "page-1");
      mkdirSync(chatDir, { recursive: true });
      const local = `localhost:${server.port}`;
      // Direct, then through whatever proxy the sandbox sets up.
      const script = HOSTS.flatMap((host) =>
        ["*", ""].map(
          (noProxy) =>
            `curl -s -m5 --noproxy '${noProxy}' -X POST -H 'Host: ${local}' ` +
            `-H 'Origin: http://${local}' -H 'Content-Type: application/json' ` +
            `'http://${host}:${server.port}/api/assistant/proposals/p_00/apply'`,
        ),
      ).join("\n");

      const run = async (overrides: Partial<SandboxPolicy>) => {
        const wrapped = new NonoSandboxProvider().wrapCommand(
          "/bin/sh",
          ["-c", `${script}\ntrue`],
          {
            ...assistantPolicy(workspaceDir, chatDir, { checkoutPaths: [] } as never, {
              kind: "page",
            }),
            writablePaths: [chatDir],
            workingDir: chatDir,
            ...overrides,
          } as SandboxPolicy,
        );
        try {
          const child = Bun.spawn([wrapped.path, ...wrapped.args], {
            cwd: chatDir,
            // nono keeps its state under XDG_STATE_HOME when set, outside the fixture.
            env: { ...process.env, XDG_STATE_HOME: undefined, ...wrapped.env },
            stdout: "ignore",
            stderr: "pipe",
          });
          const stderr = await new Response(child.stderr).text();
          expect([await child.exited, stderr]).toEqual([0, expect.any(String)]);
        } finally {
          await wrapped.cleanup?.();
        }
      };

      // Control: with open network the forged request passes as the local owner.
      await run({ network: "open", blockLoopback: false });
      expect(callers).toContain("local");

      callers.length = 0;
      await run({});
      expect(callers).toEqual([]);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  },
  60_000,
);
