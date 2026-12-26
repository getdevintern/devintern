# Changelog

## [Unreleased]

### Deprecated

- `GITHUB_OWNER` for GitHub Issues projects. If `.devintern-pm/.env` sets a bare `GITHUB_REPO=my-app` plus `GITHUB_OWNER=acme`, replace both with `GITHUB_REPO=acme/my-app`. Support ends in DevIntern PM 0.13.0.

## [0.10.2] - 2026-12-22

Steadier harness failover on usage limits and the latest devpm engine.

### Fixed

- Usage limits are recognized per agent harness from the harness's own error events, so a limit message quoted in agent output no longer stops a draft or switches harnesses, and real limits are detected more reliably.
- Prompt files passed to agent harnesses are kept in a per-user private temporary directory instead of the shared one.
- Jira and Azure DevOps responses are checked when they arrive, so an unexpected response gives a clear error instead of a confusing failure later.

### Technical

- License key validation pins the Polar API version so a provider-side default change can't break license checks.

## [0.10.1] - 2026-12-15

Steadier Linear connections.

### Fixed

- Linear lookups retry transient network failures instead of failing; ticket creation is still sent once so it can't create duplicates.

## [0.10.0] - 2026-12-08

GitLab support, harness failover, effort control, safer credential reuse, and the latest devpm engine.

### Added

- GitLab Cloud and self-hosted GitLab as a task tracker (DEV-85).
- Configurable reasoning effort alongside the model (DEV-116).
- Muse Code (DEV-187) and the official DeepSeek Harness (experimental, DEV-188) as agent harnesses.
- Multi-entry `AGENT_HARNESS` chains fail over to the next harness on usage limits; picking a harness moves it to the front and keeps the others as fallbacks.
- Projects registered in the DevIntern Code workspace (`~/.devintern`) are detected, and their tracker credentials, including team credentials, are offered during setup.
- Drafted stories include an acceptance-criteria rubric, non-goals, and success metrics (DEV-139).
- Errors in the desktop app are reported to Sentry so failures can be found and fixed (DEV-113).

### Fixed

- Reused secrets no longer reach the app's window; they stay in the main process and fill blank fields on save.
- Settings are written atomically, so a concurrent read no longer drops keys such as the update snooze.
- Release-note sanitization works with DOMPurify 3.4 and later.
- Story creation tolerates agent replies that are not clean JSON (DEV-100).

### Technical

- Electron 43.8.1, DOMPurify 3.5.0, React 19.3.1, `electron-updater` 6.8.11, and other dependency updates.
