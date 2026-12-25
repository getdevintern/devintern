---
title: "Customizing the Task Pipeline"
sidebarLabel: "Pipelines"
description: "Use when adding verification or custom TypeScript steps to task delivery, or giving repositories different pipelines across a fleet."
section: "Automation Reference"
order: 2
dateModified: 2026-12-24
---

# Customizing the Task Pipeline

Task delivery runs a configurable pipeline. Out of the box it is:

```
implement → commit → auto-review → finalize
```

- `implement` runs the coding agent and writes an implementation summary.
- `commit` stages and commits the work, asking the agent to fix failing git hooks.
- `auto-review` reviews the committed diff and applies fixes (only with `--auto-review`).
- `finalize` pushes the branch, posts the summary to the task, and opens the pull request (only with `--create-pr`).

Branch preparation, the feasibility check, and the In Progress transition happen before the pipeline. To change it, point a workspace at a standalone pipeline file (`pipeline_file`). To write your own TypeScript steps, see [Writing pipeline plugin steps](./pipeline-plugins.md).

## Where a task gets its pipeline

Exactly one complete definition runs. Step lists are never merged across scopes. From highest to lowest precedence:

1. `pipeline_file` on a `[[repos]]` entry in `workspace.toml`.
2. `pipeline_file` on `[defaults]` in `workspace.toml`.
3. The built-in default: `implement → commit → auto-review → finalize`.

Pipelines live only in the workspace, so a pull request cannot change the steps or plugin code a run executes. A `pipeline` block in a repository's `.devintern-code/settings.json` is no longer read; DevIntern prints a warning when it finds one.

If a referenced workspace file is missing or invalid, the run fails and names the repository and file; it does not fall back. See [Workspaces → Pipelines for the fleet and per repository](./workspaces.md#pipelines-for-the-fleet-and-per-repository) for the `workspace.toml` reference.

## Required ordering

`steps` is validated before the agent starts:

- `clarity` may appear once, first, before `implement`.
- `implement` must appear once, before every delivery step.
- `commit` must appear once.
- `verify` and `auto-review` must come after `commit`.
- `finalize` must be last.
- Custom plugin steps may run anywhere after `implement` and before `finalize`, including before `commit`.

The `clarity` marker only reserves a position. Whether the feasibility check runs is still decided by `--skip-clarity-check`; omitting `clarity` does not skip it.

## Built-in steps and CLI flags

| Flag                         | Effect on the pipeline                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------- |
| `--skip-clarity-check`       | Skips the pre-implementation feasibility check.                                             |
| `--auto-review`              | Lets the `auto-review` step run its review–fix loop. Without it, the step does nothing.     |
| `--create-pr`                | Lets `finalize` push and open the PR. Without it, `finalize` only posts a summary comment.  |
| `--auto-review-iterations N` | Caps the auto-review loop (default from `AUTO_REVIEW_ITERATIONS`, else `2`).                |

Pre-push hooks are validated before publishing whether or not `auto-review` is in the pipeline.

There is no `--verify` flag. Turn verification on by adding `{ "use": "verify" }` to the pipeline. You can add it more than once with different prompts, for example a functional check and a security check.

## Built-in auto-review (`auto-review`)

With `--auto-review` and `--create-pr`, `auto-review` runs the [review–fix loop](./advanced-settings.md#auto-review-loop) on the committed diff before the branch is pushed. You can set its options on the step:

```json
{ "use": "auto-review", "minSeverity": "high", "maxIterations": 3 }
```

| Option          | Default                                                             | Meaning                                                                                                      |
| --------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `minSeverity`   | `"medium"`                                                          | Lowest priority the loop fixes: `critical`, `high`, `medium`, `low`, `info`.                                 |
| `maxIterations` | `--auto-review-iterations`, else `AUTO_REVIEW_ITERATIONS`, else `2` | Maximum review–fix cycles, a whole number of at least `1`. When set, it overrides the flag and the variable. |
| `harness`       | the task's harness                                                  | Agent that reviews. See [Choosing the agent for a step](#choosing-the-agent-for-a-step).                     |
| `model`         | the task's model                                                    | Model that reviews.                                                                                          |
| `effort`        | the task's effort                                                   | Reasoning effort of the review: `low`, `medium`, or `high`.                                                  |
| `fixModel`      | the implementation's model                                          | Model that fixes the findings, on the implementation's harness.                                              |

## Built-in verification (`verify`)

`verify` asks the configured agent whether the committed diff meets the task's requirements. It is a model-driven check; for a reproducible gate, use a [deterministic step](#deterministic-checks-vs-agent-verification). It runs before the pull request exists, so requirements about the pull request itself (such as attaching screenshots to it) don't block, including with a custom `prompt`. When the run implements an [approved plan](./plan-approval.md#in-the-pull-request), `verify` also checks the diff against that plan.

```json
{
  "steps": [
    { "use": "implement" },
    { "use": "commit" },
    { "use": "verify", "prompt": "./prompts/verify.md", "onFail": "loopback", "maxIterations": 2 },
    { "use": "verify", "prompt": "Only flag security regressions; ignore style.", "onFail": "warn", "minSeverity": "critical" },
    { "use": "auto-review" },
    { "use": "finalize" }
  ]
}
```

| Option          | Default         | Meaning                                                                     |
| --------------- | --------------- | --------------------------------------------------------------------------- |
| `prompt`        | bundled default | Inline instructions, or a path to a prompt file.                            |
| `minSeverity`   | `"high"`        | Lowest priority that blocks: `critical`, `high`, `medium`, `low`, `info`.   |
| `maxIterations` | `3`             | Maximum repair cycles when `onFail` is `loopback`.                          |
| `onFail`        | `"loopback"`    | What happens on a failed verdict: `loopback`, `halt`, or `warn`.            |
| `harness`       | the task's harness | Agent that verifies. See [Choosing the agent for a step](#choosing-the-agent-for-a-step). |
| `model`         | the task's model | Model that verifies.                                                       |
| `effort`        | the task's effort | Reasoning effort of the verification: `low`, `medium`, or `high`.         |
| `fixModel`      | the implementation's model | Model that repairs the findings, on the implementation's harness. |

### Requirements outside the repository

A ticket can ask for work this repository can't deliver: a change in another repository, or an operational step such as updating a setting in an external console. `verify` doesn't block on those or spend repair cycles on them, as long as a file on the base branch shows the work happens elsewhere (for example, your `AGENTS.md` saying "the marketing site lives in a separate repository"). A requirement that is only missing from the diff, or that only the ticket says belongs elsewhere, still blocks.

When requirements are left over, the task isn't presented as resolved:

- The PR description, run report, and ticket comment open with **Remaining work outside this repository**, listing each requirement and the evidence for it.
- The run is recorded as partially complete.
- A Markdown task file is not marked `Done`.

If `verify` keeps blocking on work that belongs elsewhere, document where that component or process lives in the repository.

On a failed verdict:

- `loopback`: the agent repairs the findings, the repair is committed, and `verify` runs again, up to `maxIterations` times.
- `halt`: the task is marked incomplete, reported to the tracker, and moved back to To Do. `finalize` does not run, so no PR is opened. On a worker, the run's committed work is still pushed to its task branch by default so a [resume](./delegation-runs.md#resuming-and-interrupted-tasks---resume) can continue from it; set `DEVINTERN_PUSH_UNFINISHED_WORK=0` to keep it local and push nothing.
- `warn`: the findings are recorded as warnings and delivery continues.

A relative `prompt` is used as a file path if that file exists next to the declaring configuration; otherwise the string is used as the prompt itself. A misspelled path does not fail the run, so check that the file resolves.

If the agent cannot produce a valid verdict after one retry, the task is marked incomplete before anything is pushed. With `--no-git`, `verify` is skipped because there is no committed diff.

The prompt sent and the parsed verdict are saved as `verify-prompt.txt` and `verify-feedback.json` in the task output directory (default `<tmpdir>/devintern-tasks-<uid>/<task-key>`), and as the `verification-prompt` and `verification` [artifacts](./artifacts.md) in the dashboard.

### Deterministic checks vs agent verification

`verify` is semantic and model-driven. When a check can be expressed as a command or a rule (run the tests, block forbidden files, validate a generated file), a [plugin step](./pipeline-plugins.md) is faster, cheaper, and reproducible. The [`run-tests`, `check-policy`, and `verify-artifacts` examples](./pipeline-plugins.md#examples) do exactly that. Put deterministic gates first and agent verification after them.

## Choosing the agent for a step

`verify` and `auto-review` can judge with a different agent, model, or effort than the one that writes the code:

```json
{ "use": "verify", "harness": "claude-code", "model": "sonnet", "effort": "medium", "fixModel": "opus" }
```

- `harness`, `model`, and `effort` apply only to the judging pass. Findings are repaired with the implementation's harness and model. `fixModel` changes only the model of those repairs.
- For that step they win over the task's `Harness:`, `Model:`, and `Effort:` lines, an automation's settings, and environment variables such as `AGENT_MODEL`. Other steps are not affected.
- `harness` takes one [harness name](./agent-harness.md#supported-harnesses), not a list. Without `model`, a harness that differs from the task's uses its own `<HARNESS>_MODEL`, or its default model.
- Model names belong to one harness, so set `harness` together with `model` when tasks can run on different agents. A `model` without a `harness`, and `fixModel`, are ignored when the run is not on the first agent in `AGENT_HARNESS`: after a [failover](./agent-harness.md#failover-across-multiple-harnesses), or when the task has its own `Harness:` line. An automation or `worker add` task pinned to an agent counts as configured for that agent, so both still apply there.
- If the step's harness is usage-limited, not installed, or can't start, the pass runs on the task's own harness and model, and the log says so. This also happens with `usage_limit_resume = "wait"`, which only covers the task's own harness.

An unknown harness or an invalid value fails the run before the agent starts.

## Different pipelines per repository

Each repository can run its own pipeline: point its `[[repos]]` entry at a pipeline file in the workspace and keep the plugin and prompt files next to it.

`~/.devintern/pipelines/backend.json`, referenced by `pipeline_file = "pipelines/backend.json"` on the backend repo:

```json
{
  "plugins": ["./steps/run-tests.ts"],
  "steps": [
    { "use": "implement" },
    { "use": "commit" },
    { "use": "run-tests", "args": ["test", "--filter", "unit"] },
    { "use": "verify" },
    { "use": "finalize" }
  ]
}
```

A `pipelines/frontend.json` for the frontend repo could instead use `check-policy` and `auto-review`. A `[defaults].pipeline_file` applies to every repo without its own. See [Workspaces](./workspaces.md#pipelines-for-the-fleet-and-per-repository) for details.

## Related

- [Writing pipeline plugin steps](./pipeline-plugins.md): custom TypeScript steps, step results, and plugin loading.
- [Pipeline artifacts](./artifacts.md): what steps capture and how to publish it on the PR.
- [Runnable examples](https://github.com/getdevintern/devintern/tree/main/examples/pipeline-plugins).
