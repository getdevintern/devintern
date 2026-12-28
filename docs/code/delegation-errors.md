---
title: "Delegation Errors and Exit Codes"
sidebarLabel: "Errors and Exit Codes"
description: "Stable error codes, next steps, and exit codes of `worker add`, `worker wait`, `worker task`, `worker cancel`, `worker harness clear-limit`, `worker runs`, and the `devintern mcp` tools, so a script or coding agent can recover from a failure on its own."
section: "Automation"
order: 1.9
dateModified: 2026-12-25
tags: ["worker", "delegation", "errors", "exit-codes", "json", "mcp"]
---

# Delegation Errors and Exit Codes

Part of [Delegate Tasks to the Worker](./delegation.md).

When a delegation, queue, or [read](./dashboard.md#read-dashboard-data-from-the-command-line) command fails with `--json`, stdout still carries exactly one JSON object. It keeps the fields that command always prints (for example `taskKey`, `outcome`, and `message` from `worker cancel`) and adds:

- `errorCode`: a stable code from the table below. Branch on it instead of parsing the message.
- `nextSteps`: what to do next, each `{ id, message, command }` (plus `url` when a person must open a page). `command` runs as written on the worker host and names the workspace when it is not the default. The list can be empty.

A command with no failure object of its own prints `{ "error": "...", "errorCode": "...", "nextSteps": [...] }`. Human-readable lines still go to stderr.

This applies to `worker add`, `worker wait`, `worker task show|update`, `worker cancel`, `worker harness clear-limit`, every [read command](./dashboard.md#read-dashboard-data-from-the-command-line) (such as `worker overview`, `worker queue`, and `worker runs`), [`worker report`](./delivery-report.md), and the [`worker plans` actions](orchestrator.md#follow-and-cancel). A task that ran and failed, was cancelled, or was still running when the wait timed out also carries `errorCode` and `nextSteps`.

```json
{
  "error": "Unknown repo \"bakend\".",
  "errorCode": "unknown_repo",
  "nextSteps": [
    {
      "id": "retry-repo",
      "message": "Retry with \"backend\", the closest worker repo (valid: backend, web).",
      "command": "devintern worker add --repo backend --title 'Retry on 503' --json"
    }
  ]
}
```

When the brief came from stdin (`--body-file -`), a repo or team failure has no retry command, because running it again would not pass the brief. Pick a name from the valid ones listed in the error and send the brief again.

The [`devintern mcp`](./agent-skills.md#use-devintern-from-your-coding-agent-mcp) tools return the same `{ errorCode, message, nextSteps }` as `structuredContent` on a failed call (`isError: true`), next to the message as text.

## Error codes

| Code                   | Meaning                                                                                        | Typical next step                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `invalid_arguments`    | A flag, argument, or tool input is missing or invalid.                                         | Fix the input; `--help` lists the options.                                                     |
| `no_workspace`         | No `workspace.toml` at the selected path.                                                      | Pass the right `--workspace`, or create one with `devintern worker scaffold`.                  |
| `workspace_invalid`    | `workspace.toml` could not be read, or it lists no worker repos.                               | Run `devintern worker doctor --json` and fix what it reports.                                  |
| `database_unavailable` | The workspace database is missing (the worker never started) or unreadable.                    | Start the worker, or check access to the workspace state directory.                            |
| `write_failed`         | The workspace state could not be written (permissions or a sandbox).                           | Grant write access to the workspace, then retry.                                               |
| `not_entitled`         | No license or Worker Pilot covers automation, or the repository is private on the free tier. | Sign in with `devintern worker login github --no-wait --json`.                                 |
| `unknown_repo`         | The repo is not one of the workspace's worker repos.                                           | Retry with a listed repo name (the closest match is filled in).                                |
| `unknown_team`         | `--team` names no team, or several teams own the repo and none was chosen.                     | Retry with `--team <name>`.                                                                    |
| `body_too_large`       | The task brief is longer than the limit.                                                       | Shorten the brief; move long context into the repo and link it.                                |
| `unknown_dependency`   | `--after` names no ad-hoc task in this workspace.                                              | Check the key with `devintern worker queue --json`.                                            |
| `dependency_cycle`     | The dependency would make the task (transitively) depend on itself.                            | Drop the `--after` that closes the cycle.                                                      |
| `dependency_rejected`  | This workspace cannot honor the dependency (automations-only mode, unobservable merges).       | Enqueue without `--after`, or fix the workspace setting the message names.                     |
| `not_found`            | No ad-hoc task, run, log, artifact, suggestion, plan, plan question, or advisor finding, opportunity or result with that key or id. | List what exists with `devintern worker queue --json`, `devintern worker runs --json`, or `devintern worker plans --json`; for a question, `devintern worker plans questions <id> --status all --json`. |
| `not_pending`          | The task is no longer pending (running or settled), so it cannot be edited.                    | Cancel it with `devintern worker cancel`, or re-queue it with `devintern worker add --resume`. |
| `not_resumable`        | `--resume` cannot re-queue this task (cancelled before it ran, or its agent is still running). | Enqueue it again with `devintern worker add`, or wait for the old agent to exit.               |
| `already_finished`     | The task already finished, so there is nothing to cancel.                                      | Read its result with `devintern worker task show <key> --json`.                                |
| `conflict`             | The task or plan changed meanwhile, or its state does not allow the request (a question already answered, a paused plan). | Re-read it with `devintern worker task show <key> --json` or `devintern worker plans show <id> --json`, then retry. |
| `no_worker`            | No worker is running for this workspace.                                                       | Start it with `devintern worker service start` (or `worker service install`).                  |
| `request_failed`       | The running worker could not apply the control request.                                        | Check the worker with `devintern worker status --json` and retry.                              |
| `task_failed`          | The awaited task ran and failed.                                                               | Read it with `devintern worker task show <key> --json`; resume with `worker add --resume`.     |
| `task_cancelled`       | The awaited task was cancelled.                                                                | Resume it with `devintern worker add --resume <key>` when it ran, or enqueue it again.         |
| `wait_timeout`         | The wait deadline passed before the task settled; the task keeps going.                        | Wait again with `devintern worker wait <key> --json`.                                          |
| `harness_paused`       | Every harness in the worker's chain is usage-limited. A task [pinned](./delegation-control.md) to another harness, or whose repo or team sets [its own `AGENT_HARNESS`](./agent-harness.md#per-repository-harness), may still start.          | Wait until the reset, or clear a false limit with `devintern worker harness clear-limit`.      |
| `unknown_harness`      | The harness name is not a registered agent harness.                                            | Retry with a listed harness name.                                                              |
| `delegation_disabled`  | Direct delegation over MCP is off (`[mcp] allow_direct_delegation = false`), or an automation trial tried to queue work.                   | Use the `propose_task` tool; a person applies the proposal.                                    |
| `unexpected_error`     | Anything else; the message says what failed.                                                   | Run `devintern worker doctor --json`.                                                          |

## Exit codes

| Command                                                         | 0                                                           | 1                                                      | 2                                    | 3                       | 4         |
| --------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------ | ----------------------- | --------- |
| `worker add`                                                    | Enqueued (with `--wait`: the task succeeded)                | Refused, failed, worker stopped, or `--wait` timed out | —                                    | Cancelled while waiting | —         |
| `worker wait`                                                   | Every awaited task succeeded (`--any`: the first to settle) | A task failed, or the worker stopped                   | Invalid usage or an unknown task key | A task was cancelled    | Timed out |
| `worker task show`, `worker task update`                        | Printed, or the edit was saved                              | Anything else                                          | —                                    | —                       | —         |
| `worker cancel`                                                 | Cancelled, or the stop request was accepted                 | Anything else                                          | —                                    | —                       | —         |
| `worker harness clear-limit`                                    | The window was updated                                      | Anything else                                          | —                                    | —                       | —         |
| `worker runs show`, `worker runs logs`, `worker runs artifacts` | Printed                                                     | Unknown run, log, or artifact, or invalid arguments    | —                                    | —                       | —         |

With `worker wait --all` and several outcomes, a failure wins over a timeout, which wins over a cancellation; `errorCode` and `nextSteps` belong to the task that decided the exit code.
