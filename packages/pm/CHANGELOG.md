# Changelog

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
