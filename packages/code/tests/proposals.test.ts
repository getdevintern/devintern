import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { applyProposal, discardProposal } from "../src/lib/proposals/apply";
import { runWorkerProposals } from "../src/lib/proposals/cli";
import {
  proposeRunAutomation,
  proposeTask,
  proposeWorkspaceChange,
} from "../src/lib/proposals/propose";
import { triggerAutomationViaWorkerDashboard } from "../src/lib/proposals/worker-dashboard-trigger";
import {
  hashWorkspaceText,
  redactWorkspaceText,
  SecretMap,
} from "../src/lib/proposals/workspace-text";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { ProposalStore, STALE_APPLY_MS } from "../src/lib/state/proposals";
import { recordConfigApplied } from "../src/lib/workspace/config-reload";
import {
  workspaceAppliedConfigPath,
  workspaceConfigPath,
  workspaceDbPath,
} from "../src/lib/workspace/paths";

const SECRET = "ghp_SENTINEL_apply_secret_0b7e";

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[repos.env]
GITHUB_TOKEN = "${SECRET}"

[[automations]]
id = "nightly"
enabled = true
cron = "0 3 * * *"
repo = "web"
prompt = "Do the nightly thing."
`;

let workspaceDir: string;
let configPath: string;
let store: ProposalStore;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "proposals-"));
  configPath = workspaceConfigPath(workspaceDir);
  writeFileSync(configPath, WORKSPACE_TOML);
  chmodSync(configPath, 0o600);
  store = new ProposalStore(workspaceDbPath(workspaceDir));
});

afterEach(() => {
  store.close();
  rmSync(workspaceDir, { recursive: true, force: true });
});

/** What the assistant sees and sends back: the redacted text with one edit. */
function assistantEdit(edit: (text: string) => string): { toml: string; baseHash: string } {
  const redacted = redactWorkspaceText(readFileSync(configPath, "utf8"));
  if (redacted.text === null) throw new Error("expected a redactable fixture");
  expect(redacted.text).not.toContain(SECRET);
  return { toml: edit(redacted.text), baseHash: redacted.baseHash };
}

function proposeTtlChange(): string {
  const outcome = proposeWorkspaceChange(
    { workspaceDir, store },
    {
      ...assistantEdit((text) =>
        text.replace("dashboard = false", "dashboard = false\nworktrees_ttl_days = 5"),
      ),
      rationale: "shorter ttl",
    },
  );
  if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
  return outcome.proposal.id;
}

describe("secret placeholders", () => {
  test("round-trip inline env values and URL credentials", () => {
    const text = `${WORKSPACE_TOML}\n[[repos]]\nname = "api"\nremote = "https://bot:s3cr3t-pass@git.example.com/api.git"\n`;
    const map = new SecretMap().learn(text);
    const redacted = map.redact(text);
    expect(redacted).not.toBeNull();
    expect(redacted).not.toContain(SECRET);
    expect(redacted).not.toContain("s3cr3t-pass");
    expect(map.restore(redacted ?? "")).toEqual({ ok: true, text });
    expect(map.restore('x = "__DEVINTERN_SECRET_99__"')).toEqual({
      ok: false,
      unknown: ["__DEVINTERN_SECRET_99__"],
    });
  });

  test("a proposal restores the secret and its diff never shows it", () => {
    const id = proposeTtlChange();
    const proposal = store.get(id);
    expect(proposal?.kind).toBe("workspace_config");
    if (proposal?.kind !== "workspace_config") return;
    expect(proposal.payload.text).toContain(`GITHUB_TOKEN = "${SECRET}"`);
    expect(proposal.payload.diff).toContain("+worktrees_ttl_days = 5");
    expect(proposal.payload.diff).not.toContain(SECRET);
  });
});

describe("moved secret placeholders", () => {
  test("refuses an env secret moved into a plain field, and stores nothing", () => {
    const outcome = proposeWorkspaceChange(
      { workspaceDir, store },
      assistantEdit((text) => {
        const placeholder = /"__DEVINTERN_SECRET_\d+__"/.exec(text)?.[0] ?? "";
        expect(placeholder).not.toBe("");
        return text
          .replace(`[repos.env]\nGITHUB_TOKEN = ${placeholder}\n`, "")
          .replace("dashboard = false", `dashboard = false\ndescription = ${placeholder}`);
      }),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.errors.join("\n")).toMatch(/__DEVINTERN_SECRET_1__.*moved/);
    expect(store.list()).toEqual([]);
    expect(readFileSync(configPath, "utf8")).toBe(WORKSPACE_TOML);
  });

  test("refuses URL credentials moved out of the URL", () => {
    writeFileSync(
      configPath,
      WORKSPACE_TOML.replace(
        "https://github.com/acme/web.git",
        "https://bot:pw12345@github.com/acme/web.git",
      ),
    );
    const outcome = proposeWorkspaceChange(
      { workspaceDir, store },
      assistantEdit((text) => {
        const match = /https:\/\/(__DEVINTERN_SECRET_\d+__)@/.exec(text);
        expect(match).not.toBeNull();
        const placeholder = match?.[1] ?? "";
        return text
          .replace(`${placeholder}@`, "")
          .replace("dashboard = false", `dashboard = false\nnote = "${placeholder}"`);
      }),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.errors.join("\n")).toContain("moved out of an env table");
  });

  test("still accepts a placeholder moved to another env table", () => {
    const outcome = proposeWorkspaceChange(
      { workspaceDir, store },
      assistantEdit((text) => text.replace("GITHUB_TOKEN =", "GH_TOKEN =")),
    );
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    const proposal = store.get(outcome.proposal.id);
    if (proposal?.kind !== "workspace_config") throw new Error("expected a config proposal");
    expect(proposal.payload.text).toContain(`GH_TOKEN = "${SECRET}"`);
    expect(redactWorkspaceText(proposal.payload.text).text).not.toContain(SECRET);
  });
});

describe("interrupted applies", () => {
  test("a fresh claim blocks apply and discard; a stale one can be discarded", () => {
    const id = proposeTtlChange();
    const claimedAt = Date.now();
    expect(store.claim(id, claimedAt)).toBe(true);
    expect(discardProposal(store, id)).toMatchObject({ ok: false, code: "not_pending" });
    expect(store.claim(id, claimedAt + 1000)).toBe(false);
    // Still listed by default so it can be found again.
    expect(store.list({ status: ["pending", "applying"] }).map((p) => p.id)).toEqual([id]);

    expect(store.discard(id, claimedAt + STALE_APPLY_MS)).toBe(true);
    expect(store.get(id)?.status).toBe("discarded");
  });

  test("a stale claim whose config write landed is recorded as applied, not as a conflict", async () => {
    const id = proposeTtlChange();
    const proposal = store.get(id);
    if (proposal?.kind !== "workspace_config") throw new Error("expected a config proposal");
    // Simulate an apply killed after the write, before markApplied.
    expect(store.claim(id, Date.now() - STALE_APPLY_MS - 1)).toBe(true);
    writeFileSync(configPath, proposal.payload.text);

    const outcome = await applyProposal({ workspaceDir, store }, id);
    expect(outcome).toMatchObject({ ok: true });
    expect(store.get(id)).toMatchObject({
      status: "applied",
      result: { detail: { reload: "already_written" } },
    });
    expect(readFileSync(configPath, "utf8")).toBe(proposal.payload.text);
  });

  test("a stale claim that wrote nothing is applied normally", async () => {
    const id = proposeTtlChange();
    expect(store.claim(id, Date.now() - STALE_APPLY_MS - 1)).toBe(true);
    const outcome = await applyProposal({ workspaceDir, store }, id);
    expect(outcome).toMatchObject({ ok: true });
    expect(readFileSync(configPath, "utf8")).toContain("worktrees_ttl_days = 5");
  });

  test("`worker proposals` lists an applying proposal by default", async () => {
    const id = proposeTtlChange();
    store.claim(id, Date.now() - STALE_APPLY_MS - 1);
    const out: string[] = [];
    const code = await runWorkerProposals(["list", "--workspace", workspaceDir], {
      stdout: (text) => out.push(text),
      stderr: (text) => out.push(text),
    });
    expect(code).toBe(0);
    expect(out.join("")).toContain(id);
    expect(out.join("")).toContain("apply was interrupted");
  });
});

describe("applying a config proposal", () => {
  test("refuses on a baseHash mismatch and leaves the file and proposal untouched", async () => {
    const id = proposeTtlChange();
    const edited = `${WORKSPACE_TOML}# edited by hand\n`;
    writeFileSync(configPath, edited);
    const outcome = await applyProposal({ workspaceDir, store }, id);
    expect(outcome).toMatchObject({ ok: false, code: "conflict" });
    if (!outcome.ok) expect(outcome.error).toContain("Conflict");
    expect(readFileSync(configPath, "utf8")).toBe(edited);
    expect(store.get(id)).toMatchObject({
      status: "pending",
      lastError: expect.stringContaining("Conflict"),
    });
  });

  test("writes atomically with the file's permissions, and a second apply is refused", async () => {
    const id = proposeTtlChange();
    const outcome = await applyProposal({ workspaceDir, store }, id);
    expect(outcome.ok).toBe(true);
    const written = readFileSync(configPath, "utf8");
    expect(written).toContain("worktrees_ttl_days = 5");
    expect(written).toContain(`GITHUB_TOKEN = "${SECRET}"`);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(workspaceDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(store.get(id)?.status).toBe("applied");
    expect(store.get(id)?.result?.detail).toMatchObject({ reload: "no_worker" });
    expect(store.get(id)?.result?.summary).toContain("no worker is running");

    const again = await applyProposal({ workspaceDir, store }, id);
    expect(again).toMatchObject({ ok: false, code: "not_pending" });
    expect(discardProposal(store, id)).toMatchObject({ ok: false, code: "not_pending" });
  });

  test("reports when the running worker applies the new version", async () => {
    const id = proposeTtlChange();
    const outcome = await applyProposal(
      {
        workspaceDir,
        store,
        config: {
          workerRunning: () => true,
          // The worker reloads while we wait.
          sleep: async () => recordConfigApplied(workspaceDir, configPath),
        },
      },
      id,
    );
    expect(outcome.ok).toBe(true);
    expect(store.get(id)?.result?.detail).toMatchObject({ reload: "applied" });
  });

  test("reports when the running worker rejects the new version", async () => {
    const id = proposeTtlChange();
    const outcome = await applyProposal(
      {
        workspaceDir,
        store,
        config: {
          workerRunning: () => true,
          sleep: async () => {
            const hash = hashWorkspaceText(readFileSync(configPath, "utf8"));
            writeFileSync(
              workspaceAppliedConfigPath(workspaceDir),
              JSON.stringify({
                pid: process.pid,
                appliedAt: 1,
                fileModifiedAt: 1,
                contentHash: "old",
                rejection: {
                  at: 2,
                  reason: "startup-only change",
                  fileModifiedAt: 2,
                  contentHash: hash,
                },
              }),
            );
          },
        },
      },
      id,
    );
    expect(outcome.ok).toBe(true);
    expect(store.get(id)?.result?.detail).toMatchObject({
      reload: "rejected",
      reason: "startup-only change",
    });
  });

  test("discarded proposals are kept and cannot be applied", async () => {
    const id = proposeTtlChange();
    expect(discardProposal(store, id).ok).toBe(true);
    expect(store.get(id)?.status).toBe("discarded");
    expect(await applyProposal({ workspaceDir, store }, id)).toMatchObject({ code: "not_pending" });
    expect(readFileSync(configPath, "utf8")).toBe(WORKSPACE_TOML);
  });
});

describe("applying task and automation proposals", () => {
  let savedSkip: string | undefined;

  beforeEach(() => {
    savedSkip = process.env.DEVINTERN_SKIP_LICENSE_CHECK;
    process.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
  });

  afterEach(() => {
    if (savedSkip === undefined) delete process.env.DEVINTERN_SKIP_LICENSE_CHECK;
    else process.env.DEVINTERN_SKIP_LICENSE_CHECK = savedSkip;
  });

  test("a task proposal enqueues through `worker add`", async () => {
    const outcome = proposeTask(
      { workspaceDir, store },
      { repo: "web", title: "Fix the flaky test", body: "It fails on CI." },
    );
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    const applied = await applyProposal({ workspaceDir, store }, outcome.proposal.id);
    expect(applied.ok).toBe(true);

    const tasks = new InjectedTaskStore(workspaceDbPath(workspaceDir));
    try {
      const [task] = tasks.list();
      expect(task).toMatchObject({
        repo: "web",
        title: "Fix the flaky test",
        status: "pending",
        // `worker add` stamps its actor and this proposal's idempotency key.
        actor: "local:add",
        idempotencyKey: `proposal:${outcome.proposal.id}`,
      });
      expect(readFileSync(task?.taskFile ?? "", "utf8")).toContain("It fails on CI.");
      expect(store.get(outcome.proposal.id)?.result?.detail).toMatchObject({
        taskKey: task?.taskKey,
        deduplicated: false,
      });
    } finally {
      tasks.close();
    }
    expect(await applyProposal({ workspaceDir, store }, outcome.proposal.id)).toMatchObject({
      code: "not_pending",
    });
  });

  test("an automation proposal goes through the Run now trigger, and stays pending when it fails", async () => {
    const outcome = proposeRunAutomation({ workspaceDir, store }, { automationId: "nightly" });
    if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
    const id = outcome.proposal.id;
    const refused = await applyProposal(
      { workspaceDir, store, runAutomation: async () => ({ ok: false, error: "already running" }) },
      id,
    );
    expect(refused).toMatchObject({ ok: false, code: "failed", error: "already running" });
    expect(store.get(id)?.status).toBe("pending");

    const triggered: string[] = [];
    const applied = await applyProposal(
      {
        workspaceDir,
        store,
        runAutomation: async (automationId) => {
          triggered.push(automationId);
          return { ok: true, status: 202, body: { status: "triggered" } };
        },
      },
      id,
    );
    expect(applied.ok).toBe(true);
    expect(triggered).toEqual(["nightly"]);
  });

  test("the default trigger needs a running worker", async () => {
    let fetched = false;
    const fetchStub = Object.assign(
      async (): Promise<Response> => {
        fetched = true;
        return new Response("{}", { status: 202 });
      },
      { preconnect: () => {} },
    );
    const outcome = await triggerAutomationViaWorkerDashboard(workspaceDir, "nightly", fetchStub);
    expect(fetched).toBe(false);
    expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining("running worker") });
  });
});

describe("devintern worker proposals", () => {
  function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = "";
    let stderr = "";
    return runWorkerProposals([...args, "--workspace", workspaceDir], {
      stdout: (text) => (stdout += text),
      stderr: (text) => (stderr += text),
    }).then((code) => ({ code, stdout, stderr }));
  }

  test("list, show, apply, and discard", async () => {
    const id = proposeTtlChange();
    const list = await cli(["list", "--json"]);
    expect(list.code).toBe(0);
    expect(
      JSON.parse(list.stdout).proposals.map((proposal: { id: string }) => proposal.id),
    ).toEqual([id]);

    const show = await cli(["show", id, "--json"]);
    expect(show.stdout).not.toContain(SECRET);
    expect(JSON.parse(show.stdout)).toMatchObject({
      id,
      kind: "workspace_config",
      status: "pending",
    });
    expect((await cli(["show", id])).stdout).toContain("+worktrees_ttl_days = 5");

    const apply = await cli(["apply", id]);
    expect(apply.code).toBe(0);
    expect(apply.stdout).toContain("workspace.toml written");
    const second = await cli(["apply", id, "--json"]);
    expect(second.code).toBe(1);
    expect(JSON.parse(second.stdout)).toMatchObject({ ok: false, code: "not_pending" });

    expect(JSON.parse((await cli(["list", "--json"])).stdout).proposals).toEqual([]);
    expect(JSON.parse((await cli(["list", "--all", "--json"])).stdout).proposals).toHaveLength(1);
    expect((await cli(["discard", "p_missing"])).code).toBe(1);
    expect((await cli(["bogus"])).code).toBe(1);
  });
});
