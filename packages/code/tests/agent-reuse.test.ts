import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import {
  defaultAgentProblem,
  findAgentReuseOffer,
  saveAgentHarness,
} from "../src/lib/init/agent-reuse";
import type { CommandResult } from "../src/lib/agent/agent-sign-in";
import type { AgentReuseDeps } from "../src/lib/init/agent-reuse";

/** Fake host: which binaries exist and what each status command prints. */
function host(options: {
  installed: string[];
  status?: Record<string, Partial<CommandResult>>;
  opencodeAuth?: string | null;
}): AgentReuseDeps {
  return {
    which: (command) => (options.installed.includes(command) ? `/bin/${command}` : null),
    run: (command) => {
      const result = options.status?.[command];
      return {
        status: result && "status" in result ? (result.status ?? null) : 1,
        output: result?.output ?? "",
      };
    },
    readOpencodeAuth: () => options.opencodeAuth ?? null,
  };
}

const CLAUDE_OUT = { status: 1, output: '{"loggedIn": false}' };
const CODEX_IN = { status: 0, output: "Logged in using ChatGPT" };

describe("findAgentReuseOffer", () => {
  test("offers Codex when Claude Code is missing and Codex is signed in", () => {
    const offer = findAgentReuseOffer(
      {},
      host({ installed: ["codex"], status: { codex: CODEX_IN } }),
    );
    expect(offer).toEqual({
      defaultProblem: "missing",
      ready: [{ name: "codex", displayName: "Codex" }],
    });
  });

  test("offers an agent when Claude Code is installed but signed out", () => {
    const offer = findAgentReuseOffer(
      {},
      host({ installed: ["claude", "codex"], status: { claude: CLAUDE_OUT, codex: CODEX_IN } }),
    );
    expect(offer?.defaultProblem).toBe("not-signed-in");
    expect(offer?.ready.map((agent) => agent.name)).toEqual(["codex"]);
  });

  test("keeps the documented order when several are ready", () => {
    const offer = findAgentReuseOffer(
      {},
      host({
        installed: ["codex", "opencode", "cursor-agent"],
        status: { codex: CODEX_IN, "cursor-agent": { status: 0, output: "✓ Logged in as a@b.c" } },
        opencodeAuth: '{"anthropic":{"type":"api"}}',
      }),
    );
    expect(offer?.ready.map((agent) => agent.name)).toEqual(["codex", "opencode", "cursor"]);
  });

  test("ignores installed agents that are signed out", () => {
    expect(
      findAgentReuseOffer(
        {},
        host({
          installed: ["codex", "cursor-agent", "opencode"],
          status: {
            codex: { status: 1, output: "Not logged in" },
            "cursor-agent": { status: 0, output: "Not logged in" },
          },
          opencodeAuth: "{}",
        }),
      ),
    ).toBeNull();
  });

  test("an API key in the environment counts as signed in", () => {
    const offer = findAgentReuseOffer({ CODEX_API_KEY: "sk-x" }, host({ installed: ["codex"] }));
    expect(offer?.ready.map((agent) => agent.name)).toEqual(["codex"]);
  });

  test("OPENAI_API_KEY alone does not sign Codex in", () => {
    expect(
      findAgentReuseOffer({ OPENAI_API_KEY: "sk-x" }, host({ installed: ["codex"] })),
    ).toBeNull();
  });

  test("leaves a working or undecidable default alone", () => {
    const signedIn = { claude: { status: 0, output: '{"loggedIn": true}' }, codex: CODEX_IN };
    expect(
      findAgentReuseOffer({}, host({ installed: ["claude", "codex"], status: signedIn })),
    ).toBe(null);
    // The status command gave no answer (for example a timeout).
    expect(
      findAgentReuseOffer(
        {},
        host({
          installed: ["claude", "codex"],
          status: { claude: { status: null, output: "" }, codex: CODEX_IN },
        }),
      ),
    ).toBeNull();
  });

  test("an explicit AGENT_HARNESS or CLI path is never overridden", () => {
    const deps = host({ installed: ["codex"], status: { codex: CODEX_IN } });
    expect(findAgentReuseOffer({ AGENT_HARNESS: "claude-code" }, deps)).toBeNull();
    expect(findAgentReuseOffer({ AGENT_CLI_PATH: "/opt/agent" }, deps)).toBeNull();
  });
});

describe("saveAgentHarness", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "devintern-agent-reuse-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("adds AGENT_HARNESS and keeps the other lines", () => {
    const envPath = path.join(dir, ".env");
    writeFileSync(envPath, "GITHUB_TOKEN=abc\n");
    const { previous } = saveAgentHarness(envPath, "codex");
    expect(previous).toBe("GITHUB_TOKEN=abc\n");
    const text = readFileSync(envPath, "utf8");
    expect(text).toContain("GITHUB_TOKEN=abc");
    expect(text).toContain("AGENT_HARNESS=codex");
  });
});

describe("defaultAgentProblem sign-in answers", () => {
  const claude = (status: Partial<CommandResult>) =>
    host({ installed: ["claude"], status: { claude: status } });

  test("only a definite signed-out answer is a problem", () => {
    expect(defaultAgentProblem({}, claude(CLAUDE_OUT))).toBe("not-signed-in");
    expect(defaultAgentProblem({}, claude({ status: 1, output: "" }))).toBeNull();
    expect(defaultAgentProblem({}, claude({ status: null, output: "Not logged in" }))).toBeNull();
    expect(defaultAgentProblem({ ANTHROPIC_AUTH_TOKEN: "x" }, claude(CLAUDE_OUT))).toBeNull();
  });
});
