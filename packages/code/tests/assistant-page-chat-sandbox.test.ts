import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, sep } from "path";

import { NativeSandboxProvider, NonoSandboxProvider } from "@devintern/agent-harness";
import type { ResolvedSandbox, SandboxPolicy } from "@devintern/agent-harness";

import { checkAssistantSandbox } from "../src/lib/assistant/harness-turn";
import { pageChatAllowedDomains } from "../src/lib/assistant/page-chat-network";
import { assistantPolicy } from "../src/lib/assistant/turn-policy";
import type { AssistantWorkspaceView } from "../src/lib/assistant/selection";

let home: string;
let workspaceDir: string;
let chatDir: string;
let checkout: string;
let gitDir: string;
let claudeProjects: string;
let savedHome: string | undefined;
let savedClaudeDir: string | undefined;

/** Admin-only data a page chat must never read, and what it must keep. */
let secrets: string[];
let kept: string[];

function touch(path: string, body = "x"): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  return path;
}

/** Claude Code's project directory name for a cwd. */
function projectKey(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "page-chat-sandbox-"));
  savedHome = process.env.HOME;
  savedClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  workspaceDir = join(home, ".devintern");
  chatDir = join(workspaceDir, "assistant", "chats", "page-1");
  mkdirSync(chatDir, { recursive: true });
  // A remote repo: bare repo under repos/, base worktree under worktrees/.
  gitDir = join(workspaceDir, "repos", "web.git");
  checkout = join(workspaceDir, "worktrees", "web", "base");
  touch(join(gitDir, "worktrees", "base", "commondir"), "../..\n");
  touch(join(checkout, ".git"), `gitdir: ${join(gitDir, "worktrees", "base")}\n`);
  touch(join(checkout, "src", "app.ts"));
  claudeProjects = join(home, ".claude", "projects");
  secrets = [
    touch(join(workspaceDir, ".env")),
    touch(join(workspaceDir, "env", "web.env")),
    touch(join(workspaceDir, "credentials", "linear.json")),
    touch(join(workspaceDir, "workspace.toml")),
    touch(join(workspaceDir, "workspace.toml.bak")),
    touch(join(workspaceDir, "state", "code", "relay.json")),
    touch(join(workspaceDir, "state", "queue.db")),
    touch(join(workspaceDir, "assistant", "chats", "workspace-1", "notes.md")),
    touch(join(workspaceDir, "repos", "api.git", "HEAD")),
    touch(join(workspaceDir, "worktrees", "web", "feature-x", "secret.ts")),
    touch(join(workspaceDir, "worktrees", "api", "base", "a.ts")),
    touch(join(workspaceDir, ".devintern-code", ".auth-session.json")),
    touch(
      join(
        claudeProjects,
        projectKey(join(workspaceDir, "assistant", "chats", "workspace-1")),
        "s.jsonl",
      ),
    ),
    touch(join(claudeProjects, projectKey(join(workspaceDir, "worktrees", "web", "x")), "s.jsonl")),
  ];
  kept = [
    touch(join(chatDir, "notes.md")),
    join(checkout, "src", "app.ts"),
    touch(join(gitDir, "HEAD")),
    touch(join(claudeProjects, "-home-elsewhere", "s.jsonl")),
  ];
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = savedClaudeDir;
  rmSync(home, { recursive: true, force: true });
});

const VIEW = { checkoutPaths: [] } as unknown as AssistantWorkspaceView;

function pagePolicy(harnessName: string, env: NodeJS.ProcessEnv = {}): SandboxPolicy {
  return {
    // Not the test runner's environment, whose proxy settings would apply.
    env,
    network: "open",
    ...assistantPolicy(workspaceDir, chatDir, VIEW, { kind: "page", checkoutPath: checkout }),
    workingDir: chatDir,
    harnessName,
  } as SandboxPolicy;
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

describe("page chat sandbox policy", () => {
  test("denies the admin-only workspace data and keeps the chat dir, checkout and its git dir", () => {
    const denies = pagePolicy("claude-code").denyReadPaths ?? [];
    for (const secret of secrets) {
      expect([secret, denies.some((deny) => within(secret, deny))]).toEqual([secret, true]);
    }
    for (const path of kept) {
      expect([path, denies.some((deny) => within(path, deny))]).toEqual([path, false]);
    }
    // nono splits the ~/.claude grant around these denies, so the chat's own
    // transcript directory has to exist before the turn.
    expect(existsSync(join(claudeProjects, projectKey(chatDir)))).toBe(true);
  });

  test("native Claude Code receives every deny as Bash denyRead and Read deny rules", async () => {
    const wrapped = new NativeSandboxProvider().wrapCommand(
      "claude",
      ["-p"],
      pagePolicy("claude-code"),
    );
    try {
      const settingsFile = wrapped.args[wrapped.args.indexOf("--settings") + 1] as string;
      const settings = JSON.parse(readFileSync(settingsFile, "utf8")) as {
        permissions: { deny: string[] };
        sandbox: { filesystem: { denyRead: string[] } };
      };
      const denyRead = settings.sandbox.filesystem.denyRead;
      for (const secret of secrets) {
        expect([secret, denyRead.some((deny) => within(secret, deny))]).toEqual([secret, true]);
      }
      for (const path of kept) {
        expect([path, denyRead.some((deny) => within(path, deny))]).toEqual([path, false]);
      }
      expect(settings.permissions.deny).toContain(`Read(/${join(workspaceDir, "state")}/**)`);
    } finally {
      await wrapped.cleanup?.();
    }
  });

  test("nono grants nothing that covers a denied path, and still grants the kept ones", async () => {
    const wrapped = new NonoSandboxProvider().wrapCommand(
      "claude",
      ["-p"],
      pagePolicy("claude-code"),
    );
    try {
      const end = wrapped.args.indexOf("--");
      const grants: string[] = [];
      for (let i = 0; i < end; i++) {
        const flag = wrapped.args[i] as string;
        if (["--read", "--allow", "--read-file", "--allow-file"].includes(flag)) {
          grants.push(wrapped.args[i + 1] as string);
        }
      }
      for (const secret of secrets) {
        expect([secret, grants.filter((grant) => within(secret, grant))]).toEqual([secret, []]);
      }
      for (const path of kept) {
        expect([path, grants.some((grant) => within(path, grant))]).toEqual([path, true]);
      }
    } finally {
      await wrapped.cleanup?.();
    }
  });
});

describe("page chat network", () => {
  test("a page chat gets an allowlist and no loopback; a workspace chat keeps the default", () => {
    const page = pagePolicy("claude-code");
    expect(page.blockLoopback).toBe(true);
    expect(page.network).not.toBe("open");
    const workspace = assistantPolicy(workspaceDir, chatDir, VIEW, { kind: "workspace" });
    expect(workspace.network).toBeUndefined();
    expect(workspace.blockLoopback).toBeUndefined();
  });

  test("native Claude Code gets no local binding and no localhost", async () => {
    const wrapped = new NativeSandboxProvider().wrapCommand(
      "claude",
      ["-p"],
      pagePolicy("claude-code"),
    );
    try {
      const settingsFile = wrapped.args[wrapped.args.indexOf("--settings") + 1] as string;
      const { network } = (
        JSON.parse(readFileSync(settingsFile, "utf8")) as {
          sandbox: {
            network: {
              allowedDomains: string[];
              deniedDomains: string[];
              allowLocalBinding: boolean;
            };
          };
        }
      ).sandbox;
      expect(network.allowLocalBinding).toBe(false);
      expect(network.deniedDomains).toContain("localhost");
      expect(network.allowedDomains).toContain("api.anthropic.com");
      expect(network.allowedDomains).not.toContain("*");
    } finally {
      await wrapped.cleanup?.();
    }
  });

  test("nono gets the allowlist, which switches it to proxy-only networking", async () => {
    const wrapped = new NonoSandboxProvider().wrapCommand(
      "claude",
      ["-p"],
      pagePolicy("claude-code"),
    );
    try {
      const allowed = wrapped.args.filter((_, i) => wrapped.args[i - 1] === "--allow-domain");
      expect(allowed).toContain("api.anthropic.com");
      expect(allowed).toContain("api.github.com");
    } finally {
      await wrapped.cleanup?.();
    }
  });

  test("owner-configured hosts are added, but never a name for this machine", () => {
    const domains = pageChatAllowedDomains({
      ANTHROPIC_BASE_URL: "https://llm.example.com/v1",
      GH_HOST: "github.example.com",
      AGENT_SANDBOX_ALLOWED_DOMAINS: [
        "registry.npmjs.org",
        "*",
        "*.com",
        "localhost",
        "app.localhost",
        "127.0.0.1",
        "127.1",
        "0.0.0.0",
        "::1",
        "[::1]",
        "workbox",
        "workbox.local",
        "workbox.tail1234.ts.net",
        "*.ts.net",
        "127.0.0.1:4400",
        "localhost:4400",
        "[::1]:4400",
        "http://127.0.0.1:4400/**",
        "http://localhost:4400",
        "app.localhost:4400",
        "workbox.local:4400",
        "workbox.tail1234.ts.net:443",
        "https://workbox.tail1234.ts.net/**",
        "workbox.tail1234.ts.net./",
        "localhost.localdomain",
        "localhost.localdomain:4400",
        "localhost4.localdomain4",
        "*.localdomain",
        "http://user@127.0.0.1",
        "https://example.org@127.0.0.1/",
        "https://127.0.0.1\\@example.org",
        "https://path.example.org/org/**",
        "ftp://ftp.example.org",
      ].join(","),
    });
    expect(domains).toEqual(
      expect.arrayContaining(["llm.example.com", "github.example.com", "registry.npmjs.org"]),
    );
    const base = pageChatAllowedDomains({});
    expect(domains.filter((domain) => !base.includes(domain)).sort()).toEqual([
      "github.example.com",
      "llm.example.com",
      "registry.npmjs.org",
    ]);
  });

  test("an owner's URL or host:port entry is reduced to its hostname", () => {
    const domains = pageChatAllowedDomains({
      GH_HOST: "GitHub.Example.com:8443",
      AGENT_SANDBOX_ALLOWED_DOMAINS:
        "https://a.example.com/**, b.example.com:443,http://c.example.com/,*.d.example.com.",
    });
    const base = pageChatAllowedDomains({});
    expect(domains.filter((domain) => !base.includes(domain)).sort()).toEqual([
      "*.d.example.com",
      "a.example.com",
      "b.example.com",
      "c.example.com",
      "github.example.com",
    ]);
  });

  test("a model endpoint at localhost.localdomain is refused", () => {
    expect(() =>
      pageChatAllowedDomains({ ANTHROPIC_BASE_URL: "http://localhost.localdomain:8080" }),
    ).toThrow("ANTHROPIC_BASE_URL");
  });

  test("native Claude Code may WebFetch only the allowlisted hosts", async () => {
    const policy = pagePolicy("claude-code");
    const wrapped = new NativeSandboxProvider().wrapCommand("claude", ["-p"], policy);
    try {
      const settingsFile = wrapped.args[wrapped.args.indexOf("--settings") + 1] as string;
      const { allow } = (
        JSON.parse(readFileSync(settingsFile, "utf8")) as { permissions: { allow: string[] } }
      ).permissions;
      const { allowedDomains } = policy.network as { allowedDomains: string[] };
      expect(allow).not.toContain("WebFetch");
      expect(allow.filter((rule) => rule.startsWith("WebFetch("))).toEqual(
        allowedDomains.map((domain) => `WebFetch(domain:${domain})`),
      );
      expect(allow).toContain("Read");
    } finally {
      await wrapped.cleanup?.();
    }
  });

  test("nono chains to the host's proxy, bypassing it only for non-local NO_PROXY hosts", async () => {
    const wrapped = new NonoSandboxProvider().wrapCommand(
      "claude",
      ["-p"],
      pagePolicy("claude-code", {
        HTTPS_PROXY: "http://proxy.corp.example:3128",
        NO_PROXY: "localhost,127.0.0.1,::1,10.0.0.0/8,app.localhost,.corp.example:443",
      }),
    );
    try {
      const values = (flag: string) => wrapped.args.filter((_, i) => wrapped.args[i - 1] === flag);
      expect(values("--upstream-proxy")).toEqual(["proxy.corp.example:3128"]);
      expect(values("--upstream-bypass")).toEqual(["corp.example", "*.corp.example"]);
    } finally {
      await wrapped.cleanup?.();
    }
  });

  test("nono gets no upstream proxy without one, or when NO_PROXY is *", async () => {
    for (const env of [{}, { HTTPS_PROXY: "http://proxy.corp.example:3128", NO_PROXY: "*" }]) {
      const wrapped = new NonoSandboxProvider().wrapCommand(
        "claude",
        ["-p"],
        pagePolicy("claude-code", env),
      );
      try {
        expect(wrapped.args).not.toContain("--upstream-proxy");
      } finally {
        await wrapped.cleanup?.();
      }
    }
  });

  test("a proxy nono cannot chain to is refused without printing its password", () => {
    const wrap = (env: NodeJS.ProcessEnv) => () =>
      new NonoSandboxProvider().wrapCommand("claude", ["-p"], pagePolicy("claude-code", env));
    let message = "";
    try {
      wrap({ HTTPS_PROXY: "http://bob:hunter2@proxy.corp.example:3128" })();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("HTTPS_PROXY");
    expect(message).toContain("NONO_UPSTREAM_PROXY");
    expect(message).not.toContain("hunter2");
    expect(wrap({ ALL_PROXY: "socks5://proxy.corp.example:1080" })).toThrow("socks5:");
  });

  test("NONO_UPSTREAM_PROXY wins over the proxy variables", async () => {
    const wrapped = new NonoSandboxProvider().wrapCommand(
      "claude",
      ["-p"],
      pagePolicy("claude-code", {
        HTTPS_PROXY: "http://bob:hunter2@proxy.corp.example:3128",
        NONO_UPSTREAM_PROXY: "127.0.0.1:3128",
      }),
    );
    try {
      expect(wrapped.args[wrapped.args.indexOf("--upstream-proxy") + 1]).toBe("127.0.0.1:3128");
    } finally {
      await wrapped.cleanup?.();
    }
  });

  test("a cloud model provider's hosts are allowed only when it is selected", () => {
    expect(pageChatAllowedDomains({})).not.toContain("*.amazonaws.com");
    expect(pageChatAllowedDomains({ CLAUDE_CODE_USE_BEDROCK: "1" })).toContain("*.amazonaws.com");
  });

  test("a model endpoint on this machine is refused instead of opening loopback", () => {
    for (const url of ["http://localhost:4000", "http://127.0.0.1:4000", "http://[::1]:4000"]) {
      expect(() => pageChatAllowedDomains({ ANTHROPIC_BASE_URL: url })).toThrow(
        "ANTHROPIC_BASE_URL",
      );
    }
  });
});

describe("page chat sandbox check", () => {
  function sandbox(name: string): ResolvedSandbox {
    return { provider: { name }, detection: { available: true } } as unknown as ResolvedSandbox;
  }

  test("only Claude Code under nono or native may run page chats", () => {
    expect(
      checkAssistantSandbox(sandbox("nono"), "claude-code", false, true).refusal,
    ).toBeUndefined();
    expect(
      checkAssistantSandbox(sandbox("native"), "claude-code", false, true).refusal,
    ).toBeUndefined();
    // Codex keeps every session's transcript in ~/.codex/sessions, which the
    // deny list does not cover, so page chats are refused under any sandbox.
    for (const name of ["nono", "native"]) {
      expect(checkAssistantSandbox(sandbox(name), "codex", false, true).refusal).toContain(
        "run only on Claude Code",
      );
      // A workspace chat (admin) still runs on Codex.
      expect(checkAssistantSandbox(sandbox(name), "codex", false).refusal).toBeUndefined();
    }
  });

  test("allow_unsandboxed does not extend to page chats", () => {
    for (const resolved of [null, sandbox("container")]) {
      const refusal = checkAssistantSandbox(resolved, "claude-code", true, true).refusal;
      expect(refusal).toContain("`allow_unsandboxed` does not apply to these chats");
      expect(checkAssistantSandbox(resolved, "claude-code", true).refusal).toBeUndefined();
    }
  });
});
