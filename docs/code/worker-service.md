---
title: "Running the Worker as a Service"
sidebarLabel: "Worker Service"
description: "Use when installing the worker as a systemd or launchd service, restarting it without interrupting jobs, limiting its memory, or keeping it up to date."
section: "Automation"
order: 2.2
dateModified: 2026-12-06
---

# Running the Worker as a Service

How to keep the [worker](./worker.md) running in the background, restart it safely, bound its memory, and keep it updated.

## Running as a service

`devintern worker service` installs and runs the worker in the background: a systemd user unit in `~/.config/systemd/user/` on Linux, a launchd agent in `~/Library/LaunchAgents/` on macOS. It needs no terminal, so coding agents, provisioning scripts, and `ssh host cmd` can use it. The `worker init` wizard offers the same install at its last step.

```bash
devintern worker service install      # check readiness, install, start, wait until the worker runs
devintern worker service status       # service and worker state, and why the last start failed
```

| Action      | What it does                                                                                              |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| `install`   | Runs the [`worker doctor`](./worker.md#checking-readiness-worker-doctor) checks, installs or updates the service, starts it, and waits until the worker is running |
| `start`     | Starts the installed service and waits until the worker is running                                       |
| `stop`      | Stops the service. The worker finishes its graceful shutdown and exits cleanly                           |
| `restart`   | Restarts the service, also after a failure, and waits until the worker is running                        |
| `status`    | Shows the service state (`running`, `starting`, `restarting`, `failed`, `stopped`, `not_installed`) and the last start failure |
| `uninstall` | Stops the service and removes the DevIntern-managed definition                                          |
| `logs`      | Prints the service manager's log (`-n <lines>`, default 100). `devintern worker logs` shows the worker's own log |

| Option             | Default | What it does                                                                     |
| ------------------ | ------- | -------------------------------------------------------------------------------- |
| `--json`           | off     | Print one JSON document (`schema` `devintern.worker-service`, `version` 1) instead of text |
| `--force`          | off     | `install` only: install even when readiness checks fail                          |
| `--wait <seconds>` | 45      | How long `install`, `start`, and `restart` wait for the worker. `0` skips the wait |

`install` refuses when the worker could not start yet: it lists the failing checks (with the same `name`/`label`/`status`/`message`/`hint` shape as `worker init --json`, and a runnable `command` per next step), or says signing in is the one step left. After you fix them, run it again. Running `install` again while the same service definition is installed and the worker is running changes nothing and does not restart the worker (`"unchanged": true`); use `restart` for that. `status` of a service that is not installed offers the `install` command as a next step. Failures carry a `code`. Once the service is started, the command waits for the worker itself and reports one of three outcomes: running (with the dashboard address), failed (with the worker's last log lines and the fix), or still starting after `--wait`. Exit codes: `0` done, `1` failed, `2` install refused because only signing in is left, `3` still starting.

### Restart without interrupting jobs

After rebuilding or upgrading DevIntern, pick up the new binary without killing running agent work:

```bash
devintern worker restart --when-idle [--timeout <seconds>] [--json]
```

The running worker holds new work (queued work, ready tracker tickets, CI fixes, and auto-merge checks wait), lets running jobs finish, then restarts on the binary currently on disk. Running jobs are never aborted, and queued work resumes after the restart. The default `--timeout` is 3600 seconds (maximum 86400); if jobs are still running then, the worker releases the hold and keeps running, and the command exits `1`. The command also exits `1` when no worker is running (it never starts one), when the worker stops before it restarts, or when it does not acknowledge the request within 15 seconds. It exits `3` when the restart was requested but the replacement had not come back within 90 seconds. Under systemd/launchd the service manager brings the worker back; a foreground `devintern worker` spawns its own replacement. Use `devintern worker service restart` for an immediate restart that does not wait for jobs. The service runs as your user, so it needs an agent credential that does not expire; for Claude Code see [Credentials for unattended workers](./agent-harness.md#credentials-for-unattended-workers).

Every action is safe to repeat. `install` updates a DevIntern-managed service in place and never overwrites a hand-written one. Both definitions record your current `PATH` (and `DEVINTERN_WORKSPACE_DIR`, for a workspace outside `~/.devintern`). If a step fails, nothing is left half-installed. Where there is no systemd user session (most containers, WSL without systemd), there is no service: `install` exits 1 with `result` `unavailable` and `code` `service_unavailable` (the same `result` as `status`), and `worker doctor` and `worker init` offer a `run-foreground` next step (`devintern worker`) instead of `service`. Run it in the foreground, for example inside `tmux`.

On Linux, `install` enables lingering for your user so the worker starts at boot and keeps running after you log out. Where that needs root, it prints the command to run (`sudo loginctl enable-linger <user>`).

A worker that cannot start because of its setup (no license, nobody signed in, invalid `workspace.toml`) is not restarted every 30 seconds: the service stops with status `failed` and the reason is in the worker log and in `worker service status`. Fix the problem, then run `devintern worker service restart`. Other crashes are restarted after 30 seconds. See [The service keeps failing](./worker-troubleshooting.md#the-service-keeps-failing).

A hand-written Linux unit looks like this. One service runs the whole workspace:

```ini
[Unit]
Description=DevIntern fleet worker
After=network-online.target

[Service]
ExecStart=/usr/local/bin/devintern worker
Restart=on-failure
KillMode=mixed
TimeoutStopSec=120
WorkingDirectory=/home/you/.devintern

[Install]
WantedBy=multi-user.target
```

`KillMode=mixed` lets the worker stop its own running tasks, so a stop or restart doesn't end them as failures. A service installed by an earlier version doesn't have it: run `devintern worker service install` again to update it.

### Memory limits

On Linux the generated unit gives the worker a memory budget, so a heavy run cannot push the whole machine into swap and make systemd-oomd kill your browser or editor. The budget covers the worker and everything its runs start in the worker's own cgroup: agent processes, test runners, builds, and browsers. Runs with `AGENT_SANDBOX=docker` are not covered, because the agent runs in a guest microVM that outlives the `sbx` client and sits outside the worker's cgroup; the admission check below still pauses new work when the host runs low, but one heavy sandboxed run can exceed `MemoryMax`. `MemoryHigh` throttles at 50% of host RAM, `MemoryMax` is a hard cap at 65%, and `MemorySwapMax` caps swap at 15%. The limits are bytes resolved from host RAM when the unit is written, so the defaults suit a laptop as well as a 64 GB workstation.

The unit also stops a crash loop: after six starts in 30 minutes the service ends in `failed` instead of restarting every 30 seconds and recreating the same load.

Change the percentages in `workspace.toml`, then reinstall the service so the unit is rewritten and restarted:

```toml
[workspace.execution]
memory_high_percent = 50
memory_max_percent = 65
memory_swap_max_percent = 15   # 0 gives the worker no swap
```

```bash
devintern worker service install
```

Each job (a task run, review fix, conflict resolution, CI fix, auto-merge, or scheduled automation) also gets its own memory cap inside that budget. A runaway job is stopped at its own cap, so the worker and the other jobs keep running, and the run records `agent exceeded the job memory limit (<size>)`. By default each job may use half of `memory_max_percent` (32% of RAM with the defaults), always below `memory_high_percent`. The agent and what it starts may use the whole cap; the job's own process gets up to 512 MB on top (a quarter of caps under 2 GB), so it survives to report the failure. Keep an explicit value below `memory_high_percent` too: a job that reaches the throttle instead of its own cap slows every job down instead of being stopped. Turn it off with `0`; restart the worker after changing it:

```toml
[workspace.execution]
job_memory_max_percent = 40   # keep below memory_high_percent
```

The per-job cap needs the installed systemd service (it uses the unit's delegated cgroup); a worker started by hand, macOS, and Docker-sandboxed agents run jobs without it. The worker logs the effective cap at startup.

A service installed by an earlier version has neither the budget, the per-job cap, nor the crash-loop guard; the same command updates it. See [The worker uses too much memory](./worker-troubleshooting.md#the-worker-uses-too-much-memory) for what happens when the cap is reached.

While running, the worker also pauses new jobs when the host runs low on memory (below 5% of RAM, high kernel memory pressure, or the worker's own cgroup nearing `MemoryHigh`). The worker log shows `pausing new jobs: <reason>` when this starts and another line when it ends. A PR job waiting for a slot shows "Waiting for the host to have enough free memory" in the dashboard; expand the row to see which limit fired and its numbers. Queued jobs start when memory recovers; running jobs are never interrupted. `DEVINTERN_MEMORY_ADMISSION=0` disables the pause. macOS launchd agents have no equivalent cgroup budget.

The worker also pauses new jobs while the filesystem holding the temp directory or the workspace directory is nearly full, so jobs do not start only to fail with `ENOSPC`. A filesystem counts as nearly full when its free space is below 1 GB or 2% of its size (whichever is larger), or its free inodes are below 10,000 or 2% of the total. On a small filesystem (under 10 GB, or under 100,000 inodes) the 1 GB and 10,000 limits drop to 10% of the total, so an empty 512 MB `/tmp` still accepts jobs. The log line names the path and the limit (for example `/tmp is nearly full: 120 MB free (limit 2 GB)`), and a PR job waiting for it shows "Waiting for free disk space" in the dashboard. Queued jobs start once space is freed; running jobs are never interrupted, and nothing is deleted for you. `DEVINTERN_DISK_ADMISSION=0` disables this pause.

New jobs also wait when a [daily cap](./workspaces.md#daily-caps) (`max_runs_per_day`, `max_agent_minutes_per_day`) is reached: the worker log shows `pausing new jobs: daily cap reached: …`, `devintern worker status` shows today's usage on its `Daily cap:` line, and the jobs start after local midnight or once you raise the cap.

On Windows, run `devintern worker` in a terminal. For `PATH` pinning, git push credentials, and the commit identity on an unattended host, see [Keeping unattended runs healthy](./automated-task-processing.md#keeping-unattended-runs-healthy).

## Keeping the worker up to date

When `devintern` is installed globally (npm or bun `-g`), the worker checks for a new version at most once a day. When it finds one and is idle, it installs the update and restarts. Running jobs are never interrupted, and a failed update leaves the current version running.

Source checkouts, `bun link`, and local installs are never updated. To opt out, set `DEVINTERN_NO_UPDATE=1`, pass `--no-update`, or add this to `workspace.toml` (applies without a restart):

```toml
[worker]
auto_update = false
```

A hand-written launchd agent must set `DEVINTERN_SERVICE=1` in its `EnvironmentVariables` so the worker exits and lets launchd restart it after an update. The generated definitions already do this.

## Restarting after config changes

When a save changes only settings that need a restart (see [Editing the config while running](./workspaces.md#editing-the-config-while-running)), the worker schedules a restart for when running jobs finish. It waits up to the same 3600s timeout as `devintern worker restart --when-idle`, and releases new work again if jobs are still running at the timeout. If the timeout passes, it keeps watching and restarts the worker the next time it becomes idle. Reverting the setting, or turning off `restart_on_config_change`, cancels a scheduled restart even after the worker has accepted it.

| Setting                             | Default | What it does                                                                                 |
| ----------------------------------- | ------- | -------------------------------------------------------------------------------------------- |
| `[worker] restart_on_config_change` | `true`  | Restart the worker on its own after a restart-only config change. Applies without a restart. |

With `restart_on_config_change = false`, a restart-only save is rejected and the worker keeps its previous config until you run `devintern worker restart --when-idle`.

