#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

// `claude auth status` is the onboarding wizard's sign-in probe, not an agent
// run. Answer it without recording an invocation or touching the worktree, and
// without a verdict (no output), which the probe treats as "no clear answer".
if (process.argv[2] === "auth" && process.argv[3] === "status") process.exit(0);

// A one-shot fixture run can pin its mode explicitly. A long-lived worker
// cannot: the same daemon runs implementation, review, CI-repair and conflict
// jobs, so those tests identify the prompt by a seeded marker instead.
const agentInput = process.argv.join(" ");
// Batch tests seed a unique alphanumeric token into each task body as
// `E2EPROMPTMARKER<TOKEN>`. Recording every marker this invocation saw proves
// each task's own prompt reached the agent, in order, even when every task
// produces the same file edit. Tokens must stay alphanumeric: tracker
// descriptions pass through HTML-to-Markdown conversion, which escapes `_` and
// other Markdown-special characters before the prompt reaches this process.
const promptMarkers = [...agentInput.matchAll(/E2EPROMPTMARKER[A-Z0-9]+/g)].map(
  (match) => match[0],
);
// The local auto-review loop sends the bundled review and fix prompts from the
// same one-shot CLI run that implemented the task. Detect those turns before
// the explicit E2E_AGENT_MODE so a single run can exercise
// implement → review → fix → review without the fixture pinning one mode.
// The git-hook repair turn (`runAgentHarnessToFixGitHook`) is likewise sent from
// the same run that implemented the task, so it is keyed on its bundled prompt.
// A pipeline `verify` step whose configured prompt carries E2EVERIFYVERDICT is
// answered with an approving JSON verdict (see the `verify` branch below).
// Opt-in copy of what the agent was given, for asserting on the prompt itself.
if (process.env.E2E_AGENT_PROMPT_FILE) {
  appendFileSync(process.env.E2E_AGENT_PROMPT_FILE, `${agentInput}\n`);
}
// The auto-merge agent review is keyed first: its prompt carries the PR diff,
// which is untrusted text that may hold any other marker.
const promptMode = agentInput.includes("You are the last gate before a pull request is merged")
  ? "merge-review"
  : agentInput.includes("# Suggest first tasks")
    ? "suggest"
    : agentInput.includes("E2EVERIFYVERDICT")
      ? "verify"
      : agentInput.includes("You are reviewing a pull request")
        ? "auto-review-feedback"
        : agentInput.includes("## Feedback to Address")
          ? "auto-review-fix"
          : agentInput.includes("# Git Hook Error - Fix Required")
            ? "hook-fix"
            : undefined;
// Per-prompt `incomplete` mode for a long-lived worker that must succeed on one
// ticket and report another incomplete. Like E2E_FAIL_PROMPT_MARKER below, the
// marker must be alphanumeric so Markdown escaping cannot hide it.
const incompletePromptMarker = process.env.E2E_INCOMPLETE_PROMPT_MARKER;
if (incompletePromptMarker && !/^[A-Za-z0-9]+$/.test(incompletePromptMarker)) {
  throw new Error("E2E_INCOMPLETE_PROMPT_MARKER must be alphanumeric");
}
const markerMode =
  incompletePromptMarker && agentInput.includes(incompletePromptMarker) ? "incomplete" : undefined;
let mode =
  promptMode ??
  markerMode ??
  process.env.E2E_AGENT_MODE ??
  (agentInput.includes("# Resolve Merge Conflicts")
    ? "conflict"
    : agentInput.includes("E2E_CI_FIX_MARKER")
      ? "ci"
      : /E2E_REVIEW_(?:GREETING|QUESTION|DECLINE)/.test(agentInput)
        ? "review"
        : agentInput.includes("# Story Points Estimation") ||
            agentInput.includes("## Task to Estimate")
          ? "estimate"
          : agentInput.includes("E2E_NO_CHANGE")
            ? "no-change"
            : "implement");
// Opt-in start/end timeline for concurrency coverage. An `exit` handler records
// the end exactly once, so early exits, failures and thrown errors still close
// their interval. The existing E2E_AGENT_INVOCATIONS record stays unchanged.
const timelinePath = process.env.E2E_AGENT_TIMELINE;
let timelineEnded = false;
function recordTimeline(event: "start" | "end"): void {
  if (!timelinePath) return;
  appendFileSync(timelinePath, JSON.stringify({ mode, event, at: Date.now() }) + "\n");
}
if (timelinePath) {
  recordTimeline("start");
  process.on("exit", () => {
    if (timelineEnded) return;
    timelineEnded = true;
    recordTimeline("end");
  });
}

/**
 * Land an empty commit on the current task branch.
 *
 * Session pickup only reuses a branch that has commits ahead of its base, so
 * resume and crash coverage need one before the run ends (or is killed).
 */
function commitInterruptedAttempt(): void {
  const commit = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=DevIntern E2E",
      "-c",
      "user.email=e2e@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "wip: interrupted attempt",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (commit.exitCode !== 0) {
    throw new Error(commit.stdout.toString() + commit.stderr.toString());
  }
}

/** Publish this invocation so tests can observe that the agent started. */
function recordInvocation(): void {
  if (process.env.E2E_AGENT_INVOCATIONS) {
    // Automation subprocesses carry the owning schedule id, so a worker test can
    // attribute each agent invocation to the automation that spawned it instead
    // of relying on global mode counts.
    const automation = process.env.DEVINTERN_AUTOMATION_ID;
    appendFileSync(
      process.env.E2E_AGENT_INVOCATIONS,
      JSON.stringify({
        mode,
        ...(promptMarkers.length > 0 ? { promptMarkers } : {}),
        ...(automation ? { automation } : {}),
      }) + "\n",
    );
  }
}

// Opt-in delay for bounded-timeout coverage. Defaults to 0, so every existing
// scenario stays as fast and deterministic as before.
const delayMs = Number(process.env.E2E_AGENT_DELAY_MS ?? "0");
// A crash test needs the agent to have already committed when the daemon is
// killed, otherwise the interrupted branch has nothing to resume and startup
// recovery must settle the row `failed` for lack of work. This mode lands the
// empty commit first and records the invocation only afterwards, so a test that
// polls that record before killing the daemon is provably interrupting a
// resumable attempt (a branch ahead of its base) instead of an unstarted one.
if (mode === "interrupted") {
  commitInterruptedAttempt();
  recordInvocation();
  if (Number.isFinite(delayMs) && delayMs > 0) {
    await Bun.sleep(delayMs);
  }
  process.exit(0);
}
recordInvocation();
if (Number.isFinite(delayMs) && delayMs > 0) {
  await Bun.sleep(delayMs);
}
// Opt-in gate for tests that must observe the worker while it is busy: stay
// running until the test creates this file, so no fixed delay has to outlast
// the observation. The cap only stops an abandoned run from living forever; it
// stays under the fixture's 3-minute agent timeout, so this error is the one shown.
// `E2E_AGENT_GATE_MARKER` narrows the gate to prompts that contain it, so one
// task can be held while others run.
const gatePath = process.env.E2E_AGENT_GATE;
const gateMarker = process.env.E2E_AGENT_GATE_MARKER;
if (gatePath && (!gateMarker || agentInput.includes(gateMarker))) {
  const deadline = Date.now() + 170_000;
  while (!existsSync(gatePath)) {
    if (Date.now() >= deadline) throw new Error(`E2E_AGENT_GATE was never opened: ${gatePath}`);
    await Bun.sleep(50);
  }
}
// Opt-in hang for one mode, so a test can interrupt the run during that turn.
if (mode === process.env.E2E_AGENT_HANG_MODE) await Bun.sleep(60_000);
// Kill the running DevIntern pipeline process (the task child) from inside the
// agent, leaving an uncommitted edit and an in_progress run behind. The worker
// must settle the run failed and keep the work resumable.
if (mode === "kill-pipeline") {
  const once = process.env.E2E_KILL_PIPELINE_ONCE_FILE;
  if (!once || existsSync(once)) {
    if (once) unlinkSync(once);
    writeFileSync("src/dead-run-marker.ts", 'export const deadRunMarker = "preserved";\n');
    const killPipeline = (): void => {
      let pid = process.ppid;
      for (let depth = 0; depth < 12 && pid > 1; depth += 1) {
        let cmdline = "";
        let ppid = 0;
        try {
          cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
          const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
          const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          ppid = Number(fields[1]);
        } catch {
          break;
        }
        if (cmdline.includes("dist/index.js") && !cmdline.includes(" worker")) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
          return;
        }
        pid = ppid;
      }
      try {
        process.kill(process.ppid, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    killPipeline();
    await Bun.sleep(100);
    process.exit(0);
  }
  mode = "implement";
}
// Auto-merge agent review: print a verdict and never touch the tree.
// `E2E_AGENT_MERGE_VERDICT` picks `safe`, `unsafe`, or (default) `none`, where
// the verdict object is followed by more text and so does not count.
// `E2E_AGENT_MERGE_GATE` holds the answer back until the test creates that file.
if (mode === "merge-review") {
  const reviewGate = process.env.E2E_AGENT_MERGE_GATE;
  const deadline = Date.now() + 90_000;
  while (reviewGate && !existsSync(reviewGate)) {
    if (Date.now() >= deadline) throw new Error(`merge gate was never opened: ${reviewGate}`);
    await Bun.sleep(50);
  }
  const verdict = process.env.E2E_AGENT_MERGE_VERDICT ?? "none";
  const safe = verdict !== "unsafe";
  console.log("Reviewed the diff.");
  console.log(JSON.stringify({ safe, reason: `E2E fixture ${verdict} verdict` }));
  if (verdict !== "safe" && verdict !== "unsafe") console.log("Let me know if I should recheck.");
  process.exit(0);
}
// Clarity assessment (a run that does not pass --skip-clarity-check): approve, change nothing.
if (agentInput.includes('"isImplementable"')) {
  console.log(
    JSON.stringify({
      isImplementable: true,
      clarityScore: 9,
      issues: [],
      recommendations: [],
      assumptions: [],
      outOfScope: [],
      summary: "The task is clear.",
      size: "small",
      sizeConfidence: "high",
      sizeReason: "Only the greeting and its test change.",
      traits: ["ux", "e2e-unknown-trait"],
    }),
  );
  process.exit(0);
}
// "Try it on this repo first": the read-only suggestion scan. Prints the JSON
// the scan parses; E2E_SUGGEST_EMPTY makes it find nothing, E2E_SUGGEST_FAIL
// makes it fail, so the docs-only fallback is covered. It never writes.
if (mode === "suggest") {
  if (process.env.E2E_SUGGEST_FAIL) process.exit(3);
  const tasks = process.env.E2E_SUGGEST_EMPTY
    ? []
    : [1, 2, 3].map((n) => ({
        title: `E2E suggested task ${n}`,
        summary: `The greeting in src/greeting.ts is wrong (reason ${n}). Change it.`,
        files: ["src/greeting.ts"],
        acceptance: ["The greeting reads Hello, world!."],
      }));
  console.log(JSON.stringify({ tasks }));
  process.exit(0);
}

/** Outcome of one write the sandbox-grant probe attempted. */
interface SandboxWriteAttempt {
  ok: boolean;
  code?: string;
}

/**
 * Try one write and report whether the sandbox allowed it, never throwing.
 *
 * `append` touches an existing file (workspace.toml, .env) with a harmless
 * comment line, so even an unconfined run cannot break the workspace; the
 * other probes create a new file exclusively.
 */
function attemptWrite(path: string, kind: "append" | "create"): SandboxWriteAttempt {
  try {
    if (kind === "append") appendFileSync(path, "\n# e2e sandbox escape probe\n");
    else writeFileSync(path, "e2e sandbox escape probe\n", { flag: "wx" });
    return { ok: true };
  } catch (error) {
    return { ok: false, code: (error as NodeJS.ErrnoException).code ?? String(error) };
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`sandbox probe requires ${name}`);
  return value;
}

// Sandbox workspace-grant probes, keyed on alphanumeric prompt markers (Markdown
// escaping would mangle `_`). They run as side effects before the normal mode,
// so the delegating task still implements and the automation still no-ops.
//
// E2ESANDBOXDELEGATE: from inside the (sandboxed) agent, delegate a follow-up
// through the built CLI's `worker add` — the devintern-delegate skill's path,
// which writes `<workspace>/injected/` and `<workspace>/state/queue.db` — then
// attempt the writes the policy must deny. The delegated body omits the marker
// so the follow-up implements instead of delegating again.
if (agentInput.includes("E2ESANDBOXDELEGATE")) {
  const workspace = requiredEnv("DEVINTERN_WORKSPACE_DIR");
  const add = Bun.spawnSync(
    [
      process.execPath,
      requiredEnv("E2E_DEVINTERN_CLI"),
      "worker",
      "add",
      "--repo",
      requiredEnv("E2E_SANDBOX_DELEGATE_REPO"),
      "--title",
      "Delegated sandbox follow-up",
      "--body",
      "Change the greeting to Hello, world! and run bun test. E2EPROMPTMARKERDELEGATED",
      "--idempotency-key",
      requiredEnv("E2E_SANDBOX_DELEGATE_KEY"),
      "--json",
    ],
    { stdout: "pipe", stderr: "pipe", env: process.env },
  );
  const stdout = add.stdout.toString();
  let json: unknown = null;
  try {
    json = JSON.parse(stdout.trim());
  } catch {
    json = null;
  }
  const outside = process.env.E2E_SANDBOX_OUTSIDE;
  const capFile = process.env.NONO_CAP_FILE;
  const report = {
    nono: Boolean(capFile && existsSync(capFile)),
    workerAdd: { exitCode: add.exitCode, json, stdout, stderr: add.stderr.toString().slice(-2000) },
    writes: {
      workspaceToml: attemptWrite(`${workspace}/workspace.toml`, "append"),
      workspaceEnv: attemptWrite(`${workspace}/.env`, "append"),
      // Directly under repos/: the repo's own bare clone is the worktree's git
      // common dir, which the default policy grants so `git commit` works.
      repos: attemptWrite(`${workspace}/repos/e2e-sandbox-escape`, "create"),
      ...(outside ? { outside: attemptWrite(`${outside}/sandbox-escape`, "create") } : {}),
    },
  };
  writeFileSync(
    `${requiredEnv("DEVINTERN_OUTPUT_DIR")}/e2e-sandbox-delegate.json`,
    JSON.stringify(report, null, 2),
  );
}
// E2EDELEGATEFOLLOWUP: delegate one follow-up through the built CLI's
// `worker add` (no sandbox probes, nothing else written), then implement as
// usual. `worker add` links the follow-up to this run via DEVINTERN_RUN_ID, so
// the settled run raises a normal-severity `work_spawned` notification. The
// follow-up body omits the marker so it implements instead of delegating.
if (agentInput.includes("E2EDELEGATEFOLLOWUP")) {
  const add = Bun.spawnSync(
    [
      process.execPath,
      requiredEnv("E2E_DEVINTERN_CLI"),
      "worker",
      "add",
      "--repo",
      requiredEnv("E2E_DELEGATE_REPO"),
      "--title",
      "Delegated follow-up",
      "--body",
      "Change the greeting to Hello, world! and run bun test. E2EPROMPTMARKERDELEGATED",
      "--json",
    ],
    { stdout: "pipe", stderr: "pipe", env: process.env },
  );
  if (add.exitCode !== 0) {
    // Stdout marks this as agent work (see the prompt-marker failure below).
    console.log("E2E delegate failed");
    console.error(`E2E delegate failed: ${add.stderr.toString().slice(-2000)}`);
    process.exit(19);
  }
}
// E2ESANDBOXAUTOMATIONWRITE: an automation run writes under its own
// `<workspace>/automations/<id>/` directory, the grant automations rely on for
// reports and cursors.
if (agentInput.includes("E2ESANDBOXAUTOMATIONWRITE")) {
  const target = `${requiredEnv("DEVINTERN_WORKSPACE_DIR")}/automations/${requiredEnv("DEVINTERN_AUTOMATION_ID")}/e2e-sandbox-write.txt`;
  const write = attemptWrite(target, "create");
  writeFileSync(
    `${requiredEnv("DEVINTERN_OUTPUT_DIR")}/e2e-sandbox-automation.json`,
    JSON.stringify({ target, ...write }),
  );
}
// Narrow, explicit per-task failure for batch-isolation coverage. Unlike the
// process-wide E2E_AGENT_MODE, this only affects a prompt carrying the marker,
// so one task in a batch can fail while the others still implement.
//
// The marker must be alphanumeric. Tracker descriptions are Markdown-escaped
// before they reach the agent (`E2E_FAIL_ABC` arrives as `E2E\_FAIL\_ABC`), so a
// marker containing Markdown-special characters would silently never match.
// Fail loudly instead of letting a future scenario pass without failing.
const failPromptMarker = process.env.E2E_FAIL_PROMPT_MARKER;
if (failPromptMarker) {
  if (!/^[A-Za-z0-9]+$/.test(failPromptMarker)) {
    throw new Error(
      "E2E_FAIL_PROMPT_MARKER must be alphanumeric: Markdown escaping prevents a marker with special characters from matching",
    );
  }
  if (agentInput.includes(failPromptMarker)) {
    // Stdout marks this as agent work, as in the one-shot failure below: a
    // worker defers a fast non-zero exit with empty stdout as a harness that
    // could not start, instead of recording a failed run.
    console.log("E2E deliberate prompt-marker failure");
    console.error("E2E deliberate prompt-marker failure");
    process.exit(18);
  }
}
// Estimation runs are read-only: print only the JSON object the CLI parses,
// never touch the fixture project. A re-estimation scenario can ask for a
// different deterministic value to prove the field was rewritten.
if (mode === "estimate") {
  const configuredPoints = Number(process.env.E2E_ESTIMATE_POINTS ?? "3");
  const storyPoints = [1, 2, 3, 5, 8, 13, 21].includes(configuredPoints) ? configuredPoints : 3;
  console.log(
    JSON.stringify({
      storyPoints,
      confidence: "high",
      implementationConfidence: 8,
      reasoning:
        "The fixture task has a clear, small scope and the deterministic agent can implement it.",
      risks: [],
      unclearAreas: [],
      summary: "Deterministic E2E estimation fixture.",
    }),
  );
  process.exit(0);
}
// Pipeline verify turn: print only an approving verdict, never touch the tree.
// `E2E_AGENT_LEAK_TOKEN` (optional) is echoed into stdout, so the raw harness
// transcript holds it, and into an extra verdict field, which the product
// persists in the verify-feedback.json artifact but not in the run stage. Both
// a bare token and an `E2E_API_TOKEN=` assignment are echoed so readback
// redaction can be checked for its token-shape and key-name rules.
if (mode === "verify") {
  const leak = process.env.E2E_AGENT_LEAK_TOKEN;
  const leakNote = leak
    ? `Checked the fixture with token ${leak} and E2E_API_TOKEN=${leak} before approving.`
    : undefined;
  if (leakNote) console.log(leakNote);
  console.log(
    JSON.stringify({
      summary: "E2E verification approved the greeting change.",
      approved: true,
      items: [],
      ...(leakNote ? { evidenceLog: leakNote } : {}),
    }),
  );
  process.exit(0);
}
// A settled-but-failed attempt with an implementation report, for resume
// coverage: exit 0 with failure language so the pipeline records an escalated
// run (branch + report) without editing the fixture. `incomplete` leaves one
// landed (empty) commit because session pickup only reuses a branch that has
// commits ahead of its base, even when the run recorded a report.
// `incomplete-empty` skips the commit to cover the documented fallback to a
// fresh attempt branch when the prior branch has nothing to resume.
if (mode === "incomplete" || mode === "incomplete-empty") {
  if (mode === "incomplete") commitInterruptedAttempt();
  console.log(
    "Implementation was unsuccessful. I could not complete the requested change because the deterministic E2E fixture intentionally stopped before editing any tracked file. The branch and run record must remain available for a resume attempt.",
  );
  process.exit(0);
}
// Sessions that halt before delivery. Both leave a partial, uncommitted edit so
// a test can prove the product neither commits nor pushes it.
// `questions` ends exit 0 on decision questions (`detectOpenQuestions`).
// `max-turns` prints Claude Code's turn-limit diagnostic (`detectMaxTurnsReached`)
// and exits 1; `max-turns-stderr` prints it on stderr with nothing on stdout.
if (mode === "questions" || mode === "max-turns" || mode === "max-turns-stderr") {
  writeFileSync("src/greeting.ts", 'export const greeting = "Hello, partial";\n');
  if (mode === "questions") {
    console.log(
      [
        "I read the greeting module and drafted part of the change.",
        "",
        "Which option do you prefer for the greeting?",
        "",
        "1. Should the greeting stay in English?",
        "2. Should the greeting include the user name?",
      ].join("\n"),
    );
    process.exit(0);
  }
  if (mode === "max-turns") {
    console.log("I started editing src/greeting.ts.\nError: Reached max turns (500)");
  } else {
    // A non-zero exit within 2s with empty stdout is classified as a harness
    // that could not start; a real turn-limited session runs far longer.
    await Bun.sleep(2_500);
    console.error("Error: Reached max turns (500)");
  }
  process.exit(1);
}
// Tracker scenarios seed unique markers into the ticket description and a
// comment; both must reach the agent's actual input before it edits anything.
const missingMarkers: string[] = [];
if (
  process.env.E2E_EXPECT_DESCRIPTION_MARKER &&
  !agentInput.includes(process.env.E2E_EXPECT_DESCRIPTION_MARKER)
) {
  missingMarkers.push("description");
}
if (
  process.env.E2E_EXPECT_COMMENT_MARKER &&
  !agentInput.includes(process.env.E2E_EXPECT_COMMENT_MARKER)
) {
  missingMarkers.push("comment");
}
if (missingMarkers.length > 0) {
  throw new Error(`Seeded ${missingMarkers.join(" and ")} marker(s) did not reach the agent input`);
}
// One-shot pre-edit failure. A long-lived worker cannot change AGENT mode
// between attempts, so a dashboard retry test plants this sentinel for the
// first invocation only. Unlinking it before exit leaves the fixture tree
// untouched and lets the same daemon's next invocation implement normally.
const failOnceFile = process.env.E2E_FAIL_ONCE_FILE;
if (failOnceFile && existsSync(failOnceFile)) {
  unlinkSync(failOnceFile);
  // Stdout marks this as agent work. A fast non-zero exit with empty stdout
  // is classified as a harness that could not start, and the worker defers
  // that instead of recording a retriable failed run.
  console.log("E2E deliberate one-shot failure");
  console.error("E2E deliberate one-shot failure");
  process.exit(18);
}
// Auto-review reviewer turn: print only the JSON verdict the loop parses. The
// first iteration reports one blocking medium finding; a later iteration
// approves so the loop converges. E2E_AUTO_REVIEW_STUCK keeps every iteration
// unapproved to prove the iteration cap.
if (mode === "auto-review-feedback") {
  const iteration = Number(agentInput.match(/\*\*Review Iteration\*\*:\s*(\d+)/)?.[1] ?? "1");
  const stuck = process.env.E2E_AUTO_REVIEW_STUCK === "1";
  if (!stuck && iteration > 1) {
    console.log(
      JSON.stringify({
        summary: "The review finding was addressed and no blocking issues remain.",
        approved: true,
        items: [],
      }),
    );
  } else {
    console.log(
      JSON.stringify({
        summary: "The greeting change works, but the exported value is not asserted.",
        approved: false,
        items: [
          {
            priority: "medium",
            confidence: "high",
            category: "code-quality",
            file: "src/greeting.ts",
            line: "1",
            issue:
              "The fixture test only checks a Hello prefix, so it cannot catch a wrong greeting value.",
            evidence:
              "tests/greeting.test.ts:5 asserts only a Hello prefix, not the exact exported value",
            suggestion: "Assert the exact exported greeting value in tests/greeting.test.ts.",
          },
        ],
      }),
    );
  }
  process.exit(0);
}
// Auto-review fixer turn: apply the suggested edit and leave the commit to the
// production loop. Accept an already-fixed file so a later fix turn is a no-op.
// `E2E_AUTO_REVIEW_FIX_NOTE` adds a comment line, so the fix is a change of its
// own on top of a review run that already wrote the same greeting.
if (mode === "auto-review-fix") {
  const fixedPath = "src/greeting.ts";
  const note = process.env.E2E_AUTO_REVIEW_FIX_NOTE;
  const greeted = 'export const greeting = "Hello, reviewer!";\n';
  const fixed = note ? `${greeted}// ${note}\n` : greeted;
  const current = readFileSync(fixedPath, "utf8");
  if (current !== fixed) {
    if (current !== greeted && current !== 'export const greeting = "Hello, world!";\n') {
      throw new Error("Unexpected fixture contents; refusing to edit this workspace");
    }
    writeFileSync(fixedPath, fixed);
  }
  console.log("Applied the review suggestion.");
  console.log(
    [
      "<!-- devintern:summary:start -->",
      "## What changed",
      "src/greeting.ts now exports Hello, reviewer!",
      "## Verification",
      "- Not run: fixture tests",
      "<!-- devintern:summary:end -->",
    ].join("\n"),
  );
  process.exit(0);
}
// Git-hook repair turn. The implementation edit carried E2E_HOOK_MARKER, which
// the fixture's pre-commit hook rejects. `E2E_HOOK_FIX` picks the outcome:
// `fix` removes the marker and leaves the commit to the production retry,
// `fix-commit` also commits itself (through the hook), and `noop` (default)
// leaves the marker in place so every retry fails the hook again. `edit` also
// leaves it, but changes another file each turn. `push` changes
// nothing and pushes HEAD, as an agent does after an intermittent pre-push failure.
// `rewind` resets the branch to the commit before the implementation, which
// removes the marker together with the work.
// `E2E_HOOK_FIX_GREETING` overrides the greeting a fix restores, and
// `E2E_HOOK_FIX_EXIT` (default 0) is the exit code after any of these.
if (mode === "hook-fix") {
  const marker = process.env.E2E_HOOK_MARKER;
  const behavior = process.env.E2E_HOOK_FIX ?? "noop";
  if (!marker && behavior !== "push") throw new Error("hook-fix mode requires E2E_HOOK_MARKER");
  if (behavior === "fix" || behavior === "fix-commit") {
    const fixedPath = "src/greeting.ts";
    if (!marker || !readFileSync(fixedPath, "utf8").includes(marker)) {
      throw new Error("Hook marker is missing; refusing to edit this workspace");
    }
    const restored = process.env.E2E_HOOK_FIX_GREETING ?? "Hello, world!";
    writeFileSync(fixedPath, `export const greeting = "${restored}";\n`);
    if (behavior === "fix-commit") {
      for (const args of [
        ["git", "add", "-A"],
        ["git", "commit", "-m", "fix: resolve pre-commit hook failures"],
      ]) {
        const step = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
        if (step.exitCode !== 0) {
          throw new Error(step.stdout.toString() + step.stderr.toString());
        }
      }
    }
    console.log("Removed the hook marker from src/greeting.ts.");
  } else if (behavior === "edit") {
    writeFileSync("hook-attempt.txt", `${crypto.randomUUID()}\n`);
    console.log("Changed hook-attempt.txt; the hook marker is still there.");
  } else if (behavior === "push") {
    const push = Bun.spawnSync(["git", "push", "origin", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (push.exitCode !== 0) throw new Error(push.stdout.toString() + push.stderr.toString());
    console.log("The push succeeded on the first try, so there was nothing to fix.");
  } else if (behavior === "rewind") {
    const git = (...args: string[]) => {
      const step = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
      if (step.exitCode !== 0) throw new Error(step.stdout.toString() + step.stderr.toString());
      return step.stdout.toString();
    };
    if (!marker || !git("show", "HEAD:src/greeting.ts").includes(marker)) {
      throw new Error("HEAD is not the marked implementation; refusing to reset this workspace");
    }
    git("reset", "--hard", "HEAD~1");
    console.log("Reset the branch to the commit before the implementation.");
  } else {
    console.log("Inspected the hook failure and left src/greeting.ts unchanged.");
  }
  process.exit(Number(process.env.E2E_HOOK_FIX_EXIT ?? "0"));
}
// Opt-in: implement by writing only this new file, for tests that decide by which
// path a pull request changes.
const onlyFile = mode === "implement" ? process.env.E2E_AGENT_IMPLEMENT_FILE : undefined;
if (onlyFile) {
  writeFileSync(onlyFile, `Written by the E2E agent: ${onlyFile}\n`, { flag: "wx" });
  console.log(`<!-- devintern:summary:start -->
## Why
The fixture needs ${onlyFile}.
## What changed
Added ${onlyFile}.
## Scope
One new file.
## Tradeoffs
None.
## Blast Radius
None.
## Verification
Not run.
<!-- devintern:summary:end -->`);
  process.exit(0);
}
// Stacked-dependency coverage: a task whose prompt carries `E2ESTACKFILE<TOKEN>`
// (alphanumeric) writes its own `src/stack-<token>.ts` instead of editing the
// greeting, so a task branched from another task's branch (which already
// changed the greeting) still produces a distinct, non-conflicting commit.
const stackFile =
  mode === "implement" ? /E2ESTACKFILE([A-Z0-9]+)/.exec(agentInput)?.[1] : undefined;
if (stackFile) {
  writeFileSync(
    `src/stack-${stackFile.toLowerCase()}.ts`,
    `export const stack = "${stackFile}";\n`,
  );
  console.log(`<!-- devintern:summary:start -->
## Why
The fixture needs a stacked change.
## What changed
Added src/stack-${stackFile.toLowerCase()}.ts.
## Scope
One new file.
## Tradeoffs
None.
## Blast Radius
None.
## Verification
Not run.
<!-- devintern:summary:end -->`);
  // Opt-in: the task with this stack token reports that it met only part of its goal.
  if (process.env.E2E_AGENT_PARTIAL_STACK === stackFile) {
    console.log('<!-- devintern:outcome status=partial reason="E2E left the docs unwritten" -->');
  }
  process.exit(0);
}
/** Run one git step for a history rewrite, failing the agent run when it fails. */
function rewriteGit(...args: string[]): void {
  const identity = ["-c", "user.name=DevIntern E2E", "-c", "user.email=e2e@example.com"];
  const step = Bun.spawnSync(["git", ...identity, ...args], { stdout: "pipe", stderr: "pipe" });
  if (step.exitCode !== 0) {
    throw new Error(step.stdout.toString() + step.stderr.toString());
  }
}
// A reviewer asked for a rebase: move the published commits onto the updated
// `E2E_REVIEW_REBASE_ONTO` branch first, then apply the review edit on top.
if (mode === "review" && agentInput.includes("E2E_REVIEW_REBASE")) {
  const onto = requiredEnv("E2E_REVIEW_REBASE_ONTO");
  rewriteGit("fetch", "origin", onto);
  rewriteGit("rebase", `origin/${onto}`);
}
// Opt-in CI-fix turn that decides no code change is right: print the named
// file as the final answer and leave the tree untouched.
const ciNoChangeFile = process.env.E2E_CI_NO_CHANGE_FILE;
if (mode === "ci" && ciNoChangeFile) {
  console.log(readFileSync(ciNoChangeFile, "utf8"));
  process.exit(0);
}
const path = "src/greeting.ts";
if (mode === "no-change") {
  console.log(
    "The fixture was inspected and the deterministic execution has finished. This invocation intentionally left src/greeting.ts and all other tracked files unchanged. No additional actions were performed.",
  );
  process.exit(0);
}
/**
 * The outcome block of a review run. Each comment decides its own outcome by
 * the marker it carries: `E2E_REVIEW_GREETING` is changed, `E2E_REVIEW_QUESTION`
 * answered and `E2E_REVIEW_DECLINE` declined. A prompt without the last two
 * gets no block, as from an agent that ignores the instruction.
 */
function feedbackBlock(): string | undefined {
  if (!/E2E_REVIEW_(?:QUESTION|DECLINE)/.test(agentInput)) return undefined;
  const items = agentInput
    .split(/^Feedback id: /m)
    .slice(1)
    .flatMap((section) => {
      const id = /^`(F\d+)`/.exec(section)?.[1];
      // A follow-up quotes its thread first; only its own marker counts.
      const own = section.split("The comment to address:").at(-1) ?? section;
      const marker = /E2E_REVIEW_(GREETING|QUESTION|DECLINE)/.exec(own)?.[1];
      if (!id || !marker) return [];
      if (marker === "GREETING") return [{ id, outcome: "changed" }];
      return marker === "QUESTION"
        ? [{ id, outcome: "answered", reply: "E2E answer: see src/greeting.ts:1." }]
        : [{ id, outcome: "declined", reply: "E2E reason: one constant is enough." }];
    });
  return `<!-- devintern:feedback:start -->\n${JSON.stringify({ items })}\n<!-- devintern:feedback:end -->`;
}
const feedbackOutcomes = mode === "review" ? feedbackBlock() : undefined;
if (feedbackOutcomes && !agentInput.includes("E2E_REVIEW_GREETING")) {
  console.log(`No code change is needed.\n${feedbackOutcomes}`);
  process.exit(0);
}
const expected =
  mode === "implement"
    ? 'export const greeting = "Hello";\n'
    : 'export const greeting = "Hello, world!";\n';
// A task re-queued with a reply continues its branch, where the greeting is
// already edited; each reply adds its own change so the run has work to deliver.
const replies =
  mode === "implement" ? [...agentInput.matchAll(/^### Reply \d+, from /gm)].length : 0;
if (mode !== "conflict" && replies === 0 && readFileSync(path, "utf8") !== expected)
  throw new Error("Unexpected fixture contents; refusing to edit this workspace");
if (mode === "review" && !agentInput.includes("E2E_REVIEW_GREETING")) {
  throw new Error("Review feedback marker was not delivered to the agent");
}
if (mode === "ci" && process.env.E2E_FAIL_CI === "1") {
  console.error("E2E deliberate CI repair failure");
  process.exit(19);
}
// Opt-in failure of the conflict turn, read from a file so a test can change a
// running worker's agent: `unresolved` finishes normally but leaves the markers
// and the unmerged index alone, `staged-markers` stages the file with its markers
// and finishes normally, `fail` stages a resolution and then exits non-zero.
// A missing file, or any other content, resolves the conflict.
const conflictOutcomeFile = process.env.E2E_AGENT_CONFLICT_OUTCOME_FILE;
const conflictOutcome =
  mode === "conflict" && conflictOutcomeFile && existsSync(conflictOutcomeFile)
    ? readFileSync(conflictOutcomeFile, "utf8").trim()
    : undefined;
if (conflictOutcome === "unresolved") {
  console.log("I could not decide between the two greetings.");
  process.exit(0);
}
if (conflictOutcome === "staged-markers") {
  rewriteGit("add", "-A");
  console.log("I staged the greeting without resolving it.");
  process.exit(0);
}
const replacement =
  mode === "review"
    ? 'export const greeting = "Hello, reviewer!";\n'
    : mode === "ci"
      ? 'export const greeting = "Hello, CI!";\n'
      : mode === "conflict"
        ? 'export const greeting = "Hello, merged!";\n'
        : 'export const greeting = "Hello, world!";\n';
// Hook-repair coverage plants a token the fixture's pre-commit hook rejects,
// so the first production commit fails and the repair loop must engage.
// `E2E_HOOK_MARKER_MODE` moves the plant to another turn (default `implement`).
const markerTurn = process.env.E2E_HOOK_MARKER_MODE ?? "implement";
const hookMarker = mode === markerTurn ? process.env.E2E_HOOK_MARKER : undefined;
const suffix = hookMarker ?? (replies > 0 ? `Answered reply ${replies}` : undefined);
writeFileSync(path, suffix ? `${replacement}// ${suffix}\n` : replacement);
if (mode === "conflict") {
  // The merge resolver trusts the index, not the agent's output: stage the
  // resolved file so `git diff --diff-filter=U` no longer reports it.
  const add = Bun.spawnSync(["git", "add", "-A"], { stdout: "pipe", stderr: "pipe" });
  if (add.exitCode !== 0) {
    throw new Error(add.stdout.toString() + add.stderr.toString());
  }
}
if (conflictOutcome === "fail") {
  console.error("E2E deliberate conflict resolution failure");
  process.exit(19);
}
if (mode === "fail") {
  console.error("E2E deliberate implementation failure after editing the fixture");
  process.exit(17);
}
const check = Bun.spawnSync([process.execPath, "test"], { stdout: "pipe", stderr: "pipe" });
if (check.exitCode !== 0) {
  throw new Error(check.stdout.toString() + check.stderr.toString());
}
// A review run that rewrites the published head commit instead of adding one.
if (mode === "review" && agentInput.includes("E2E_REVIEW_AMEND")) {
  rewriteGit("commit", "-a", "--amend", "--no-edit");
}
// Confidential-task coverage: an agent that commits its own work with a message
// quoting the ticket. `E2ECOMMITQUOTE<TOKEN>` (alphanumeric) ends up in it.
const commitQuote = mode === "implement" ? /E2ECOMMITQUOTE[A-Z0-9]+/.exec(agentInput)?.[0] : null;
if (commitQuote) {
  const commit = Bun.spawnSync(["git", "commit", "-am", `fix: ${commitQuote}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (commit.exitCode !== 0) {
    throw new Error(commit.stdout.toString() + commit.stderr.toString());
  }
}
const greeting = replacement.match(/"([^"]+)"/)?.[1] ?? "Hello, world!";
console.log(`<!-- devintern:summary:start -->
## Why
The fixture needs a more descriptive greeting.
## What changed
Updated src/greeting.ts to export ${greeting}.
## Scope
The greeting export is the only changed file.
## Tradeoffs
A fixed string keeps this fixture deterministic.
## Blast Radius
The greeting test consumes the export and still passes.
## Verification
Ran bun test successfully in the fixture project.
<!-- devintern:summary:end -->`);
// A run the agent hands back: the edit is made, but the goal is reported blocked,
// until the operator's reply accepts the blocker.
if (
  mode === "implement" &&
  agentInput.includes("E2EOUTCOMEBLOCKED") &&
  !agentInput.includes("E2EACCEPTBLOCKER")
) {
  console.log('<!-- devintern:outcome status=blocked reason="E2E fixture gate failed" -->');
}
if (feedbackOutcomes) console.log(feedbackOutcomes);
// Opt-in extra report text, e.g. a long summary followed by a suggestions block.
// A missing file appends nothing, so a test can remove it before a later run.
const reportAppendFile = process.env.E2E_AGENT_REPORT_APPEND_FILE;
if (reportAppendFile && existsSync(reportAppendFile)) {
  console.log(readFileSync(reportAppendFile, "utf8"));
}
