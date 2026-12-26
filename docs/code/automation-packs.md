---
title: "Automation Packs"
sidebarLabel: "Automation Packs"
description: "Install ready-made recurring automations for your repositories, such as dependency security, CI fixes, flaky tests, docs drift, and review lessons, from the dashboard or with 'devintern automations add'."
section: "Automation"
order: 2.15
dateModified: 2026-12-26
---

# Automation Packs

An automation pack is a ready-made [recurring automation](./automations.md) for a common maintenance chore. Packs ship with `@getdevintern/code` and work on any repository: each prompt finds your package manager, CI, and documented checks itself, reads your contributor docs (AGENTS.md, CLAUDE.md, CONTRIBUTING.md) for constraints, and skips work that an open pull request already covers.

```bash
devintern automations list
devintern automations show dependency-security
devintern automations try dependency-security --repo web-app
devintern automations add dependency-security --repo web-app
```

`try` runs the pack once and shows you the diff and report without pushing or installing anything. See [Trying an automation first](./automations.md#trying-an-automation-first).

`add` writes the pack prompt to `~/.devintern/prompts/<id>.md` and appends one `[[automations]]` entry that points at it with `prompt_file`. A running worker picks it up without a restart.

## Add from the dashboard

Choose **Add automation** in the [dashboard](./dashboard.md):

- on **Overview**, under **Worth trying**, for packs that [fit one of your repositories](./advisor.md#opportunities)
- on **Automations**, while the workspace has no scheduled jobs, for every bundled pack

The dialog shows what the pack does, its full prompt, whether it opens pull requests, and anything it still needs, such as `gh` signed in on the worker host. Change the schedule there if you like; the next run time updates with it. Nothing is written until you confirm, and then the dialog links to the new automation.

**Try it once** in the same dialog runs the pack without adding it or opening a pull request, and links to the result. You can add the pack from there. See [Trying an automation first](./automations.md#trying-an-automation-first).

The automation gets the pack's name as its id, or the pack and repository name (`docs-drift-web-app`) when that id is taken. Adding needs [`admin` access](./dashboard-access.md). `devintern worker proposals list --all` shows who added what.

## Bundled packs

All packs open a pull request, and a run that finds nothing to do succeeds without one.

| Pack | Default schedule | What it does |
| --- | --- | --- |
| `ci-red-fixer` | daily 07:00 | When CI on the default branch is failing, fixes or reverts the cause. Reports infrastructure failures instead of changing code. |
| `dependency-security` | Mondays 08:00 | Applies every in-range vulnerability fix, plus at most one breaking upgrade for a high or critical advisory. |
| `dependency-freshness` | first Monday of the month, 08:00 | Upgrades up to five groups of direct dependencies within their major version. |
| `flaky-test-finder` | Saturdays 06:00 | Finds intermittent tests from the last 30 days of CI failures and stabilizes one, verified by repeated runs. |
| `slow-test-optimizer` | Sundays 09:00 | Measures test durations and speeds up one slow test without weakening it. |
| `docs-drift` | Wednesdays 07:00 | Corrects documentation that the last week of merged changes made false. Never changes code. |
| `review-lessons` | Thursdays 07:00 | Adds up to five lessons to your agent instructions (`AGENTS.md` or its equivalent), each backed by review feedback repeated across the last two weeks of pull requests. Never changes code. |

Schedules use the worker host's timezone. The CI-based packs read run history through `gh` (GitHub) or `glab` (GitLab), so install and sign in to the matching CLI on the worker host. `review-lessons` reads review comments the same way.

`review-lessons` counts only feedback from reviewers with write access to the repository, and it skips lessons that add undocumented commands, network calls, or secrets, or that loosen a check; it lists those in its report instead. Its pull requests edit the instruction files your coding agents follow. Keep those files under `CODEOWNERS` or on your auto-merge deny list so a human reviews every change to them.

The [advisor](./advisor.md#opportunities) suggests `dependency-security`, `docs-drift`, `ci-red-fixer`, `flaky-test-finder`, and `review-lessons` for the repositories whose files, CI runs, or reviews show a use for them.

## `add` options

| Option | Effect |
| --- | --- |
| `--repo <name>` | Target `[[repos]]` name. Required when the workspace has more than one worker repository; `manual_only` repos can't be targets. |
| `--id <id>` | Install under another automation id, for example to run the same pack on two repositories. |
| `--disabled` | Write `enabled = false` so the entry is validated but not scheduled. |
| `--workspace <path>` | Path to `workspace.toml`. Default `~/.devintern/workspace.toml`, or the `DEVINTERN_WORKSPACE_DIR` home. |

## Customizing an installed pack

The installed entry is an ordinary automation. Edit it in `workspace.toml` to change `cron` or add `harness`, `model`, and `effort` to [choose the agent](./automations.md#choosing-the-agent-per-schedule), and edit `~/.devintern/prompts/<id>.md` to tighten the prompt with project-specific commands.

```toml
# Installed from automation pack "dependency-security" (version 1). Added 2026-12-02T08:30:15Z. ...
[[automations]]
id = "dependency-security"
enabled = true
cron = "0 8 * * 1"
repo = "web-app"
open_pr = true
allow_no_changes = true
prompt_file = "prompts/dependency-security.md"
```

Keep the comment above the entry: the [advisor](./advisor.md#results-of-added-automations) reads the pack and the date from it to show what the automation has delivered.

Running `add` again for an unchanged entry does nothing. If the entry or its prompt file was edited, or a newer DevIntern release changed the pack (its version in the comment goes up), `add` refuses to overwrite it. It also never replaces an existing `prompts/<id>.md` with different content. Run `devintern automations show <pack>` to compare, then edit the entry by hand or install the new version under another `--id`. Packs installed before `prompt_file` existed keep their inline `prompt` and still count as unchanged.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `This workspace has multiple repositories` | Pass `--repo <name>` with one of the listed `[[repos]]` names. |
| `is manual_only` or `No repos configured for the worker` | The worker doesn't run automations on `manual_only` repos. Target a worker repo, or add one with `devintern worker add-repo` inside its checkout. |
| `already exists with different settings` | Pick another `--id`, or remove or edit the existing entry. |
| `Prompt file … already exists with different content` | Another automation or an earlier install uses `prompts/<id>.md`. Pick another `--id`, or move the file away. |
| `already has this pack` in the dashboard | The pack is installed for that repository, perhaps disabled or under another id. Open it on **Automations**, or edit its entry in `workspace.toml`. |
| Every run fails with a `gh` or `glab` error | Install and sign in to the CLI for your code host on the worker host. |
| `devintern doctor` reports the automation catalog as broken | Reinstall `@getdevintern/code`; the bundled catalog files are missing or damaged. |
