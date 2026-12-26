---
title: "Agent Harness Configuration"
sidebarLabel: "Agent Harness"
description: "Use when choosing which AI agent CLI DevIntern Code runs, setting its model or reasoning effort, configuring failover across agents, or overriding the agent per task."
section: "Automation Reference"
order: 0.1
dateModified: 2026-12-25
---

# Agent Harness Configuration

The **harness** is the AI agent CLI that DevIntern Code runs to do the work. Set it in the repository's env file `~/.devintern/env/<repo>.env` (or the workspace `.env` for every repo):

```bash
AGENT_HARNESS=claude-code        # default
# AGENT_MODEL=sonnet             # optional, harness-specific model string
# AGENT_EFFORT=medium            # optional: low | medium | high
# AGENT_CLI_PATH=/custom/claude  # optional, only if the CLI isn't on PATH
```

Usually `AGENT_HARNESS` is all you need. DevIntern finds the harness's standard command on your `PATH`.

## Supported harnesses

| `AGENT_HARNESS`                | CLI binary     | Notes                                                                                                                        |
| ------------------------------ | -------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `claude-code` (alias `claude`) | `claude`       | Default                                                                                                                      |
| `codex`                        | `codex`        |                                                                                                                              |
| `opencode`                     | `opencode`     |                                                                                                                              |
| `cursor`                       | `cursor-agent` | Enable the CLI in Cursor's settings, or set `CURSOR_API_KEY`. `--max-turns` has no effect                                    |
| `grok`                         | `grok`         | Grok Build, from [x.ai/cli](https://x.ai/cli). Log in through the browser or set `XAI_API_KEY`. `--max-turns` has no effect  |
| `deepseek` (alias `dsh`)       | `dsh`          | Experimental: DeepSeek's official DeepSeek Harness. See [DeepSeek Harness](#deepseek-harness)                                |
| `reasonix`                     | `reasonix`     | `npm i -g reasonix`, then set `DEEPSEEK_API_KEY` or run `reasonix setup`. `--max-turns` has no effect                        |
| `antigravity` (alias `agy`)    | `agy`          | Replaces the retired Gemini CLI. Log in through the browser or set `ANTIGRAVITY_TOKEN` for CI. Models come from `agy models` |
| `muse` (alias `muse-code`)     | `muse`         | Requires Muse Code 1.4.9+. See [Muse Code](#muse-code)                                                                       |
| `cline`                        | `cline`        |                                                                                                                              |
| `goose`                        | `goose`        |                                                                                                                              |
| `kilo-code`                    | `kilo`         |                                                                                                                              |
| `kimi`                         | `kimi`         | Works with Kimi Code and the older `kimi-cli`                                                                                |
| `qwen`                         | `qwen`         | Set the model with `AGENT_MODEL` (for example `qwen3-coder-plus`) or in `~/.qwen/settings.json`                              |
| `pi`                           | `pi`           | `AGENT_EFFORT` takes effect only when a model is configured                                                                  |

`AGENT_HARNESS=gemini` still works but routes to Antigravity and prints a deprecation warning. DevIntern never starts the retired `gemini` binary.

`AGENT_HARNESS=deepseek` used to select Reasonix. It now selects the official DeepSeek Harness, so existing Reasonix setups must switch to `AGENT_HARNESS=reasonix`. DevIntern prints this hint when `dsh` is missing or a `*_CLI_PATH` still points at `reasonix`.

### Muse Code

Install Muse Code with `curl -fsSL https://dev.meta.ai/install.sh | sh` and check that `muse --version` reports 1.4.9 or newer. Sign in interactively the first time, or set `META_API_KEY` for workers and CI. The default model is `muse-spark-1.2`; to change it, set `AGENT_MODEL`/`MUSE_MODEL`. `--max-turns` maps to Muse's model-step limit.

DevIntern runs `muse exec` so that it never stops to ask a question. Muse's own sandbox stays on, and its network is opened because nobody is there to approve requests (any outer sandbox's domain allowlist still applies). DevIntern never trusts the workspace for you, so a project's `AGENTS.md`, skills, and hooks load only after you trust that checkout yourself. Don't trust checkouts from untrusted PRs or forks. On macOS under `nono`, Muse requires `META_API_KEY`. An exit code of `0` means the turn finished, not that the task or your tests passed. See Meta's [authentication](https://dev.meta.ai/docs/muse-code/auth) and [permissions](https://dev.meta.ai/docs/muse-code/permissions) docs.

### DeepSeek Harness

The `deepseek` harness runs DeepSeek's [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`). It is a developer preview, and upstream expects breaking changes. DevIntern was verified against `@deepseek-ai/dsh` 0.2.1-rc.2 and warns once when a different version is installed.

1. Install Node.js and the CLI: `npm i -g @deepseek-ai/dsh` (or point `DEEPSEEK_CLI_PATH` at a wrapper). An unrelated `dsh`, such as Debian's distributed shell, is refused.
2. Set `DEEPSEEK_API_KEY` in `~/.devintern/env/<repo>.env` or `$DSH_HOME/.env`. Headless mode ignores credentials saved by the dsh GUI; to reuse them, see the [headless bundle docs](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/bundle/headless#credentials).
3. Set `AGENT_HARNESS=deepseek`.

| Setting               | Behavior                                                                                                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model and effort      | Set in the dsh profile (`agent-default-model` in `$DSH_HOME/profiles/headless/cordis.patch.yml`; default `deepseek-flash`). `AGENT_MODEL` and `AGENT_EFFORT` are ignored with a warning                                                           |
| `--max-turns`         | No headless equivalent. A non-default value prints a warning                                                                                                                                                                                      |
| `DSH_PERMISSION_MODE` | Unattended runs default to `danger-full-access`, because headless dsh can't answer approval prompts. Set `workspace-write` to keep dsh's own sandbox; work that needs escalation is then rejected                                                 |
| `DSH_HOME`            | Honored from the environment or `~/.devintern/env/<repo>.env`. Under nono, only a `~/.dsh*` directory or one inside the workspace is granted; set `DEVINTERN_SANDBOX_ALLOW_CUSTOM_DSH_HOME=1` in the launch environment to trust another location |

## CLI path

Set `AGENT_CLI_PATH` only when the CLI isn't on your `PATH` or has a non-standard name. It accepts a bare command or a full path. Don't commit an absolute path to a shared `.env`, because paths differ between machines. If the command can't be found, DevIntern exits at startup with an error.

To pin a specific harness, use `<HARNESS>_CLI_PATH`: the harness id in upper case, with dashes turned into underscores. Examples are `CLAUDE_CODE_CLI_PATH` (legacy name: `CLAUDE_CLI_PATH`), `CODEX_CLI_PATH`, `OPENCODE_CLI_PATH`, `GROK_CLI_PATH`, `MUSE_CLI_PATH`, `DEEPSEEK_CLI_PATH`, `REASONIX_CLI_PATH`, `KILO_CODE_CLI_PATH`, `ANTIGRAVITY_CLI_PATH`, and `AGY_CLI_PATH` (`GEMINI_CLI_PATH` is legacy). Under a sandbox, point this at the real binary rather than a mise shim; see [Pinning the agent CLI](./sandboxing.md#pinning-the-agent-cli).

## Models

`AGENT_MODEL` is passed to every agent run. Its format depends on the harness, for example a Claude Code alias such as `sonnet`, an OpenAI model ID for Codex, or a slug from `agy models`. Harnesses that have no model flag ignore it.

DevIntern picks the model for each run in this order:

1. `<HARNESS>_MODEL` (`CLAUDE_CODE_MODEL`, `CODEX_MODEL`, `OPENCODE_MODEL`, `GROK_MODEL`, …), if set.
2. `AGENT_MODEL`, which applies to a single harness or to the first entry of a chain.
3. Otherwise, the harness's own default.

A [model rule](#choose-the-model-by-predicted-size-and-traits) or a [per-task choice](#per-task-overrides) replaces this for a task.

### Choose the model by predicted size and traits

A worker can choose the model that implements a task from the size and traits its feasibility check predicted. Add rules to `workspace.toml`:

```toml
[[model_routing.rules]]
id = "sensitive"
traits = ["security"]
model = "opus"

[[model_routing.rules]]
id = "sonnet-trial"
size = ["small", "medium"]
split = { opus = 50, sonnet = 50 }
```

The first rule that matches decides. A rule matches when all of the matchers it sets match, and each matcher accepts any value in its list.

| Key       | Meaning                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `id`      | Required, unique name. Shown with the run                                                                                      |
| `size`    | Predicted size: `small` (up to 150 changed lines), `medium` (up to 900), `large`                                               |
| `traits`  | Predicted traits: `ux`, `security`, `docs`, `tests`                                                                            |
| `repos`   | Names of `[[repos]]` entries                                                                                                   |
| `model`   | The model to use. Set either this or `split`                                                                                   |
| `split`   | Models with weights, to divide tasks between them at random. Weights are whole numbers. Quote names with dots or slashes: `"provider/model" = 50` |
| `harness` | Agent the model names belong to. Default: the first entry of the workspace's `AGENT_HARNESS`                                   |

- A rule replaces `AGENT_MODEL` and `<HARNESS>_MODEL`. It does not apply to a task that names its own model or harness, in its [description](#per-task-overrides) or with [`worker task update`](./delegation-control.md).
- A rule never changes the agent. When a run is on another agent, for example after a failover, the rule is not applied and the log says so. Set `harness` on rules for a repository with [its own agent](#per-repository-harness).
- A task keeps its first choice in retries and later runs, even if you change the weights. It is chosen again only when the rule is gone or no longer lists that model.
- Without a prediction no rule matches. That covers tasks run with `--skip-clarity-check`, automations, and Sentry and Datadog fixes. Follow-up runs on a PR (CI fixes, review feedback, conflicts) and `devintern TASK-123` runs you start yourself don't use rules either.

The task log, `devintern worker runs show <id>`, and the run page name the rule that chose the model, for example `Model: sonnet (rule sonnet-trial, split)`.

**Comparing models.** Verification and auto-review use the implementation's model unless their step sets one, so in a split each model would judge its own work. Give both steps a fixed `model` in your [pipeline](./pipelines.md#choosing-the-agent-for-a-step), so that all tasks are judged alike. **Stats** shows [how the models of a split compare](./dashboard.md#compare-the-models-of-a-split).

## Reasoning effort

`AGENT_EFFORT=low|medium|high` controls how hard the agent thinks on each run. Any other value is an error. Leave it unset to keep the harness default.

Claude Code, Codex, Grok, Antigravity, Reasonix, Muse, Cline, OpenCode, and Kilo Code each map it to their own flag. Other harnesses ignore it and print a warning (the `deepseek` harness names its profile file instead). pi and OpenCode v2 build the effort into the model string, so on those it only takes effect when a model is configured.

## Failover across multiple harnesses

Give `AGENT_HARNESS` a comma-separated list in priority order, and the worker keeps running when one agent hits a usage limit:

```bash
AGENT_HARNESS=opencode,grok
OPENCODE_MODEL=opencode-go/deepseek-v4.1-flash
GROK_MODEL=grok-4.7
```

- At startup the worker checks each entry and skips any that are unknown, not installed, or unable to start under the configured sandbox. It then logs the resulting chain and each entry's model.
- When the agent CLI reports a usage limit as a structured error, the worker waits until the reset time right away. When the limit is only read from message text, the worker first skips that agent for 10 minutes, because the agent may only have been quoting it. The limit shows as unconfirmed during that time, and if the next run on that agent hits a limit too, the worker waits until the reset time. A clock time such as `resets 2am (Asia/Ho_Chi_Minh)` is read in the named timezone (or the worker's local time without one), and a time already past today means tomorrow. If the message has none, it waits 1 hour, doubling up to 24 hours on repeated limits. Meanwhile it retries the work on the next agent that has capacity, and returns to the first agent once that agent's limit resets.
- If every agent is limited, new work waits until the first limit resets. Failover state survives worker restarts.
- A task run that hits a limit keeps its work. See [When a task hits a usage limit](#when-a-task-hits-a-usage-limit).
- An agent that fails to start is skipped for 1 minute, doubling up to 30 minutes on repeated failures. While every agent is either limited or skipped, new work stays queued without using up its start attempts, until the first agent becomes usable again. The skip resets when the worker restarts.
- When Anthropic refuses the worker's network (Claude Code's `Request blocked before it reached Anthropic's API (HTTP 403)`), the job does not use up a retry. The work moves to the next agent in the chain, or waits, and a task run keeps its work as it does after a [usage limit](#when-a-task-hits-a-usage-limit). The blocked agent is tried again after 5 minutes, doubling up to 30, without a restart. Check the worker host's VPN, proxy or region; the run's failure reason and the worker log name this cause.
- If a limit is wrong (the quota came back early, or detection was mistaken), clear it without a restart with `devintern worker harness clear-limit <harness>`. Selection follows this priority again; a real limit is simply recorded again on the next run. See [Clear a harness usage limit](./delegation-control.md#clear-a-harness-usage-limit).
- Failover applies to every worker job: tracker tasks, PR reviews, `@mentions`, conflict resolution, automations, estimations, retries, and `devintern webhook serve`. Interactive `devintern TASK-123` runs always use the first entry.
- Run records show which harness ran each job. The webhook server's `/health` endpoint shows the active harness and any open limits.

### When a task hits a usage limit

If the agent had already finished when the limit message appeared (it wrote its complete summary, or its complete verification or review result), the run keeps that result and continues: commit, push, and the pull request need no agent. The agent is still marked as limited, and the run is deferred only if a later step needs an agent.

A task run stopped by a usage limit is recorded as deferred, not failed. Its uncommitted changes are committed to the task branch as a `wip(<taskKey>)` commit, which is not pushed and gets the normal implementation commit message when the task is delivered. The retry, on the next agent or after the reset, continues on the same branch:

- If the limit hit during implementation, the agent continues from the work already on the branch. With Claude Code and Codex, a retry on the same agent also continues the agent's own session, so it keeps what it had read and planned. When a Git hook rejected the WIP commit, the uncommitted work stays in its worktree, and a retry on the same agent continues in that worktree and resumes the session there, unless the worktree is marked for another reason (such as withheld secret-looking files), is on another branch or a detached HEAD, or another run is using it. If the session is gone, the task changed or got a new comment, or the worktree cannot be reused, the retry starts a new session.
- If implementation had finished (the limit hit in verification, a verification fix, or auto-review), the retry goes straight back to that step. A task whose description changed, or that got a new comment, in the meantime is implemented again.
- If the branch's pull request was merged or closed while the task waited, the retry starts on a new branch.

If the work cannot be committed (a Git hook rejects it, there are conflicts or secret-looking files, or you use `--no-auto-commit`), it stays uncommitted and the worker keeps the worktree. When secret-looking files are left uncommitted, the branch is not resumed: the retry starts on a new branch, and you finish or discard the old work by hand. This applies to tracker tickets, delegated tasks, and `devintern TASK-123` runs.

### Wait for the same agent instead

By default a task stopped by a usage limit moves to the next agent in the chain. If you would rather wait, for example because the fallback runs a weaker model, set `usage_limit_resume` in `workspace.toml`:

```toml
[defaults]
usage_limit_resume = "wait"
```

| Setting                           | Values                   | Default    | Where                                                                  |
| --------------------------------- | ------------------------ | ---------- | ---------------------------------------------------------------------- |
| `usage_limit_resume`              | `"failover"` or `"wait"` | `failover` | `[defaults]`, `[[repos]]` (overrides it), `[[teams]]` (overrides both) |
| `harness_quota_reserve_percent`   | `0`–`100`                | `10`       | `[defaults]`                                                           |

- With `wait`, a tracker or `worker add` task that hits a limit mid-run is pinned to the agent it was running on and resumes there once that agent's limit resets. `devintern worker queue`, `devintern worker status`, and the dashboard show it as `waiting for claude-code usage limit to reset at …`.
- Only the interrupted task waits. Tasks that have not started yet still run on the fallback agents, and so do PR reviews and automations.
- There is no cap on the wait, and waiting does not count toward a task's deferral limit. To stop waiting, clear the limit with `devintern worker harness clear-limit <harness>` or set the value back to `failover`. Both apply without a restart.
- The wait is only for the usage limit. If the agent cannot start when the task is retried (for example, it is logged out), the wait ends and the task follows the normal chain.
- If the agent is removed from `AGENT_HARNESS` while a task waits, the task runs on the current chain after the limit ends. A task with its own agent selected always waits for that agent, whatever this setting says.

### Stop starting runs near a quota limit

When a harness reports its remaining quota, DevIntern stops starting new runs on that harness once a quota window is within `harness_quota_reserve_percent` of its limit (default `10` percent; `0` disables this). New runs use the next harness in the chain; with `usage_limit_resume = "wait"`, tasks wait for that harness instead until its window resets. Runs already in progress are not interrupted. Stale snapshots (older than the window or past its reset time) are treated as unknown, and harnesses that do not report quota keep the normal behavior.

```toml
[defaults]
harness_quota_reserve_percent = 10
```

Only some harnesses expose quota usage today: Claude Code reports window utilization in its stream-json events, and Codex reports it in its session log. `devintern worker status` and the dashboard show the latest reported quota where known.

`AGENT_CLI_PATH` and `AGENT_MODEL` apply **only to the first entry**, because model IDs and paths are specific to each provider. Give each fallback its own `<HARNESS>_MODEL` and, if needed, `<HARNESS>_CLI_PATH`. Dashboard assistant chats and plan supervisor turns follow the same path rule, even when `[assistant]` or `[orchestrator]` picks their harness.

## Credentials for unattended workers

A worker that signs in to its agent interactively keeps working only as long as that login lasts. Claude Code's `claude` login has a fixed end date that renewing does not move; the CLI warns "this sign-in ends between <date> and <date>" and points to `claude setup-token` for unattended jobs. Without a long-lived credential, agent starts begin failing weeks after setup (see [The agent CLI fails to start](./worker-troubleshooting.md#the-agent-cli-fails-to-start)).

**Claude Code.** Run `claude setup-token` once, as the user the worker runs as. It prints a long-lived subscription token. Put it in the workspace `.env` as `CLAUDE_CODE_OAUTH_TOKEN`, then restart the worker:

```bash
# ~/.devintern/.env  (keep the file mode 0600)
CLAUDE_CODE_OAUTH_TOKEN=<token printed by claude setup-token>
```

```bash
devintern worker restart --when-idle
```

`ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` take precedence over `CLAUDE_CODE_OAUTH_TOKEN` when they are also set, so remove them if you want the subscription token used. Don't paste the token into chat, tickets, or command-line flags.

**Where to set it.**

| Location                                   | When it is read                                     |
| ------------------------------------------ | --------------------------------------------------- |
| `~/.devintern/.env`                        | At worker start; restart after changing it          |
| A repository's `env_file` or `[repos.env]` | For each task, so a change applies to the next task |
| A team's `env_file` or `[teams.env]`       | At worker start; restart after changing it          |

Use an `env_file` to give one repository or team its own account (a team's needs a worker restart, as listed under [Editing the config while running](./workspaces.md#editing-the-config-while-running)). See [Workspaces → Environment](./workspaces.md#environment) for the layering.

**Codex.** Codex uses either a ChatGPT login (`~/.codex/auth.json`, created by `codex login`) or an API key in `CODEX_API_KEY`. `OPENAI_API_KEY` alone does not sign Codex in. For a headless host, see [Cloud VM](./cloud-vm.md#2-sign-in-to-the-agent-on-a-headless-host).

**Other harnesses.** Each one's sign-in or key variable is in the [Supported harnesses](#supported-harnesses) table (for example `CURSOR_API_KEY`, `XAI_API_KEY`, `DEEPSEEK_API_KEY`, `ANTIGRAVITY_TOKEN`, `META_API_KEY`). Prefer the key variable over a browser login on a worker.

**Check which account the worker uses.** `devintern doctor` shows it, for example `claude-code account: subscription login (CLAUDE_CODE_OAUTH_TOKEN)`.

## Per-repository harness

To run one repository on a different agent than the rest of the worker, set `AGENT_HARNESS`, and optionally `AGENT_MODEL`, in its `[repos.env]` or `env_file`. A team's `env_file` or `[teams.env]` works the same way.

```toml
[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
  [repos.env]
  AGENT_HARNESS = "opencode"
  AGENT_MODEL = "opencode-go/deepseek-v4.1-flash"
```

- The value replaces the worker's chain for those runs. A list such as `opencode,claude-code` fails over within itself; when every entry is limited, the work waits and never moves to the worker's chain.
- If the first entry differs from the worker's, the workspace-level `AGENT_MODEL`, `AGENT_EFFORT`, and `AGENT_CLI_PATH` don't apply. Set them next to `AGENT_HARNESS`, or use `<HARNESS>_MODEL` and `<HARNESS>_CLI_PATH`.
- A harness chosen for one job (`worker task update --harness`, the dashboard's **New task** harness option, or a plan task's or automation's `harness`) still wins.
- `devintern worker doctor` lists these repositories and flags a harness that is unknown or not installed.

## Per-task overrides

A task description can choose the harness, model, and effort for that one task:

```markdown
## Execution preferences

Harness: codex
Model: gpt-5.2
Effort: high
```

Each line is optional. `Model:` is passed to the harness exactly as written. Setting only `Harness:` doesn't carry `AGENT_MODEL` over; that harness uses its `<HARNESS>_MODEL` or its default model. Invalid or conflicting values fail the task with an error message. For the full syntax, including the hidden-comment form and trackers that flatten headings, see [Per-task execution preferences](./usage.md#per-task-execution-preferences).

To verify or review with a different agent or model than the one that implements, set it on the pipeline step: see [Choosing the agent for a step](./pipelines.md#choosing-the-agent-for-a-step).

## Read-only analysis runs

The clarity check and story-point estimation never write to your repository. On harnesses with a read-only or plan mode (`claude-code`, `codex`, `cursor`, `grok`, `opencode`, `muse`), DevIntern uses that mode for these runs automatically. Other harnesses run them unrestricted. If a restricted run errors out, DevIntern retries it once in the normal mode.

To let analysis runs use extra tools, such as an MCP server during the clarity check, list them (comma-separated, using the harness's tool names):

```bash
AGENT_ANALYSIS_ALLOWED_TOOLS=mcp__notion,mcp__figma__get_design_context
```

This only applies to harnesses that support read-only mode. To give every worker run (implementation and analysis) extra MCP servers with a per-server tool allow-list, declare them once in `workspace.toml`: see [MCP Servers for Worker Runs](./worker-mcp-servers.md).

## Related settings

- Run timeouts, turn limits, and hook retries: [Execution limits](./advanced-settings.md#execution-limits)
- Confining the agent: [Sandboxing the Agent](./sandboxing.md)
- Checking that every harness in the chain can start: `devintern doctor` ([Readiness check](./advanced-settings.md#readiness-check))

A running `devintern worker` reads `.env` only at startup, so restart it after you change `AGENT_HARNESS`.
