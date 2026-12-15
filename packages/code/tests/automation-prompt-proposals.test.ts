import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createProposalPartMapper } from "../src/lib/assistant/proposal-parts";
import { AssistantRoutes } from "../src/lib/assistant/routes";
import type { AssistantRequestAccess } from "../src/lib/assistant/routes";
import { AssistantService } from "../src/lib/assistant/service";
import { loadAutomationPrompt } from "../src/lib/automation/prompt";
import { jsonResult } from "../src/lib/mcp/tool-result";
import { applyProposal, discardProposal } from "../src/lib/proposals/apply";
import {
  MAX_AUTOMATION_PROMPT_CHARS,
  proposeAutomationPromptChange,
  readAutomationPromptFile,
} from "../src/lib/proposals/automation-prompt";
import { toProposalView } from "../src/lib/proposals/view";
import { ProposalStore } from "../src/lib/state/proposals";
import type { Proposal } from "../src/lib/state/proposals";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";

const OLD = "# Release\n\nTag the release.\n";
const NEW = "# Release\n\nUpdate the changelog, then tag the release.\n";

function automation(id: string, source: string): string {
  return `\n[[automations]]\nid = "${id}"\nenabled = true\ncron = "0 3 * * 1"\nrepo = "web"\n${source}\n`;
}

const BASE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"
`;

const WORKSPACE_TOML =
  BASE_TOML +
  automation("code-release", 'prompt_file = "prompts/code-release.md"') +
  automation("inline", 'prompt = "Do it."');

let root: string;
let workspaceDir: string;
let promptPath: string;
let store: ProposalStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "prompt-proposals-"));
  workspaceDir = join(root, "workspace");
  mkdirSync(join(workspaceDir, "prompts"), { recursive: true });
  promptPath = join(workspaceDir, "prompts", "code-release.md");
  writeFileSync(promptPath, OLD);
  writeFileSync(workspaceConfigPath(workspaceDir), WORKSPACE_TOML);
  store = new ProposalStore(workspaceDbPath(workspaceDir));
});

afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

function read(id = "code-release") {
  const outcome = readAutomationPromptFile(workspaceDir, id);
  if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
  return outcome.file;
}

function propose(input: { automationId?: string; text?: string; baseHash?: string } = {}) {
  return proposeAutomationPromptChange(
    { workspaceDir, store },
    {
      automationId: input.automationId ?? "code-release",
      text: input.text ?? NEW,
      baseHash: input.baseHash ?? read().baseHash,
      rationale: "Add a changelog step.",
    },
  );
}

function proposed(): Proposal {
  const outcome = propose();
  if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
  return outcome.proposal;
}

function errorsOf(outcome: { ok: boolean; errors?: string[] }): string {
  expect(outcome.ok).toBe(false);
  return outcome.errors?.join("\n") ?? "";
}

function apply(id: string) {
  return applyProposal({ workspaceDir, store }, id);
}

function setPromptFile(value: string): void {
  writeFileSync(
    workspaceConfigPath(workspaceDir),
    BASE_TOML + automation("code-release", `prompt_file = ${JSON.stringify(value)}`),
  );
}

describe("proposing a prompt change", () => {
  test("stores a diff and writes nothing", () => {
    const proposal = proposed();
    expect(proposal.kind).toBe("automation_prompt");
    expect(toProposalView(proposal).details).toMatchObject({
      automationId: "code-release",
      path: "prompts/code-release.md",
      automationIds: ["code-release"],
    });
    expect(toProposalView(proposal).details.diff).toContain(
      "+Update the changelog, then tag the release.",
    );
    expect(toProposalView(proposal).details).not.toHaveProperty("text");
    expect(readFileSync(promptPath, "utf8")).toBe(OLD);
  });

  test("lists every automation sharing the file, including through a symlink", () => {
    symlinkSync("code-release.md", join(workspaceDir, "prompts", "alias.md"));
    writeFileSync(
      workspaceConfigPath(workspaceDir),
      WORKSPACE_TOML +
        automation("pm-release", `prompt_file = ${JSON.stringify(promptPath)}`) +
        automation("aliased", 'prompt_file = "prompts/alias.md"'),
    );
    expect(read("aliased")).toMatchObject({
      path: "prompts/code-release.md",
      automationIds: ["code-release", "pm-release", "aliased"],
    });
  });

  test("rejects an unknown id", () => {
    const hash = read().baseHash;
    expect(errorsOf(propose({ automationId: "nope", baseHash: hash }))).toContain(
      'Unknown automation "nope"',
    );
    expect(errorsOf(readAutomationPromptFile(workspaceDir, "nope"))).toContain(
      "Unknown automation",
    );
  });

  test("rejects an automation with an inline prompt", () => {
    const hash = read().baseHash;
    expect(errorsOf(propose({ automationId: "inline", baseHash: hash }))).toContain(
      "inline prompt",
    );
    expect(errorsOf(readAutomationPromptFile(workspaceDir, "inline"))).toContain("inline prompt");
  });

  test("rejects empty, oversized, unchanged and stale text", () => {
    expect(errorsOf(propose({ text: " \n" }))).toContain("must not be empty");
    expect(errorsOf(propose({ text: "x".repeat(MAX_AUTOMATION_PROMPT_CHARS + 1) }))).toContain(
      "too large",
    );
    expect(errorsOf(propose({ text: OLD }))).toContain("identical");
    expect(errorsOf(propose({ baseHash: "0".repeat(64) }))).toContain("changed since");
    expect(store.list()).toEqual([]);
  });

  test("rejects a missing file", () => {
    setPromptFile("prompts/missing.md");
    expect(errorsOf(readAutomationPromptFile(workspaceDir, "code-release"))).toContain(
      "does not exist",
    );
  });

  test.each([
    "workspace.toml",
    ".env",
    "env/web.env",
    "prompts/../.env",
    "prompts/../workspace.toml",
    "../outside.md",
    "ABSOLUTE",
  ])("refuses a prompt_file outside prompts/: %s", (value) => {
    mkdirSync(join(workspaceDir, "env"));
    writeFileSync(join(workspaceDir, ".env"), "TOKEN=secret-value\n");
    writeFileSync(join(workspaceDir, "env", "web.env"), "TOKEN=secret-value\n");
    writeFileSync(join(root, "outside.md"), "outside\n");
    setPromptFile(value === "ABSOLUTE" ? join(root, "outside.md") : value);
    const outcome = readAutomationPromptFile(workspaceDir, "code-release");
    expect(errorsOf(outcome)).toContain("inside the workspace home's prompts/");
    expect(JSON.stringify(outcome)).not.toContain("secret-value");
    expect(errorsOf(propose({ baseHash: "0".repeat(64) }))).toContain("prompts/");
  });

  test("refuses a symlink that leaves prompts/", () => {
    writeFileSync(join(workspaceDir, ".env"), "TOKEN=secret-value\n");
    rmSync(promptPath);
    symlinkSync(join(workspaceDir, ".env"), promptPath);
    expect(errorsOf(readAutomationPromptFile(workspaceDir, "code-release"))).toContain(
      "inside the workspace home's prompts/",
    );
  });

  test("refuses a prompts directory that is itself a symlink", () => {
    rmSync(join(workspaceDir, "prompts"), { recursive: true });
    symlinkSync(".", join(workspaceDir, "prompts"));
    setPromptFile("prompts/workspace.toml");
    expect(errorsOf(readAutomationPromptFile(workspaceDir, "code-release"))).toContain(
      "inside the workspace home's prompts/",
    );
  });
});

describe("applying a prompt change", () => {
  test("writes the file atomically, keeping its mode; the next run reads it", async () => {
    chmodSync(promptPath, 0o600);
    const outcome = await apply(proposed().id);
    expect(outcome.ok).toBe(true);
    expect(readFileSync(promptPath, "utf8")).toBe(NEW);
    expect(statSync(promptPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(workspaceDir, "prompts"))).toEqual(["code-release.md"]);
    expect(loadAutomationPrompt({ promptFile: "prompts/code-release.md" }, workspaceDir)).toEqual({
      ok: true,
      text: NEW,
    });
  });

  test("discarding leaves the file untouched", () => {
    expect(discardProposal(store, proposed().id).ok).toBe(true);
    expect(readFileSync(promptPath, "utf8")).toBe(OLD);
  });

  test("a file changed since the proposal is a conflict", async () => {
    const proposal = proposed();
    writeFileSync(promptPath, "edited by hand\n");
    expect(await apply(proposal.id)).toMatchObject({ ok: false, code: "conflict" });
    expect(readFileSync(promptPath, "utf8")).toBe("edited by hand\n");
    expect(store.get(proposal.id)?.status).toBe("pending");
  });

  test("a prompt_file repointed since the proposal is a conflict", async () => {
    const proposal = proposed();
    writeFileSync(join(workspaceDir, "prompts", "other.md"), OLD);
    setPromptFile("prompts/other.md");
    expect(await apply(proposal.id)).toMatchObject({ ok: false, code: "conflict" });
    expect(readFileSync(promptPath, "utf8")).toBe(OLD);
    expect(readFileSync(join(workspaceDir, "prompts", "other.md"), "utf8")).toBe(OLD);
  });

  test("a file swapped for a symlink out of prompts/ is not written", async () => {
    const proposal = proposed();
    const outside = join(root, "outside.md");
    writeFileSync(outside, OLD);
    rmSync(promptPath);
    symlinkSync(outside, promptPath);
    expect(await apply(proposal.id)).toMatchObject({ ok: false, code: "failed" });
    expect(readFileSync(outside, "utf8")).toBe(OLD);
  });
});

describe("in the dashboard", () => {
  const admin: AssistantRequestAccess = {
    level: "admin",
    caller: { kind: "local" },
    pageChatLevel: "admin",
  };

  function post(proposalId: string, access: AssistantRequestAccess) {
    const routes = new AssistantRoutes(
      new AssistantService({
        workspaceDir,
        queueDbPath: workspaceDbPath(workspaceDir),
        skillsDir: null,
      }),
    );
    const path = `/api/assistant/proposals/${proposalId}/apply`;
    return routes.route(new Request(`http://localhost${path}`, { method: "POST" }), path, access);
  }

  test("the tool result becomes a card with the diff and affected automations", () => {
    const proposal = proposed();
    const mapped = createProposalPartMapper((id) => store.get(id)).result(
      {
        toolCallId: "c",
        toolName: "mcp__devintern__propose_automation_prompt_change",
        input: {},
      },
      jsonResult({ ok: true, proposalId: proposal.id }).content,
      false,
    );
    expect(mapped).toMatchObject({
      toolName: "proposeAutomationPrompt",
      dynamic: false,
      input: {
        proposalId: proposal.id,
        path: "prompts/code-release.md",
        automationIds: ["code-release"],
      },
    });
  });

  test("applying needs admin, like a config change", async () => {
    const proposal = proposed();
    const refused = await post(proposal.id, { ...admin, level: "act", pageChatLevel: "act" });
    expect(refused?.status).toBe(403);
    expect(readFileSync(promptPath, "utf8")).toBe(OLD);
    const applied = await post(proposal.id, admin);
    expect(applied?.status).toBe(200);
    expect(await applied?.json()).toMatchObject({ status: "applied" });
    expect(readFileSync(promptPath, "utf8")).toBe(NEW);
  });
});
