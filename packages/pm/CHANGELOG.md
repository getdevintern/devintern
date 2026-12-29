# Changelog

## [2.9.0] - 2026-12-29

Owner-only credential files, Kimi Code support, and more reliable agent runs.

### Added

- The `kimi` harness works with Kimi Code as well as the older `kimi-cli`. devpm detects which one is installed and passes the flags it accepts.
- `AGENT_CLI_PATH` can start with `~/`, `$HOME/`, or `${HOME}/`.

### Fixed

- `.devintern-pm/.env` is written readable only by you (0600) by `devpm init` and `devpm connect`, including when the file already exists with wider permissions. Windows keeps its default access.
- Raw agent output saved after a parse failure goes to an owner-only file in a private temporary folder. The error message shows the full path.
- An empty 403 response from Linear now explains that a proxy or firewall probably blocked the request, and which host to allow.
- Slow agent CLI starts no longer lead to wrong flags as easily: version detection waits up to 15 seconds instead of 5, and an unanswered check is repeated on the next run.
- When an agent run times out or stops on a usage limit, devpm waits for the agent and the processes it started to end, and kills them if they don't.

### Deprecated

- `GITHUB_OWNER` for GitHub Issues projects. If `.devintern-pm/.env` sets a bare `GITHUB_REPO=my-app` plus `GITHUB_OWNER=acme`, replace both with `GITHUB_REPO=acme/my-app`. devpm prints a warning with the exact replacement while your config still uses it, also in interactive mode. Support ends in devpm 2.11.0 (DEV-212).

## [2.8.0] - 2026-12-22

Label new tickets from the command line, and steadier harness failover on usage limits.

### Added

- `devpm --label <name>` applies existing tracker labels to the created ticket. Repeatable or comma-separated; on trackers with opaque label ids (such as Linear) a unique label name works too. If a label can't be applied, the ticket is still created, devpm warns, and exits with code 1.

### Fixed

- Usage limits are recognized per agent harness from the harness's own error events, so a limit message quoted in agent output or tool output no longer stops the run or triggers a failover, and real limits from Claude Code, Codex, OpenCode, Grok, Pi, Muse, and Antigravity are detected more reliably.
- Prompt files passed to agent harnesses are kept in a per-user private temporary directory instead of the shared one.
- Jira and Azure DevOps responses are checked when they arrive, so an unexpected response gives a clear error instead of a confusing failure later.

### Technical

- License key validation pins the Polar API version so a provider-side default change can't break license checks.

## [2.7.0] - 2026-12-15

Create tickets without an agent, a safer browser sign-in, and steadier license and Linear checks.

### Added

- `devpm --title "<title>" --description "<markdown>"` creates a ticket you already wrote, without running an AI agent. `--type`, `--epic`, and `--attach` still apply; `--attach` fails before creating anything on trackers that can't store attachments (GitHub, GitLab).
- `devpm login` prints a confirmation code; enter it if the sign-in page asks for one.

### Fixed

- Running `devpm --prompt` inside a sandboxed Claude Code run now explains that logging in will not help there and points to `devpm --title/--description` instead.
- `devpm login` finishes through a devintern.com hand-off, so signing in over SSH or on a headless machine no longer needs a tunnel or pasting the callback address.
- Email sign-in works again: it opens a devintern.com page to request the link instead of failing.
- Signed-in sessions are refreshed before they expire, and the license check in `devpm serve` retries once after an expired token instead of failing.
- An unreachable sign-in server is no longer treated as being signed out.
- Linear lookups retry transient network failures instead of failing the run; ticket creation is still sent once so it can't create duplicates.

## [2.6.0] - 2026-12-08

GitLab support, harness failover, new agent harnesses, effort control, and sturdier story drafting and setup.

### Added

- GitLab Cloud and self-hosted GitLab as a task tracker (`TASK_TRACKER=gitlab`, `GITLAB_TOKEN`, `GITLAB_PROJECT`, `GITLAB_BASE_URL`) (DEV-85).
- Configurable reasoning effort alongside the model for agent harnesses that support it (DEV-116).
- Muse Code (DEV-187) and the official DeepSeek Harness (experimental, DEV-188) as agent harnesses for drafting stories.
- Drafted stories include an acceptance-criteria rubric, non-goals, and success metrics (DEV-139).
- `AGENT_HARNESS` accepts a list: on a usage limit or a harness that is not signed in, devpm fails over to the next entry.
- `devpm init` reuses the tracker credentials DevIntern Code already has for the project in `~/.devintern`.
- Created tracker tickets are recorded in the parent run outputs.
- devpm honors `HTTPS_PROXY` under Node.js and explains network fetch failures.

### Fixed

- Story creation no longer fails with "Failed to parse story from agent output" when the agent's reply is not clean JSON (DEV-100).
- A clear message when the agent harness is not signed in, and more detail on agent errors.
- Drafts fail cleanly when the agent stops at its step limit.
- `devpm init --yes` writes migrated values to the settings instead of to comments.
- The setup wizard stops after a bounded number of invalid answers for a required field instead of re-prompting forever.
- A failed license check in `devpm serve` exits with code 1 instead of crashing.
- No DEP0205 deprecation warning on every run under Node.js 26.
- Release builds ignore `DEVINTERN_SKIP_LICENSE_CHECK` and `DEVINTERN_API_BASE`.

### Technical

- Help text lists GitLab and its settings.
- License metadata is the canonical FSL-1.1-ALv2 text with its SPDX id.
- Dependency updates: `@sentry/node` 10.78.0, `react` 19.3.1.
