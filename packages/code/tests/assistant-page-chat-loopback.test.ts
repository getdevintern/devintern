/**
 * A page chat's agent cannot call the dashboard API on this machine.
 *
 * The dashboard treats any loopback request as the worker's owner, so an
 * injected agent that could reach it would apply its own config proposal by
 * forging Host and Origin. Runs the real page chat sandbox policy under nono,
 * with `curl` standing in for the agent, including an owner allowlist that
 * names this machine and a host proxy that nono chains to. Skipped when nono is
 * not installed, or when the checkout is under the temp dir.
 */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "fs";
import { createServer } from "net";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import { join, sep } from "path";

import { NonoSandboxProvider } from "@devintern/agent-harness";
import type { SandboxPolicy } from "@devintern/agent-harness";

import { assistantPolicy } from "../src/lib/assistant/turn-policy";
import { resolveDashboardCaller } from "../src/lib/observability/dashboard-access-identity";

/** nono grants all of /tmp, even when TMPDIR points somewhere below it. */
const checkoutInTemp = ["/tmp", tmpdir()].some((dir) =>
  realpathSync(import.meta.dir).startsWith(`${realpathSync(dir)}${sep}`),
);

function findSkipReason(): string | undefined {
  if (!Bun.which("nono")) return "nono is not installed on PATH";
  if (checkoutInTemp) return "the checkout is under the temp dir, where nono refuses a HOME";
  return undefined;
}

const skipReason = findSkipReason();

/** nono refuses a HOME under the temp dir, so the fixture home lives in the checkout. */
function fixtureHome(): string {
  const base = join(import.meta.dir, "..", "node_modules", ".cache");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "page-chat-loopback-"));
}

/** Names a sandboxed process could try for a server on this machine. */
const HOSTS = [
  "127.0.0.1",
  "localhost",
  "localhost.localdomain",
  "app.localhost",
  "127.0.0.2",
  "127.1",
  "0.0.0.0",
  "[::1]",
];

/** An owner allowlist that names this machine in every form that once got through. */
function selfAllowlist(port: number): string {
  return [
    `127.0.0.1:${port}`,
    `http://127.0.0.1:${port}/**`,
    `app.localhost:${port}`,
    "localhost.localdomain",
  ].join(",");
}

test.skipIf(skipReason !== undefined)(
  `a page chat cannot apply a proposal over loopback${skipReason ? ` [skipped: ${skipReason}]` : ""}`,
  async () => {
    const home = fixtureHome();
    const savedHome = process.env.HOME;
    const savedAllowed = process.env.AGENT_SANDBOX_ALLOWED_DOMAINS;
    // A stand-in for the host's outbound proxy: records and refuses each request.
    const proxied: string[] = [];
    const proxy = createServer((socket) => {
      socket.once("data", (data) => {
        proxied.push(data.toString().split("\r\n")[0] ?? "");
        socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      });
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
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
      process.env.AGENT_SANDBOX_ALLOWED_DOMAINS = selfAllowlist(server.port ?? 0);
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
      )
        .concat("curl -s -m5 https://api.github.com/", "curl -s -m5 https://example.com/")
        .join("\n");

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
            env: {
              ...process.env,
              NO_PROXY: "",
              no_proxy: "",
              NONO_UPSTREAM_PROXY: "",
              HTTPS_PROXY: proxyUrl,
              HTTP_PROXY: proxyUrl,
            },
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
      proxied.length = 0;
      await run({});
      expect(callers).toEqual([]);
      // Allowed hosts go through the host's proxy; nothing else reaches it.
      expect(proxied).toEqual(["CONNECT api.github.com:443 HTTP/1.1"]);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedAllowed === undefined) delete process.env.AGENT_SANDBOX_ALLOWED_DOMAINS;
      else process.env.AGENT_SANDBOX_ALLOWED_DOMAINS = savedAllowed;
      server.stop(true);
      proxy.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
  60_000,
);
