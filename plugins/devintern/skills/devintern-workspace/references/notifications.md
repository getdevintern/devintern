# Configure notifications

Use `[notifications]` when the user wants the worker to tell them about work that needs attention (escalations, exhausted retries, broken automations, unhealthy sources) through desktop notifications, Slack, or a webhook. Nothing is delivered unless a channel table exists; the dashboard inbox works either way. User guide: [notifications](https://devintern.com/docs/code/notifications). In a source checkout, use `docs/code/notifications.md` and `packages/code/src/lib/notifications/delivery/config.ts`. Installed skills must work without that checkout.

## Keys

Top level, in `[notifications]`:

| Key             | Default                                                      | What it does                                                   |
| --------------- | ------------------------------------------------------------ | -------------------------------------------------------------- |
| `dashboard_url` | first `[dashboard].allowed_origins` entry, else `http://localhost:<dashboard_port>` | Base for links in messages. Set it when the dashboard is opened from another device. |
| `timezone`      | machine local time                                           | IANA timezone for `digest_time` and the weekly recap.          |

One table per channel: `[notifications.desktop]`, `[notifications.slack]`, `[notifications.webhook]`. A present table turns the channel on. Each accepts:

| Key                  | Default    | What it does                                                                                   |
| -------------------- | ---------- | ---------------------------------------------------------------------------------------------- |
| `enabled`            | `true`     | `false` turns the channel off without removing it.                                             |
| `min_severity`       | `"high"`   | `"normal"` also sends informational items (PRs opened or auto-merged).                         |
| `kinds`              | all        | Only these kinds.                                                                              |
| `exclude_kinds`      | none       | Never these kinds.                                                                             |
| `rate_limit_minutes` | `60`       | At most one message per cause per window. `0` turns the limit off.                             |
| `notify_resolved`    | `false`    | Also send a message when a delivered notification resolves.                                    |
| `digest_time`        | off        | `"HH:MM"`: send routine items as one daily digest instead of one by one.                       |
| `weekly_recap`       | `false`    | Monday summary of the last 7 days (totals only) at `digest_time`, else 09:00.                  |
| `url_env` (Slack)    | `"SLACK_WEBHOOK_URL"` | Name of the `.env` variable that holds the incoming webhook URL.                    |
| `url` / `url_env` (webhook) | `url_env = "DEVINTERN_NOTIFICATION_WEBHOOK_URL"` | Endpoint inline or from a `.env` variable.                       |
| `secret_env` (webhook) | none     | `.env` variable with an HMAC signing secret; requests then carry `X-DevIntern-Signature`.     |

Kinds: `escalated`, `retries_exhausted`, `automation_broke`, `work_spawned`, `pr_opened`, `pr_auto_merged`, `source_unhealthy`, `internal_error`, `harness_limit_cleared`, `plan_question`, `plan_blocked`, `plan_report`, `worker_access`. Unknown keys and kinds fail validation.

## Safety notes

- Keep webhook URLs and signing secrets in the workspace `.env` (owner-only), referenced by `url_env` and `secret_env`. Do not put a Slack URL inline; the parser rejects `url` for Slack. Use inline `url` for a webhook only when it contains no token.
- Messages leave the machine. They carry a title, short cause, repository, and dashboard link, with secrets redacted. Only add a channel the user asked for, to a destination they named.
- Desktop notifications need the worker to run in the user's desktop session; on a headless server, suggest Slack or a webhook.

## Example

```toml
[notifications]
timezone = "Europe/Berlin"

[notifications.slack]
url_env = "SLACK_WEBHOOK_URL"
digest_time = "09:00"
weekly_recap = true
```

with `SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...` in `~/.devintern/.env`, added by the user or with their value; never echo it back.

## Verify

1. `[notifications]` edits apply on reload: check `devintern worker logs --lines 50` for `🔄 [config] Reloaded …`. A new or changed variable in the shared `.env` needs a worker restart.
2. Run `devintern worker doctor`. Its **Notification delivery** row lists each channel and whether it can send from this machine.
3. `devintern worker doctor --test-notifications` sends one real test message per channel. It posts to the user's Slack or webhook, so run it only when the user wants a test message.
4. Failed deliveries are retried a few times and then logged; check `devintern worker logs --level warn`.
