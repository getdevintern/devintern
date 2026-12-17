# Configure PR identity and dashboard access

Use this when the user wants to change who the worker's commits and PRs appear to come from, how PRs are labeled, or how the dashboard is reached from another device. User guides: [commit identity](https://devintern.com/docs/code/configuration#commit-identity), [workspace file keys](https://devintern.com/docs/code/workspaces#the-workspace-file), and [dashboard access](https://devintern.com/docs/code/dashboard-access#access-the-dashboard-from-another-device). In a source checkout, use `docs/code/configuration.md`, `docs/code/workspaces.md`, `docs/code/dashboard.md`, `docs/code/dashboard-access.md`, `packages/code/src/lib/workspace/config-pr.ts`, and `packages/code/src/lib/workspace/config-dashboard.ts`. Installed skills must work without that checkout.

## PR identity keys

| Key                                    | Where                                   | Default                         | What it does                                                                                                                 |
| -------------------------------------- | --------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `git_author_name` + `git_author_email` | `[workspace]`, or a `[[repos]]` entry   | none                            | Commit identity used **only when git on the host has none**. Set both or neither. A repo's pair overrides the workspace pair. |
| `pr_labels`                            | `[defaults]`, or a `[[repos]]` entry    | none                            | Labels added to created PRs (GitHub only). A repo's list replaces the default list.                                          |
| `pr_attribution`                       | `[defaults]`, or a `[[repos]]` entry    | `true`                          | Adds the one-line "Opened by DevIntern" footer to PR/MR bodies. `false` removes it. A repo's value replaces the default.     |
| `conflict_resolution_harness` and friends | `[workspace]`                        | workspace agent                 | Which agent writes conflict-resolution commits; see [budgets and limits](budgets-and-limits.md#per-job-agent-selection).     |

The commit identity comes from the first source that exists: the host's git config or `GIT_AUTHOR_*`/`GIT_COMMITTER_*` environment, then `git_author_name`/`git_author_email`, then the `GITHUB_TOKEN`'s GitHub user, then the GitLab token's user, then `DevIntern <devintern@users.noreply.github.com>` with a warning. DevIntern never writes git config, and these keys never override an identity git already has. To change an existing identity, the user changes the host's git config themselves. The customer-owned GitHub App mode commits as the App's bot. For a manual-only repo, set `PR_LABELS` (comma-separated) or `PR_ATTRIBUTION=false` in its env file instead.

The email must be a plain address and the name must not contain `<`, `>`, or a newline. Use an address the user owns or a `users.noreply.github.com` address; do not invent a real-looking address on someone else's domain.

## Dashboard keys

| Key                                  | Default         | What it does                                                                                       | Applies |
| ------------------------------------ | --------------- | -------------------------------------------------------------------------------------------------- | ------- |
| `[workspace].dashboard`              | `true`          | Serve the dashboard from the worker process.                                                       | restart |
| `[workspace].dashboard_port`         | `4400`          | Listen port (`DASHBOARD_PORT` when unset).                 | restart |
| `[dashboard].allowed_origins`        | `[]`            | Extra exact `scheme://host[:port]` origins the dashboard trusts, such as a reverse proxy address. No wildcards. Merged with `DASHBOARD_ALLOWED_ORIGINS` and `--allow-origin`. | restart |
| `[dashboard].tailscale_autodetect`   | `true`          | Trust the names `tailscale serve` proxies to the dashboard.                                        | restart |

`[dashboard]` accepts only these two keys and the `[dashboard.access]` table (`read`, `act`, `admin`: lists of Tailscale logins or `"*"`; `page_chat_level`: `"admin"` or `"act"`), which applies on reload; any other key fails validation.

### Dashboard safety

Run transcripts, logs, and artifacts can contain credentials and customer data. An allowed origin **does not authenticate anyone**; it only tells the dashboard to accept requests from that address. Keep the dashboard on loopback and put something that authenticates in front of it:

- an SSH tunnel (`ssh -N -L 4400:127.0.0.1:4400 user@worker-host`) needs no config change,
- `tailscale serve --bg 4400` is detected automatically; limit access with Tailscale ACLs,
- a reverse proxy with a login, whose address goes in `allowed_origins`.

Never suggest `tailscale funnel`, a proxy without a login, or binding the port publicly. Only add origins the user named. Do not turn off `tailscale_autodetect` unless asked.

## Example

```toml
[workspace]
git_author_name = "Acme DevIntern"
git_author_email = "devintern@acme.example"

[defaults]
pr_labels = ["devintern"]

[[repos]]
name = "docs-site"
remote = "git@github.com:acme/docs-site.git"
pr_attribution = false

[dashboard]
allowed_origins = ["https://devintern.internal.acme.example"]
```

## Verify

1. Run `devintern worker doctor`. Its **Git commit identity** row shows the identity commits will use and where it comes from; a host git identity wins over the keys.
2. PR keys apply on reload. Check `devintern worker logs --lines 50` for `🔄 [config] Reloaded …`. The next PR the worker opens carries the new labels and footer; existing PRs are not edited.
3. Dashboard keys other than `[dashboard.access]` are startup-only: a reload that changes them is rejected as a whole and logged. Restart the worker only with the user's agreement (`devintern worker service restart`, or `devintern worker restart --when-idle` to let running jobs finish). A malformed `allowed_origins` entry stops startup with an error that names it.
4. After a restart, open the dashboard through the configured address and confirm it loads without an origin error.
