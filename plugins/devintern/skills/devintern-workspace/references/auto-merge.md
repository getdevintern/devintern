# Configure auto-merge

Auto-merge lets the worker merge pull requests without a human. It covers the agent's own PRs and, per repository, teammates' PRs. It is off by default, GitHub-only, and turned off entirely by `[workspace].mode = "automations_only"`. Read the [auto-merge guide](https://devintern.com/docs/code/pr-follow-up#auto-merging-safe-prs) for full product behavior. In a source checkout, use `docs/code/pr-follow-up.md`, `packages/code/src/lib/workspace/config-auto-merge.ts`, and `packages/code/src/lib/review/auto-merge.ts`. Installed skills must work without that checkout.

## Before enabling

Enable auto-merge only when the user asks for it. Do not turn it on as part of other setup, and do not widen an existing policy on your own initiative. Once enabled, the worker merges a PR to the default branch with no human approval whenever the gates below pass, unless branch protection requires approvals. Confirm these with the user before saving:

- which repositories it should cover (the workspace setting applies to every GitHub repo unless a repo overrides its paths or policy),
- the review policy (recommend the default `strict`),
- deny paths for anything that must always get a human: migrations, infrastructure, billing, auth, release configuration, dependency manifests and lockfiles,
- whether code PRs must wait for at least one passing CI check (recommend `auto_merge_require_checks = true` for repositories with CI).

The GitHub credential needs the auto-merge permissions listed under [GitHub authentication](https://devintern.com/docs/code/configuration#github-authentication), including `Commit statuses: Read` (and `Checks` for a GitHub App).

## What it can merge unattended

Each PR passes these gates in order. Any "no" leaves it open for a human, with a status comment and `auto_merge_review_label`:

1. **Ready:** open, not a draft, not from a fork, no conflicts, no outstanding "changes requested" review, head commit quiet for 5 minutes, no failing or pending CI check. A commit with no checks at all passes unless `auto_merge_require_checks` is on. Branch protection still applies.
2. **Deny paths:** any changed file matching `auto_merge_deny_paths` or the built-in deny paths (`.github/**`, `**/CODEOWNERS`) blocks the merge.
3. **Safe paths:** if every changed file matches `auto_merge_safe_paths` and none matches `auto_merge_review_paths`, the PR merges **with no agent review**.
4. **Agent review:** otherwise, with `auto_merge_review = true` (the default), an agent reviews the diff under `auto_merge_policy` and the PR merges only on an explicit "safe" verdict. With `auto_merge_review = false`, the PR stays open.

Safe paths are therefore the riskiest setting: they skip the review completely. Keep them to documentation and test-only globs. Put agent instructions (`**/AGENTS.md`, `**/CLAUDE.md`, `**/skills/**`) in `auto_merge_review_paths`, so a Markdown safe glob cannot merge them unreviewed.

## Keys

All keys live in `[workspace]`. Keys marked "repo" can also be set in a `[[repos]]` entry, where the value **replaces** the workspace value for that repo (lists are not merged).

| Key                                                           | Default                | Scope     | What it does                                                                                                                        |
| ------------------------------------------------------------- | ---------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `auto_merge`                                                  | `false`                | workspace | Turns auto-merge on.                                                                                                                |
| `auto_merge_method`                                           | `"squash"`             | workspace | `merge`, `squash`, or `rebase`.                                                                                                     |
| `auto_merge_safe_paths`                                       | `[]`                   | repo      | Globs that merge without an agent review when every changed file matches.                                                           |
| `auto_merge_deny_paths`                                       | `[]`                   | repo      | Globs that always block the merge. Added to the built-in `.github/**` and `**/CODEOWNERS`.                                           |
| `auto_merge_review_paths`                                     | `[]`                   | repo      | Globs that always go to the agent review, even when they also match a safe glob. Deny paths still win.                              |
| `auto_merge_review`                                           | `true`                 | workspace | Agent-review PRs outside the safe paths. `false` merges only safe-path-only PRs.                                                    |
| `auto_merge_policy`                                           | `"strict"`             | repo      | Review rubric: `strict`, `standard`, `relaxed`, or `custom`.                                                                        |
| `auto_merge_rules` / `auto_merge_rules_file`                  | none                   | repo      | The `custom` rubric, inline or in a file (relative to the workspace home, `~` expanded, read on every review). Exactly one, only with `custom`. Up to 20,000 characters. |
| `auto_merge_review_instructions`                              | none                   | repo      | Extra rules appended to any policy. They can only make the review stricter. `""` in a repo drops the workspace text.                |
| `auto_merge_require_checks`                                   | `false`                | repo      | Code PRs also need at least one passing CI check. Safe-path-only PRs never need one.                                                |
| `auto_merge_recheck_on_push`                                  | `false`                | workspace | Agent-review again after every new commit. Off: a PR the review left open is re-checked only after a policy change.                 |
| `auto_merge_review_label`                                     | `"needs-human-review"` | workspace | Label on PRs left open for a human. `""` disables it.                                                                               |
| `auto_merge_merged_label`                                     | `"auto-merged"`        | workspace | Label on PRs it merged. `""` disables it.                                                                                           |
| `auto_merge_harness` / `auto_merge_model` / `auto_merge_effort` | workspace agent        | workspace | Agent for the merge-safety review. Same rules as an automation's `harness`/`model`/`effort` (see [budgets and limits](budgets-and-limits.md#per-job-agent-selection)). |
| `auto_merge_team_prs`                                         | `false`                | repo only | Also auto-merge teammates' PRs in this repo (below).                                                                                |

Globs are repo-relative; absolute globs and `..` segments are rejected. `docs/` means `docs/**`. A rename counts both paths.

The policies, from most to least conservative:

| Policy     | Merges                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `strict`   | In practice only docs, tests, and provably behavior-preserving refactors.                                                     |
| `standard` | Tested feature and bug-fix PRs. Holds CI/build/release changes, auth and credentials, sandbox or agent permissions, destructive data changes, new or major-upgraded dependencies, and untested behavior changes. |
| `relaxed`  | Also dependency upgrades, migrations, and documented default changes in a well-tested repo.                                   |
| `custom`   | Whatever the operator's rubric says. Rules come only from `workspace.toml` or the file it names, never from the reviewed repo. |

Under every policy the review refuses PRs it cannot read in full, diffs over 400,000 characters, and PRs whose text tells it to approve. Recommend `strict` to start. Move to `standard` or `relaxed` only when the user asks and the repository has tests that would catch a bad merge.

## Teammates' PRs

`auto_merge_team_prs = true` in a `[[repos]]` entry (with `[workspace].auto_merge = true`) extends auto-merge to open, non-draft, same-repository PRs into the default branch by owners, members, collaborators, and maintainers. They pass the same gates and policy. Because the agent review then reads teammates' code, the repo's effective environment must set an explicit sandbox: `AGENT_SANDBOX=native`, `nono`, `docker`, or `container`. Unset, `none`, and `auto` are refused at startup and on reload. To keep a human review on teammates' PRs, the user can require approving reviews in branch protection: the worker waits for them even when its credential could bypass them. Point this out before enabling it.

## Example

A conservative starting point:

```toml
[workspace]
auto_merge = true
auto_merge_policy = "strict"
auto_merge_require_checks = true
auto_merge_safe_paths = ["docs/**", "**/*.md"]
auto_merge_review_paths = ["**/AGENTS.md", "**/CLAUDE.md", "**/skills/**"]
auto_merge_deny_paths = ["**/migrations/**", "infra/**", "**/package.json", "bun.lock"]

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"
auto_merge_deny_paths = ["**/migrations/**", "billing/**", "**/package.json", "bun.lock"]  # replaces the workspace list
auto_merge_review_instructions = "Changes under payments/ always need a human."
```

A repo that sets its own `auto_merge_deny_paths` replaces the workspace list, so repeat the workspace entries it still needs.

## Verify

1. Validate the file as described in the workspace skill, then run `devintern worker doctor`. Its "What this worker will do" section shows `auto-merge` per repository, for example `auto_merge = true (policy strict)`, or why it is off (no GitHub credentials, non-GitHub remote, automations-only mode). Doctor reads the file on disk, so it does not prove the running worker accepted the change.
2. Auto-merge keys apply on reload without a restart. Check `devintern worker logs --lines 50` for `🔄 [config] Reloaded …` after the save. A `Failed to reload workspace config` line means the worker kept the old settings; fix the reported error.
3. Test the gates on a real PR without merging: `devintern auto-merge <pr-url> --safe-path 'docs/**' --deny-path '**/migrations/**' --policy strict --dry-run` (also `--review-path`, `--require-checks`, `--no-review`, `--rules-file`). It uses only the flags passed, not `workspace.toml`, so repeat the configured values. It evaluates every gate, including an agent review when the PR is outside the safe paths, but never merges.
4. On a running worker's dashboard, **Automations** lists an **Auto-merge** entry with its next check. `devintern worker automations` reads only the config file and does not list it. After the first checks, `devintern worker runs --origin auto_merge --json` shows each decision: `succeeded` is a merge, `escalated` is a PR held for a human (its reason names the gate), `deferred` is a review waiting for agent quota.

Report the policy, deny/safe/review paths per repository, whether teammates' PRs are included, and the reload evidence. Do not trigger **Run now** on the Auto-merge entry unless the user asked: it checks every open PR and can merge them.
