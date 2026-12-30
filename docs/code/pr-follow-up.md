---
title: "PR Follow-up: Reviews, Conflicts, CI, and Auto-merge"
sidebarLabel: "PR Follow-up"
description: "Use when the worker should keep its pull requests moving: addressing review feedback, resolving merge conflicts, fixing CI, auto-merging safe PRs, and answering @mentions."
section: "Automation"
order: 2.2
dateModified: 2026-12-29
---

# PR Follow-up: Reviews, Conflicts, CI, and Auto-merge

After the [worker](./worker.md) opens a pull request, it keeps watching it. This page covers what it does with the PRs it created, and with teammates' PRs when you opt in. Everything works by polling; the [relay](./relay.md) only makes it faster. GitHub is fully supported; GitLab support is noted per feature. To pause new tickets while pull requests wait for review, set an [open pull request limit](./workspaces.md#open-pull-request-limit).

| Feature                                                       | Default | Setting                                 |
| ------------------------------------------------------------- | ------- | --------------------------------------- |
| [Address review feedback](#review-feedback-on-the-agents-prs) | on      | always on for the agent's PRs           |
| [Resolve merge conflicts](#merge-conflicts-on-the-agents-prs) | on      | `[workspace].conflict_resolution`       |
| [Sync teammates' PRs](#syncing-teammates-open-prs)            | off     | `[[repos]].sync_team_prs`               |
| [Auto-merge safe PRs](#auto-merging-safe-prs)                 | off     | `[workspace].auto_merge`                |
| [Auto-merge teammates' PRs](#auto-merging-teammates-prs)      | off     | `[[repos]].auto_merge_team_prs`         |
| [Fix failing CI](#ci-failures-on-the-agents-prs)              | off     | `[workspace].ci_failure_fix`            |
| [Respond to `@mentions`](#mention-the-bot-on-any-pr)          | on      | needs the relay or a customer-owned App |

All of these settings apply without a restart. A review-feedback run or resumed task run that rewrites its published `feature/` branch (for example when a reviewer asks for a rebase) replaces that branch with a force push, but only while it still points at the commit the run started from, so a concurrent push still blocks it. The auto-review loop also force-pushes with a lease after it amends. Other follow-up pushes are fast-forward only. See [Resuming and interrupted tasks](./delegation-runs.md#resuming-and-interrupted-tasks---resume).

## Review feedback on the agent's PRs

When someone requests changes or leaves new inline comments on a PR the worker created, the worker addresses the feedback automatically, before new task pickup. No mention is needed. On GitHub, comments in the PR conversation and reviews with only a body do need a [mention](#mention-the-bot-on-any-pr). Merged and closed PRs drop off the watch list within one poll. If a run fails after the agent opened a PR itself, the worker still labels and watches that PR. Only repositories listed in `workspace.toml` are watched: after you rename or transfer a repository, update its `[[repos]]` entry, or its open PRs are dropped from the watch list at the next startup.

### What the agent answers

Reviewers can ask questions as well as request changes. Every comment the agent handles gets a visible outcome:

| Outcome                    | What you see on the PR                                                  |
| -------------------------- | ----------------------------------------------------------------------- |
| Code changed               | 🎉 reaction on the comment (GitLab: an "Addressed this feedback" reply) |
| Question answered          | Reply with the answer                                                   |
| Suggestion declined        | Reply with the reason                                                   |
| More information is needed | Reply with the agent's question                                         |

Inline comments are answered in their thread; on GitHub, everything else is answered in one PR comment that quotes what it replies to. To follow up on one of the agent's PRs, reply in the thread. On other GitHub PRs, also mention the bot. Threads are never resolved for you. Bot reviewers get no text replies, and on [confidential tasks](./configuration.md#confidential-tasks) the reply only points to the worker's dashboard. For a run without reactions and replies, use `devintern address-review <pr-url> --no-reply`.

### Who can trigger and steer a follow-up

Only people with write access to the repository can start a follow-up run or supply feedback to one: GitHub `write`, `maintain`, or `admin`, and GitLab Developer or higher. Reviews and comments from anyone else (GitHub `read` or `triage`, GitLab Guest or Reporter) are ignored. The worker logs the author and the PR or MR, and posts no comment or reaction. Bot accounts are held to a stricter rule (see below).

- Feedback is filtered the same way when a run loads it: an outsider's review or comment never reaches the agent, even when a maintainer started the run. Write access is checked when the run starts, so an author whose access was removed no longer counts.
- If the permission check fails (for example a GitHub outage), nothing starts, the worker logs that access could not be checked, and the review is evaluated again on the next poll or webhook retry. A run that has already started and cannot verify an author fails and is retried, instead of continuing without that author's comments.
- **Bots.** Feedback from a GitHub App or other bot account is trusted only when it comes from the worker's own bot identity (including `GITHUB_BOT_ALIASES`) or from a login listed in `GITHUB_TRUSTED_BOTS` (comma-separated, for example `my-review-app[bot]`). Any other bot is ignored and logged like an outsider, so installing an App on the repository does not let it steer the agent. Names are matched without the `[bot]` suffix, but only accounts whose login ends in `[bot]` are treated as bots; any other account goes through the normal write-access check.
- The threshold is not configurable.
- **Fork PRs.** The agent only pushes to branches of the repository it works on, so it does not run on a PR whose branch lives in a fork. It logs the reason and, for a request from someone with write access, comments once on the PR.

If you run a worker on a public repository, upgrade to a release with this check; on older versions, anyone able to review or comment on the agent's PRs could start a run.

## Merge conflicts on the agent's PRs

When one of the agent's PRs falls behind its base branch, the worker merges the base into the PR branch. If that conflicts, the agent resolves the conflicted files, checking for semantic breakage as well as conflict markers. The result is pushed as a normal merge commit and a comment on the PR reports what happened. If a resolved file still has conflict markers, nothing is pushed and the attempt counts as failed. If the merge changes a lockfile, dependencies are reinstalled before hooks and the push. Stacked PRs benefit most, since merging one PR often moves the next one's base.

The worker waits until the PR head has been quiet for a short period before acting, and retries failed attempts with backoff. New commits on the PR start a fresh attempt. To resolve one PR on demand at any time:

```bash
devintern resolve-conflicts <pr-url>
```

Run from a checkout of a workspace repository, `resolve-conflicts` and `address-review` use the workspace and repo credentials and the worker's sign-in. In other checkouts they use that project's own settings and the shared sign-in in `~/.devintern/state/code/`.

On GitLab, conflict resolution supports `auto` mode and the manual command. `scheduled` mode does not process GitLab MRs yet; see [GitLab integration](./gitlab-integration.md).

### Choosing when conflicts are resolved

Each resolution is an agent run. `[workspace].conflict_resolution` controls when they happen:

| Value              | Behavior                                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| `"auto"` (default) | Resolve as soon as a conflict is detected.                                                          |
| `"scheduled"`      | Queue conflicts and resolve them in an off-peak window.                                             |
| `"disabled"`       | Do not watch for conflicts. PRs stay conflicted until resolved by hand or with `resolve-conflicts`. |

```toml
[workspace]
conflict_resolution = "scheduled"
conflict_resolution_cron = "0 3 * * *"   # or conflict_resolution_interval = "1d"
```

In scheduled mode, set exactly one of `conflict_resolution_cron` (worker host timezone) or `conflict_resolution_interval`. The window stays open for `WORKER_RESOLVE_WINDOW_GRACE_MINUTES` (default 60), and longer while a chain of sibling PRs is still being resolved. A window missed while the worker was down runs after restart. PRs that were merged or stopped conflicting before the window are skipped without an agent run. Review feedback is never delayed.

The tradeoff: between windows a conflicted PR cannot be merged, so keep `auto` if your team relies on instant rebases. The setting is workspace-wide.

### Choosing the agent for conflict resolution

Conflict resolution is usually mechanical, so it can run on a cheaper model:

```toml
[workspace]
conflict_resolution_model = "sonnet"     # primary harness; failover still applies
# conflict_resolution_harness = "codex"  # pin one agent (opts out of failover)
# conflict_resolution_effort = "low"
```

These keys behave like an automation's [`harness`, `model`, and `effort`](./automations.md#choosing-the-agent-per-schedule). A pinned harness that hits its usage limit defers the resolution to later polls; after three deferrals in a row, the PR waits until its head or base moves, or until you run `resolve-conflicts` by hand. A manual `resolve-conflicts` run uses the normal environment.

### When a resolution keeps failing

After `WEBHOOK_MAX_RETRIES` failed attempts, the worker stops trying on that PR. It tries again in full once the PR's head changes. If the base branch moves on in the meantime, the worker makes one more attempt. It waits at least 3 hours after the last failure, then 6, then 12, and at most a day. A temporary failure therefore clears up within hours, while a conflict the agent cannot resolve costs about one run a day instead of one per merge. To retry right away, run `devintern resolve-conflicts <pr-url>`.

If `main` advances while a resolution is being pushed and the host still reports conflicts, the same run merges the new tip and tries again, up to three merge rounds. A base that keeps moving past that limit fails the run as an environment problem (`base-churn`); the worker retries on a later poll. If the base has not moved, the run fails right away instead of repeating the same resolution.

If a PR is closed or merged while its conflicts are being resolved, the worker stops the resolution without pushing. The run is recorded as cancelled and does not count as a failed attempt.

A worker crash or restart during a resolution counts as one failed attempt. After the worker comes back, the next attempt waits out the same backoff instead of starting immediately. If `WEBHOOK_MAX_RETRIES` attempts in a row end because the worker exited, the PR's automatic retries stop, the run records `conflict resolution keeps getting cut off by worker restarts`, and the dashboard raises a notification. Retries resume when the base branch moves (after the revival cooldown) or when you run `resolve-conflicts` by hand.

### Tuning

| Variable                         | Default | Description                                                      |
| -------------------------------- | ------- | ---------------------------------------------------------------- |
| `WEBHOOK_MAX_RETRIES`            | `3`     | Attempts per conflict before the worker stops trying (see above) |
| `WORKER_BASE_SYNC_QUIET_SECONDS` | `30`    | How long the PR head must stay unchanged before the worker acts  |
| `WORKER_RESOLVE_TIMEOUT_SECONDS` | `1800`  | Time limit per resolution run; `0` disables                      |

## Syncing teammates' open PRs

Base sync can also cover teammates' open PRs in a repository. Opt in per repo:

```toml
[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
sync_team_prs = true
```

Eligible PRs are open, not drafts, from a branch in the same repository (not a fork), and by an author GitHub lists as owner, member, collaborator, or maintainer. They get the same conflict handling as the agent's own PRs, including `conflict_resolution` mode and windows (`disabled` turns this off too). Review feedback on teammates' PRs is never addressed. Only the first 100 open PRs per repo are considered.

Because this hands teammates' code to the agent, each opted-in repo must set an explicit sandbox in its environment: `AGENT_SANDBOX=native`, `nono`, `docker`, or `container`. Unset, `none`, and `auto` are refused at startup and on reload. `sync_team_prs` is GitHub-only.

## Auto-merging safe PRs

Set `auto_merge = true` to have the worker merge its own PRs once they are green and safe, so small docs fixes do not wait in a review queue; [teammates' PRs](#auto-merging-teammates-prs) can opt in too. It is off by default and GitHub-only. The [advisor](./advisor.md#worker-features) suggests turning it on when your workspace's history supports it.

The dashboard's [Workspace page](./dashboard.md) shows the rules in effect: which paths always wait for a person, which merge without a review, and what each repository overrides.

```toml
[workspace]
auto_merge = true
auto_merge_safe_paths = ["**/*.md", "docs/**", "packages/*/tests/e2e/**"]
auto_merge_deny_paths = ["**/migrations/**", "**/package.json", "bun.lock"]
auto_merge_review_paths = ["**/AGENTS.md", "**/CLAUDE.md", "**/skills/**"]  # always reviewed
auto_merge_review = true                         # agent reviews PRs outside the safe paths
auto_merge_method = "squash"                     # merge | squash | rebase
auto_merge_review_label = "needs-human-review"   # label for PRs left open; "" disables
auto_merge_merged_label = "auto-merged"          # label for PRs it merged; "" disables
auto_merge_require_checks = false               # true: code PRs also need a passing CI check
auto_merge_policy = "standard"                   # strict (default) | standard | relaxed | custom
auto_merge_recheck_on_push = false               # true: agent-review again after every new commit
# auto_merge_model = "sonnet"                    # also auto_merge_harness / auto_merge_effort

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"
auto_merge_safe_paths = ["e2e/**"]               # replaces the workspace list for this repo
auto_merge_review_instructions = "Changes under billing/ always need a human."
```

Each PR passes these gates in order. Any "no" leaves it open for a human:

1. **Ready.** Open, not a draft, not from a fork, no conflicts, and no outstanding "changes requested" review. Branch protection still applies. The head commit must be unchanged for 5 minutes (`WORKER_AUTO_MERGE_QUIET_SECONDS`). CI on the head commit (check runs and commit statuses) must have no failing check (`failure`, `error`, `timed_out`, `cancelled`, `action_required`), and no pending check. `skipped` and `neutral` checks never block. A commit with no checks at all passes, so a repository without CI merges on the remaining gates; with `auto_merge_require_checks = true`, a code PR also needs at least one `success` (see [CI checks](#ci-checks)).
2. **Deny paths.** A changed file matching `auto_merge_deny_paths` or a built-in deny path (`.github/**`, `**/CODEOWNERS`) blocks the merge.
3. **Safe paths.** If every changed file matches `auto_merge_safe_paths` and none matches `auto_merge_review_paths`, the PR merges with no agent run.
4. **Agent review.** Otherwise, with `auto_merge_review = true` (the default), the agent reviews the diff and the PR merges only on an explicit "safe" verdict. With `auto_merge_review = false`, the PR stays open.

Globs are repo-relative; `docs/` means `docs/**`. A rename counts both paths. Per-repo `auto_merge_safe_paths`, `auto_merge_deny_paths`, `auto_merge_review_paths`, `auto_merge_require_checks`, `auto_merge_policy`, `auto_merge_rules` / `auto_merge_rules_file`, and `auto_merge_review_instructions` replace the workspace values. The merge is pinned to the commit that passed the gates.

By default (`auto_merge_recheck_on_push = false`) the agent review runs once per PR. When it leaves a PR open, new commits, for example from review fixes or conflict resolution, do not start another review, so the merge-safety review does not spend tokens on every update. Changing the auto-merge policy (safe paths, deny paths, review paths, `auto_merge_review`, `auto_merge_require_checks`, `auto_merge_policy`, the custom rules, or `auto_merge_review_instructions`) checks it again. A PR left open without an agent run (a deny path, a size limit, or review disabled) is checked again after new commits, since that check is free. Set `auto_merge_recheck_on_push = true` to review again after every new commit.

When the PR came from a task a person wrote (a tracker ticket picked up by your task query, or an ad-hoc task you enqueued yourself with no agent run behind it), the merge-safety review also sees that task's title and description, and a default change the task explicitly asks for is not by itself held for review. Every other condition, such as credentials, sandbox or agent permissions, deletions, or the auto-merge code itself, still applies, and tasks created by agents or automations are reviewed as before. The status comment then says "Reviewed with the operator's task" and names the task key.

### CI checks

A PR with a failing check stays open with the label, and its status comment names the failing check. A PR whose checks are still running gets a status comment saying so, but no label, because it usually merges on its own once they pass. If the checks then pass but branch protection still blocks the merge (for example, a required approval), the status comment changes to say it is waiting for GitHub, and the label is removed. The same reason shows on the dashboard's **Auto-merge** entry and in `devintern auto-merge <pr-url> --dry-run`. If the check status cannot be read, the PR is not merged and the check is retried like any other failure; the status comment says so if the last retry fails too. On the dashboard's run list, a PR waiting on failing or missing CI counts as escalated (handed to a human) until it merges; a PR waiting on running checks does not.

A repository without CI merges code PRs on the remaining gates (deny paths and the agent review). To make code PRs wait until CI reports at least one passing check, which also guards against CI that registers its checks late, turn on `auto_merge_require_checks`:

```toml
[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"
auto_merge_require_checks = true   # default false; also settable in [workspace]
```

With it on, a code PR with no passing check stays open with `auto_merge_review_label`, and its status comment says "No CI checks reported for this commit; auto-merge needs at least one passing check." The worker keeps checking the same commit, up to once an hour while nothing changes, and merges once a check passes. Safe-path-only PRs never need a passing check.

### Review paths

Use `auto_merge_review_paths` for files that should always get the agent review but should not block a PR the way a deny path does. A matching file never counts as safe, even when it also matches a safe path, so a PR that only edits `AGENTS.md` is reviewed instead of merging unreviewed. A feature PR that also updates `AGENTS.md` or a skill to describe the change can still merge on a "safe" verdict. Deny paths still win over review paths.

If you put agent instructions on the deny list so Markdown safe paths would not merge them unreviewed, move them to review paths:

```toml
[workspace]
auto_merge_safe_paths = ["**/*.md", "docs/**"]
auto_merge_deny_paths = ["**/migrations/**"]                                  # was also AGENTS.md, CLAUDE.md, skills
auto_merge_review_paths = ["**/AGENTS.md", "**/CLAUDE.md", "**/skills/**"]
```

The agent is told which changed files matched a review path, and the status comment of a PR left open names them.

### Review policy

`auto_merge_policy` picks the rubric the agent review in gate 4 judges PRs by. Whatever the policy, the review never merges a PR it is unsure about, a change it cannot read in full (truncated, generated, or binary), or a PR whose text tells it to approve. A diff over 150,000 characters is too large to include in the prompt, so the agent pages through it from the PR checkout with `git diff`. That review is a longer, costlier agent run. Diffs over 400,000 characters always stay open for a human. A large diff also stays open if the agent cannot read the whole change (for example, one very long generated or minified file), or if a changed file name contains anything other than letters, digits, and `. _ / @ + = , : -` (this includes spaces and non-ASCII names) or has a path segment that starts with `-`.

| Policy             | Leaves open for a human                                                                                                                                                                                                                                                                                                                             | Use when                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `strict` (default) | Any runtime behavior change, security surface, irreversible effect, or weakened test or check. In practice only docs, tests, and provably behavior-preserving refactors merge.                                                                                                                                                                      | You are starting out, or every behavior change should get a human look.                                 |
| `standard`         | Changes to auto-merge itself; CI, build, release, version bumps, and published manifest fields; weakened tests or checks; auth, credentials, redaction, webhook signatures, fail-open changes; sandbox or agent permissions; destructive data changes; default flips without opt-in; new or major-upgraded dependencies; untested behavior changes. | Tested feature and bug-fix PRs should merge, but risky categories need a human.                         |
| `relaxed`          | Changes to auto-merge itself; CI, release, and publishing; weakened tests; auth, credentials, fail-open changes; sandbox or agent permissions; deleting data the PR did not create; behavior changes with no test covering them.                                                                                                                    | A well-tested repo where dependency upgrades, migrations, and documented default changes may merge too. |
| `custom`           | Whatever your own rules say (`auto_merge_rules` or `auto_merge_rules_file`).                                                                                                                                                                                                                                                                        | None of the presets fits your repository.                                                               |

| Setting                          | Default  | What it does                                                                                                                                                                                                                                |
| -------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auto_merge_require_checks`      | `false`  | Code PRs need at least one passing CI check on the head commit, so a commit with no checks waits. Failing or pending checks block either way. See [CI checks](#ci-checks).                                                                  |
| `auto_merge_review_paths`        | none     | Globs that always go to the agent review, even when they also match a safe path. See [Review paths](#review-paths).                                                                                                                         |
| `auto_merge_policy`              | `strict` | `strict`, `standard`, `relaxed`, or `custom`.                                                                                                                                                                                               |
| `auto_merge_rules`               | none     | The rubric for `custom`, inline. Up to 20,000 characters.                                                                                                                                                                                   |
| `auto_merge_rules_file`          | none     | The rubric for `custom`, in a file. Relative paths are taken from the workspace home (`~/.devintern`); `~` is expanded. The file is read on every review, so edits apply right away and re-check PRs it left open. Up to 20,000 characters. |
| `auto_merge_review_instructions` | none     | Extra rules added after the rubric for any policy, including `custom`, for example paths that always need a human. They can only make the review stricter. Set `""` in a `[[repos]]` entry to drop the workspace text for that repo.        |

`custom` needs exactly one of `auto_merge_rules` and `auto_merge_rules_file`, and those keys are rejected under any other policy. A `[[repos]]` entry that sets either key replaces the workspace's rules for that repo. Rules come only from `workspace.toml` or the file it names, never from the repository being reviewed. If the rules file is missing, empty, unreadable, or too long, the review does not run: the PR stays open, and the status comment names the problem.

```toml
[workspace]
auto_merge_policy = "custom"
auto_merge_rules_file = "merge-rules.md"   # ~/.devintern/merge-rules.md
```

```markdown
Answer "safe": false for any change to billing/, payments/, or database migrations.
Tested changes elsewhere may merge. Documentation and test-only changes are safe.
```

Changing the policy, the rules, the instructions, or the review paths re-checks PRs that were left open. A PR an earlier version left open for a diff over 150,000 characters is re-checked when new commits are pushed to it (that hold ran no agent review). All of these keys apply on reload, without a restart.

The worker explains each decision in one status comment on the PR, edited in place (an agent hold names the policy it ran under, such as `standard` or `custom: merge-rules.md`), labels PRs left open with `auto_merge_review_label`, and labels PRs it merges with `auto_merge_merged_label` (default `auto-merged`), so you can filter for them, for example with `label:auto-merged` in GitHub search. If the agent is usage-limited, the check waits for the quota to reset, and that wait does not count as a failed attempt. A check that fails (for example, the agent returns no verdict) is retried after 5 and then 10 minutes. After the third failure on the same commit, the status comment says the check kept failing, and the PR waits for new commits or a policy change. A failed check does not count as the PR's one agent review. The dashboard's **Automations** page lists an **Auto-merge** entry; its **Run now** checks every open PR immediately, except commits and PRs that already have a decision under the current policy.

### Auto-merging teammates' PRs

Auto-merge can also cover teammates' open PRs in a repository. With `[workspace].auto_merge = true`, opt in per repo:

```toml
[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
auto_merge_team_prs = true
```

Eligible PRs are the same as for [syncing teammates' PRs](#syncing-teammates-open-prs): open, not drafts, from a branch in the same repository, and by an owner, member, collaborator, or maintainer. Only PRs into the repository's default branch are merged; PRs into release or feature branches are skipped. They pass the same gates, policy, status comment, and label as the agent's own PRs, so only PRs your policy calls safe merge. To make teammates' PRs still get a human review, require approving reviews in the default branch's protection rules: the worker then waits until GitHub reports the required approvals, even if its credential is an admin that could bypass them. With no review rule on the branch, an approval is not required. Only the first 100 open PRs per repo are considered. While `auto_merge_review` is on, the agent reviews teammates' code, so each opted-in repo must set an explicit sandbox, as for [syncing teammates' PRs](#syncing-teammates-open-prs): `AGENT_SANDBOX=native`, `nono`, `docker`, or `container`. Unset, `none`, and `auto` are refused at startup and on reload. `auto_merge_team_prs` is GitHub-only and applies on reload.

The GitHub credential needs the auto-merge permissions listed under [GitHub authentication](./configuration.md#github-authentication), including read access to `Commit statuses` (and `Checks` for a GitHub App). To test the gates on one PR without merging:

```bash
devintern auto-merge <pr-url> --safe-path '**/*.md' --dry-run
```

Other flags: `--deny-path` and `--review-path` (repeatable), `--no-review`, `--require-checks`, `--require-approval`, `--method`, `--policy <strict|standard|relaxed|custom>`, `--rules=<text>`, `--rules-file <path>`, `--review-instructions=<text>`, `--review-label <name>`, `--no-review-label`, `--merged-label <name>` (default `auto-merged`), `--no-merged-label`.

## CI failures on the agent's PRs

Set `[workspace].ci_failure_fix = true` to have the agent repair failing CI on the PRs the worker created. It is off by default because each repair spends tokens and may push a commit.

The worker watches GitHub Actions workflow runs and commit statuses while each PR is open. Failed and timed-out runs trigger a repair; the worker waits for pending workflows first. Each failure gets up to `CI_FIX_MAX_ATTEMPTS` repair attempts (default 3), then the worker comments on the PR and waits for a human push or a green run. A worker crash or restart during a repair counts as one failed attempt, so a restart loop reaches that comment instead of retrying at every restart. A repair skipped because the PR head moved before it started (for example, a conflict resolution pushed a merge commit while the repair waited) does not count as an attempt; the worker checks the new head instead. For GitLab code hosts, the same setting watches pipelines and required jobs on the worker's MRs; `allow_failure`, manual, skipped, and canceled jobs are ignored.

When the agent concludes that no code change is right, the worker does not ask it again about the same result. On GitHub Actions it re-runs the failed jobs instead, once per commit. If they pass, nothing more happens. If they fail again, the agent gets one more repair attempt within the same limit and is told that the re-run failed too. If that also changes nothing, or a re-run is not possible, the worker comments on the PR with the agent's explanation and waits for a new commit or a green run. Re-runs are not available for CI that only reports commit statuses, or for GitLab.

When a GitHub Actions check fails on the base branch for the same reason, the worker does not repair it in each PR: it waits without using an attempt, then merges the fixed base into the PR to get a new CI result. If the base is still failing after 6 hours, it comments on the PR and leaves it to you.

If the base branch is still running that check, the repair waits for its result for up to 15 minutes. The worker repairs the PR as usual when the base passes, when the PR has a failure of its own, or when it cannot read or compare the two results. With `conflict_resolution = "disabled"` it does not merge the base, so it repairs the PR once the base passes. GitLab MRs are always repaired without this check.

When GitHub never started the failed jobs (for example, because of a failed payment or a spending limit), the worker does not start a repair or use an attempt. It comments once per commit, with GitHub's reason when the credential can read it (optional **Checks: Read** permission); fix the cause and re-run the checks.

A fine-grained token (or a customer-owned App) needs **Actions: Read** and **Commit statuses: Read** in addition to the normal PR and contents permissions. **Actions: Write** is optional and only used to re-run failed jobs; without it, the worker hands such PRs to you right away. If you add these permissions to an existing GitHub App installation, re-approve the installation. CI providers that only publish check runs are not watched unless they also publish a commit status. A missing or rejected credential is logged once per hour per repository, and repair resumes once access works again.

## Mention the bot on any PR

Teammates can direct the agent on any PR, including PRs a person opened, by mentioning the bot, for example `@devintern-ai add a test for the empty case`. In the standard setup the worker recognizes `@devintern-ai` through the relay and the central App; without the relay, configure a [customer-owned App](./configuration.md#advanced-customer-owned-github-app).

The mention itself is the instruction: the agent works on what the comment asks, together with any open `changes_requested` review on the PR, then pushes to the PR branch and adds a 🎉 reaction to the comments it changed code for. You can also just ask, for example `@devintern-ai why is this cached?`: the agent [replies with the answer](#what-the-agent-answers) and pushes nothing. A mention works in a PR conversation comment, an inline review comment, or the body of a submitted review (for example `gh pr review --comment`). A review that does not mention the bot is not acted on, except for [feedback on the agent's own PRs](#review-feedback-on-the-agents-prs).

- Only users with write, maintain, or admin access can direct the agent.
- Comments posted by the bot or by the worker itself are never acted on.
- Each mention is handled once, even when both the relay and polling see it.
- Fork PRs are not run. On a fork PR that does not allow maintainer edits, the bot explains this once, and only to a user with write access.
- A mention on a merged or closed PR starts no run; the bot replies once on the PR and asks you to open a new PR or file a ticket instead.
- Mentions posted before the worker first started are ignored.
- A mention that fails is retried up to `WORKER_FEEDBACK_MAX_ATTEMPTS` times (default 3). Mentions interrupted by shutdown or usage limits are retried without counting as an attempt.
