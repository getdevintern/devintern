---
title: "Dashboard Access Levels and Tokens"
sidebarLabel: "Dashboard access"
description: "Control what people on other devices can do in the worker dashboard, and create access tokens for scripts that call the dashboard API."
section: "Automation"
order: 4.05
dateModified: 2026-12-02
---

# Dashboard Access Levels and Tokens

The dashboard knows who is calling it and allows each caller one of three levels. Use this page when you reach the dashboard from another device (see [Access the dashboard from another device](./dashboard.md#access-the-dashboard-from-another-device)) or call its API from a script.

| Level   | Allows                                                                                       |
| ------- | -------------------------------------------------------------------------------------------- |
| `read`  | Every page, plus marking Inbox notifications read                                            |
| `act`   | Also: new tasks, retries, cancelling queued tasks, **Run now**, resolving and muting notifications (muting also stops their Slack and email delivery), bug reports |
| `admin` | Also: changes to the worker's configuration (for example, assistant config proposals)        |

## Who gets which level

| Caller                                        | Level                                                                 |
| --------------------------------------------- | --------------------------------------------------------------------- |
| A browser on the worker machine (`localhost`) | Always `admin`                                                        |
| Tailscale Serve, signed-in user               | The highest level whose list names the user's Tailscale login or `"*"` |
| Tailscale Serve from a tagged device, a reverse proxy, or an SSH tunnel with forwarding headers | The highest level whose list contains `"*"` |
| A script with an access token                 | The level the token was created with                                  |

A reverse proxy's own login (such as Caddy `basic_auth` or nginx `auth_basic`) works as is; only `Authorization: Bearer` is read as a dashboard token. If your proxy rewrites `Host` to `127.0.0.1:4400` (nginx's default), also send `X-Forwarded-For` (`proxy_set_header X-Forwarded-For $remote_addr;`) so every request through it is treated as coming from another device. A Tailscale name you also list in `allowed_origins` keeps its per-login levels.

With `allowed_origins` set, a request on the worker machine counts as **this machine** only when it carries a `localhost` `Origin` or `Referer`, as the dashboard page in your browser does. `curl` and scripts there get the level for `"*"`; give them an access token if they need more.

Set the lists in `workspace.toml`. Edits apply without a restart. `devintern dashboard` reads them from the `--workspace` it is given, or else from your default workspace. If `workspace.toml` cannot be loaded, other devices are read-only until it loads again:

```toml
[dashboard.access]
read = ["*"]                      # default: everyone the Host/Origin checks let through
act = ["*"]                       # default: everyone
admin = ["alice@example.com"]     # default: [] (only the worker machine)
```

Entries are Tailscale logins (matched without regard to case) or `"*"`. A level you leave out keeps its default. To make other devices read-only, set `act = []`; to let only named people in, set `read` to their logins.

A control above your level is disabled, with the tooltip "Read-only from this device". The sidebar footer shows who the dashboard thinks you are: **this machine**, your Tailscale login, or **remote device**. A request above your level gets HTTP 403 with `{ "error": "...", "requiredLevel": "act" }`.

Requests that arrive through Tailscale Funnel (the public internet) are refused with 403.

## Access tokens for scripts

Create a token with the level the script needs. The value is printed once; store it in your secret manager.

```bash
devintern worker access token create --level read --label "status page" --expires 90d
```

| Command                                    | What it does                                                    |
| ------------------------------------------ | --------------------------------------------------------------- |
| `access token create --level <read\|act\|admin> --label <text> [--expires <30m\|12h\|30d\|4w>]` | Creates a token and prints it once. No `--expires` means it never expires. |
| `access token list`                        | Lists tokens with level, status, and created, last-used, and expiry times, never their values |
| `access token revoke <id>`                 | Revokes a token immediately                                     |

Every command takes `--json` and `--workspace <path>`, and is run as `devintern worker access token ...`.

Send the token in the `Authorization` header. It still has to reach the dashboard through `localhost`, Tailscale Serve, or an [allowed origin](./dashboard.md#allowed-origins):

```bash
curl -H "Authorization: Bearer $DEVINTERN_DASHBOARD_TOKEN" http://localhost:4400/api/overview
```

Tokens are never read from a query string or cookie. An expired, revoked, or wrong token gets HTTP 401.
