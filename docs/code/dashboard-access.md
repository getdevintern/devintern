---
title: "Dashboard Access Levels and Tokens"
sidebarLabel: "Dashboard access"
description: "Reach the worker dashboard from another device, control what people there can do, and create access tokens for scripts that call the dashboard API."
section: "Automation"
order: 4.05
dateModified: 2026-12-26
---

# Dashboard Access Levels and Tokens

The dashboard knows who is calling it and allows each caller one of three levels. Use this page when you reach the dashboard from another device or call its API from a script.

## Access the dashboard from another device

Keep the dashboard on loopback and put something that authenticates in front of it. Run transcripts, logs, and artifacts can contain credentials or customer data, so do not expose the port without a login.

| Option                     | Best for                               | Setup                                                                                                                                                                                      |
| -------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SSH tunnel                 | Another computer                       | `ssh -N -L 4400:127.0.0.1:4400 you@worker-host`, then open `http://localhost:4400`. Any local port works.                                                                                  |
| Tailscale Serve            | Phone and multiple devices             | `tailscale serve --bg 4400`, then open the `https://<machine>.<tailnet>.ts.net/` URL it prints.                                                                                            |
| Reverse proxy with a login | A fixed address on an internal network | Proxy to `127.0.0.1:4400` with authentication, add the proxy's address to [`allowed_origins`](#allowed-origins), and follow the [reverse proxy requirements](#reverse-proxy-requirements). |

Tailscale Serve origins are detected and trusted automatically. Limit who can reach the machine with [Tailscale ACLs](https://tailscale.com/kb/1018/acls). Do not use `tailscale funnel`, which publishes the dashboard on the public internet; the dashboard refuses Funnel requests with 403.

### Reverse proxy requirements

A reverse proxy other than Tailscale Serve must either keep the browser's original `Host` header or send `X-Forwarded-For`. A proxy that does neither (nginx's default `proxy_pass` rewrites `Host` to `127.0.0.1:4400` and adds nothing) makes its requests look like they come from the worker machine, so anyone who can reach the proxy can get `admin`. For nginx, add:

```nginx
proxy_set_header Host $host;
proxy_set_header X-Forwarded-For $remote_addr;
```

Caddy's `reverse_proxy` keeps `Host` and sends `X-Forwarded-For` already. An example with Caddy basic auth (generate the hash with `caddy hash-password`):

```caddyfile
http://192.168.1.50:8088 {
	basic_auth {
		you $2a$14$REPLACE_WITH_OUTPUT_OF_CADDY_HASH_PASSWORD
	}
	reverse_proxy 127.0.0.1:4400
}
```

Plain HTTP sends the password and data unencrypted, so use it only on a trusted network, or add `tls internal` with an `https://` address. The proxy's own login (Caddy `basic_auth`, nginx `auth_basic`) works as is; only `Authorization: Bearer` is read as a dashboard token.

### Allowed origins

An allowed origin is a full `scheme://host[:port]` the dashboard trusts in addition to loopback, such as a reverse proxy address or a Tailscale name that was not detected. Matching is exact, with no wildcards. Set it in any of these places; the lists are merged:

| Source                                                          | Example                                                                            |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `workspace.toml` (worker and `devintern dashboard --workspace`) | `[dashboard]` `allowed_origins = ["http://192.168.1.50:8088"]`                     |
| Environment variable (comma-separated)                          | `DASHBOARD_ALLOWED_ORIGINS=https://dash.example.internal,http://192.168.1.50:8088` |
| `devintern dashboard` flag (repeatable)                         | `--allow-origin https://dash.example.internal`                                     |

Restart the worker after changing `allowed_origins` or `tailscale_autodetect` (`[dashboard.access]` applies live). A malformed entry stops startup with an error that names it.

To turn off Tailscale detection, set `[dashboard].tailscale_autodetect = false` or `DASHBOARD_TAILSCALE_AUTODETECT=0`, or pass `--no-tailscale-autodetect`.

Allowed origins do not authenticate anyone. Who can reach the address is still up to your SSH access, Tailscale ACLs, or proxy login; a request through a reverse proxy gets the `"*"` [access levels](#who-gets-which-level).

## Access levels

| Level   | Allows                                                                                                                                                                                                                                                            |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`  | Every page (including PR diffs, which show source code), plus marking Inbox notifications read                                                                                                                                                                                                                 |
| `act`   | Also: new tasks, retries, editing, cancelling, and resuming queued tasks, clearing a harness usage limit, **Run now**, delegating or dismissing a run's [suggestions](./automations.md#suggestions-from-automation-runs), dismissing, marking as fixed, or reopening an [advisor](./advisor.md) finding, opportunity or result, resolving and muting notifications (muting also stops their delivery to your notification channels), and bug reports                                     |
| `admin` | Also: the workspace assistant, [assistant chats about a run, PR or automation](./dashboard-assistant.md#discuss-a-run-or-pr) (unless `page_chat_level` lowers them to `act`), and changes to the worker's configuration (for example, assistant config proposals, [adding an automation pack](./automation-packs.md#add-from-the-dashboard) and [pausing an automation](./advisor.md#pause-an-automation-without-results)) |

### Who gets which level

| Caller                                                                                          | Level                                                                  |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| A browser on the worker machine (`localhost`)                                                   | Always `admin`                                                         |
| Tailscale Serve, signed-in user                                                                 | The highest level whose list names the user's Tailscale login or `"*"` |
| Tailscale Serve from a tagged device, a reverse proxy, or an SSH tunnel with forwarding headers | The highest level whose list contains `"*"`                            |
| A script with an access token                                                                   | The level the token was created with                                   |

A reverse proxy is only treated as another device if it meets the [reverse proxy requirements](#reverse-proxy-requirements). A Tailscale name you also list in `allowed_origins` keeps its per-login levels.

With `allowed_origins` set, a request on the worker machine counts as **this machine** only when it carries a `localhost` `Origin` or `Referer`, as the dashboard page in your browser does. `curl` and scripts there get the level for `"*"`; give them an access token if they need more.

Set the lists in `workspace.toml`. Edits apply without a restart. `devintern dashboard` reads them from the `--workspace` it is given, or else from your default workspace. If `workspace.toml` cannot be loaded, other devices are read-only until it loads again:

```toml
[dashboard.access]
read = ["*"]                      # default: everyone the Host/Origin checks let through
act = ["*"]                       # default: everyone
admin = ["alice@example.com"]     # default: [] (only the worker machine)
page_chat_level = "admin"         # "admin" (default) or "act": who may use page chats
```

Entries are Tailscale logins (matched without regard to case) or `"*"`. A level you leave out keeps its default. To make other devices read-only, set `act = []`; to let only named people in, set `read` to their logins.

Assistant chats about a run, PR or automation (page chats) run your agent with shell access on the worker machine, on your subscription, with the worker's `GITHUB_TOKEN`, so they need `admin` like the workspace assistant. `page_chat_level = "act"` opens them to every caller with `act`, which by default is every device that can reach the dashboard; the dashboard prints a warning at startup when it is set. Those callers can also read `workspace.toml` (inline secrets hidden) and the names of your env variables through a page chat, and draft config changes that only `admin` can apply. Any other value is rejected. A device below the page-chat level gets 403 on the chat routes, and the **Ask** buttons and starter prompts are hidden.

A control above your level is disabled, and its tooltip says why: "Read-only from this device", or "Needs admin access on this worker" when you have `act`. The sidebar footer (the page footer on a phone) shows who the dashboard thinks you are: **this machine**, your Tailscale login, your token, or **remote device**. Below `act`, it also spells out the reason. A request above your level gets HTTP 403 with `{ "error": "...", "requiredLevel": "act" }`.

## Access tokens for scripts

Create a token with the level the script needs. The value is printed once; store it in your secret manager.

```bash
devintern worker access token create --level read --label "status page" --expires 90d
```

| Command                                                                                         | What it does                                                                                  |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `access token create --level <read\|act\|admin> --label <text> [--expires <30m\|12h\|30d\|4w>]` | Creates a token and prints it once. No `--expires` means it never expires.                    |
| `access token list`                                                                             | Lists tokens with level, status, and created, last-used, and expiry times, never their values |
| `access token revoke <id>`                                                                      | Revokes a token immediately                                                                   |

Every command takes `--json` and `--workspace <path>`, and is run as `devintern worker access token ...`.

Send the token in the `Authorization` header. It still has to reach the dashboard through `localhost`, Tailscale Serve, or an [allowed origin](#allowed-origins):

```bash
curl -H "Authorization: Bearer $DEVINTERN_DASHBOARD_TOKEN" http://localhost:4400/api/overview
```

Tokens are never read from a query string or cookie. An expired, revoked, or wrong token gets HTTP 401.
