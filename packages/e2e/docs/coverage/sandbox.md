# Sandbox e2e coverage

Scope: sandbox providers (`nono`, `native`, `docker`, `auto`, removed `srt`/`smolvm`), workspace grants, the `--sandbox` flag, and the `devintern sandbox` doctor.

Run: `bun run --filter @devintern/e2e test` (build the CLI first); the sandbox suites are `tests/local/sandbox.test.ts`, `tests/local/sandbox-harness-chain-worker.test.ts`, `tests/local/sandbox-auto-chain-worker.test.ts`, `tests/local/sandbox-auto-preferred-cannot-start.test.ts`, `tests/local/sandbox-workspace-grants.test.ts` and `tests/local/sandbox-workspace-grants-worker.test.ts`.

Status values are defined in the [coverage index](../coverage-matrix.md#status-legend).

## Coverage

### nono availability, preflight, write boundary, fail-closed, inheritance (when installed)

- Surface: External dependency: sandboxing
- Status: `default`
- Evidence: `tests/local/sandbox.test.ts`
- Missing: Network policy and pack updates.
- Last reviewed: 2026-11-17

### `auto` provider selection

- Surface: External dependency: sandboxing
- Status: `partial`
- Evidence: `tests/local/sandbox.test.ts` (single harness: native for claude-code, nono for goose; `claude-code,opencode` chain: per-harness doctor decision, native for claude-code, nono for opencode when installed, unsandboxed warning for opencode when nono is off `PATH`, docker never picked even with a ready stub `sbx`); `tests/local/sandbox-auto-chain-worker.test.ts` (real `devintern worker`, `claude-code,opencode` chain: the usage-limited claude-code stub runs with native's `--settings` file, the worker fails over and opencode completes the task under nono when installed, or unsandboxed with the documented warning when nono is off `PATH`; the doctor in the same environment names the same decisions; the stub `sbx` only answers detection); `tests/local/sandbox-auto-preferred-cannot-start.test.ts` (a `nono` on `PATH` whose `run` always fails: doctor and one-shot run); run with `bun run --filter @devintern/e2e test`
- Missing: Native harness path. The worker case is covered by its own row at the end of this file. Observed (unconfirmed intent): when nono is on `PATH` but cannot start, `auto` still picks it (detection only checks `PATH`), `devintern sandbox` exits non-zero with nono's error in the harness preflight, and a one-shot run fails closed before the agent runs, with no fallback to another provider or to an unsandboxed run; it prints `🔒 Agent sandbox: nono (kernel sandbox)` before the start error. The docs do not say which outcome is intended, so the test asserts only that the agent never runs outside a sandbox without the unsandboxed warning and that the doctor's exit status matches the run. Observed (unconfirmed intent): in the worker chain the CLI's own `opencode --version` flag-detection probe runs outside nono (the readiness probe and the agent run are inside); the test leaves that probe unasserted.
- Last reviewed: 2026-12-04

### `native` provider (claude-code, codex)

- Surface: External dependency: sandboxing
- Status: `partial`
- Evidence: `tests/local/sandbox.test.ts`
- Missing: Real agent run under the native sandbox (needs an agent account); preflight/doctor covered with stubs.
- Last reviewed: 2026-11-17

### `docker` provider

- Surface: External dependency: sandboxing
- Status: `partial`
- Evidence: `tests/local/sandbox.test.ts`
- Missing: Real boundary needs signed-in `sbx` and a guest agent, which the shell probe cannot drive; fail-closed/doctor covered.
- Last reviewed: 2026-11-17

### Removed providers (`srt`, `smolvm`)

- Surface: External dependency: sandboxing
- Status: `default`
- Evidence: `tests/local/sandbox.test.ts`
- Missing: Both fail with a migration message naming `nono`/`docker`.
- Last reviewed: 2026-11-17

### Sandbox grants for `injected/`, `state/`, `automations/`

- Surface: External dependency: sandboxing
- Status: `default`
- Evidence: `tests/local/sandbox-workspace-grants.test.ts` (filesystem grants: existing dirs writable, sibling denied, absent dir not granted); `tests/local/sandbox-workspace-grants-worker.test.ts` (nono worker: nested `worker add`, delegated task completes, automation write, denied `workspace.toml`/`.env`/`repos/`/outside writes; unsandboxed control)
- Missing: Other providers (`native`, `docker`) and `state/` writes other than the queue DB. Both suites skip when nono is not installed.
- Last reviewed: 2026-11-17

### `--sandbox <provider>`

- Surface: `devintern` command surface
- Status: `partial`
- Evidence: `tests/local/sandbox.test.ts` (per-provider fail-closed, removed srt/smolvm migration, native/goose rejection, unknown value)
- Missing: Real run per provider remains optional.
- Last reviewed: 2026-11-17

### `sandbox`

- Surface: `devintern` command surface
- Status: `default`
- Evidence: `tests/local/sandbox.test.ts` (provider matrix, native auto, missing harness, invalid/unreachable, removed srt/smolvm)
- Missing: —
- Last reviewed: 2026-11-17

### Explicit provider in a worker failover chain skips a fallback entry it cannot wrap

- Surface: External dependency: sandboxing
- Status: `default`
- Evidence: `tests/local/sandbox-harness-chain-worker.test.ts` (real `devintern worker`, `AGENT_SANDBOX=native`, `AGENT_HARNESS=claude-code,opencode`, usage-limited claude-code stub, recording opencode stub); run with `bun run --filter @devintern/e2e test`
- Missing: A fallback that becomes unwrappable after startup. `docker` is covered by the row at the end of this file (fallback `goose`, which sbx cannot wrap). The worker spawns the primary stub once at startup as a readiness probe under the sandbox; the test only requires at least one primary spawn.
- Last reviewed: 2026-12-04

### One-shot task run with a chain uses only the first entry under an explicit provider

- Surface: External dependency: sandboxing
- Status: `default`
- Evidence: `tests/local/sandbox.test.ts` ("a one-shot run with a chain fails closed on a first entry native cannot wrap"); run with `bun run --filter @devintern/e2e test`
- Missing: PR-review and interactive runs with a chain. Observed (unconfirmed intent): before the sandbox check fails closed, the one-shot run executes the first entry's CLI once with `--version` (version detection) outside any sandbox. No agent argv reaches it, and the test leaves that probe unasserted.
- Last reviewed: 2026-11-27

### Worker run with AGENT_SANDBOX=auto when the preferred provider cannot start

- Surface: External dependency: sandboxing
- Status: `default`
- Evidence: `tests/local/sandbox-auto-preferred-cannot-start-worker.test.ts` (real `devintern worker`, `AGENT_HARNESS=opencode`, a `nono` stub that answers `--version` but fails every `run`, recording opencode stub); run with `bun run --filter @devintern/e2e test`
- Missing: Whether a notification is raised for the repeated start failure (not asserted). Observed (unconfirmed intent): the worker fails closed. The agent never runs, the run is recorded as `deferred` (not failed) with nono's start error as its reason, the task row returns to `pending`, nothing is pushed, and the daemon stays up. Later polls retry the task (the log shows start attempt 2/5, then a 2 minute cooldown for the harness). The docs do not say whether a deferral or a failure is intended for a broken provider.
- Last reviewed: 2026-12-04

### Explicit `docker` provider in a worker failover chain skips a fallback it cannot wrap

- Surface: External dependency: sandboxing
- Status: `default`
- Evidence: `tests/local/sandbox-docker-chain-worker.test.ts` (real `devintern worker`, `AGENT_SANDBOX=docker`, `AGENT_HARNESS=claude-code,goose`, stub `sbx` whose `exec` prints a usage limit, recording goose stub); run with `bun run --filter @devintern/e2e test`
- Missing: A fallback that becomes unwrappable after startup. docker wraps only claude-code, codex, cursor, gemini, and opencode, so `goose` is the unwrappable entry. The task is requeued with a `deferred` run, goose never spawns, and nothing is pushed.
- Last reviewed: 2026-12-04

## Backlog

Priority numbers are the global ranking from the
[index](../coverage-matrix.md#priority-backlog); lower runs first.

- Priority 12: Sandbox providers `native`, `nono`, and `docker`, removed-provider (`srt`, `smolvm`) migration errors, plus invalid-provider and missing-binary fail-closed paths.

## Test notes

### Sandbox checks (nono, native, docker, removed providers)

The ordinary local suite exercises sandbox provider selection and the
fail-closed guarantee deterministically, plus the real nono boundary when nono
is installed. A deterministic shell agent reports what it could write and read,
so no AI account is needed.

The fail-closed and doctor checks always run against the built CLI. A provider
that is explicitly requested but cannot be enforced must abort before the
agent edits or pushes anything — never silently fall back to an unsandboxed
run:

| Provider | Default-offline check                                               | Optional real boundary                              |
| -------- | ------------------------------------------------------------------- | --------------------------------------------------- |
| `nono`   | Removed from `PATH`; exits non-zero, no probe, no commit.           | Runs when installed, with `HOME` outside `/tmp`.    |
| `docker` | `sbx ls` shadowed to fail (unreachable daemon); exits non-zero.     | Not runnable with the shell probe (see below).      |
| `native` | Unsupported harness (`goose`) with a stub `goose`; exits non-zero.  | Needs a real claude-code/codex account, so not run. |
| `auto`   | Picks `native` for a native-capable harness and `nono` for `goose`. | —                                                   |
| invalid  | `--sandbox bogus` and `AGENT_SANDBOX=bogus` both exit non-zero.     | —                                                   |
| removed  | `--sandbox srt` / `smolvm` and `AGENT_SANDBOX` forms exit non-zero. | —                                                   |

The same suite covers the `devintern sandbox` doctor for non-nono providers:
native as the next run for claude-code/codex, docker refusing to claim a
sandboxed run when `sbx` cannot list its daemon, a missing harness CLI surfacing
as a preflight failure with the `*_CLI_PATH` fix, and the removed `srt`/`smolvm`
providers reporting a migration error instead of an unknown-provider list.

`tests/local/sandbox-workspace-grants.test.ts` proves the workspace-owned grants a
sandboxed agent needs outside the checkout: writes to an existing
`<workspace>/injected/`, `<workspace>/state/`, and `<workspace>/automations/`
succeed, a non-granted sibling under the workspace stays denied, and an absent
directory is neither granted nor created implicitly. The fixture root lives
outside the OS temp dir because nono's Linux profile already grants write on
`/tmp` itself; a workspace under `/tmp` would make the grant assertion pass
without exercising the explicit policy. The fixture also keeps the workspace
outside its root: `TMPDIR` lives under the root, and the macOS default policy
grants `dirname(TMPDIR)` (the per-user temp/cache parent), so a workspace inside
the root would be writable on the default temp grant alone. `SandboxWorkspace`
asserts that no default writable path covers the workspace before each run.

This test exercises the filesystem grants directly. It does not invoke
`devintern worker add` or a scheduled automation; those command paths under
nono are covered by `tests/local/sandbox-workspace-grants-worker.test.ts`
(below).

Docker Sandboxes (`sbx`) stays optional. Its real-boundary test skips unless the
prerequisite below is present; the fail-closed test still runs by shadowing the
executable. `sbx` only runs agents pre-installed in its guest microVM and
ignores the host executable path, so the deterministic shell probe cannot
exercise its boundary; its coverage here is selection, doctor reporting, and
fail-closed behavior.

#### Optional real-provider prerequisites

- **nono**: `nono` on `PATH` (`nono --version` succeeds). Every real-nono
  boundary test, including the workspace grants, reports an explicit skip when
  nono is absent instead of falling back to an unsandboxed run.
- **Docker Sandboxes**: the `sbx` CLI signed in (`sbx login`) with a reachable
  daemon; `sbx ls` must succeed.

Removed providers (`srt`, `smolvm`) have no prerequisite and no boundary test:
the suite only asserts that selecting either one fails with a migration message
naming `nono` or `docker`.

The sandbox suite keeps the nono isolated `HOME` outside the OS temp directory:
nono's Linux profile grants a broad read on `/tmp`, and a home nested under
that grant makes nono refuse its own per-user deny rules. Real user homes are
normally outside `/tmp`, so the fixture mirrors that. Other providers use a
workspace-local isolated home.

#### Workspace grants under nono (`worker add`, automations)

`tests/local/sandbox-workspace-grants-worker.test.ts` runs the real built `devintern
worker` with `AGENT_SANDBOX=nono` and the deterministic fake agent. A prompt
marker (`E2ESANDBOXDELEGATE`) makes the sandboxed agent call the built CLI's
`worker add --repo --title --body --idempotency-key --json` against the same
workspace, the devintern-delegate skill's path. The test asserts the nested
enqueue exits 0, writes its prompt under `<workspace>/injected/` and its row in
`<workspace>/state/queue.db`, and that the worker then completes the delegated
task. In the same run the agent tries to write `workspace.toml`, `.env`, a file
directly under `repos/`, and a directory outside the workspace. Every one of
those writes must fail and leave the files unchanged. A scheduled automation
(marker `E2ESANDBOXAUTOMATIONWRITE`) then writes under `automations/<id>/`.
Nothing pre-creates `injected/`, `automations/` or `state/`. The worker creates
the first two at startup and the queue creates `state/`, which matters because
the grant lists only existing paths.

A second test runs the same probes with `AGENT_SANDBOX=none` and asserts that
the forbidden writes succeed there. That proves the nono denials are real and
not a fixture artifact. The nono test skips with a named reason when nono or
the built CLI is missing; the unsandboxed control needs only the built CLI.

Fixture layout notes. The whole fixture root (workspace plus `HOME`) lives
outside `/tmp`, because nono's Linux profile grants write on `/tmp`; if no
base outside the temp dir is creatable, the nono test fails with that reason
instead of a misleading denial assertion. `TMPDIR` is `<root>/tmp/T`, two levels
down, because the default policy grants the temp dir on Linux and its parent on
macOS (the `/var/folders/<x>/<hash>` dir above `T`); a shallower `TMPDIR` would
put the workspace under that grant. The test asserts no default grant contains
the workspace. The agent, the Bun runtime, the CLI bundle and the workspace are reachable
as top-level `$HOME` entries, the way a real install keeps them under `$HOME`.
nono's policy grants read on those entries and never write. The `repos/`
probe writes directly under `repos/` because the repo's own bare clone is the
task worktree's git common dir, which the default policy grants so `git
commit` works.

```sh
bun run --filter @getdevintern/code build
bun test packages/e2e/tests/local/sandbox-workspace-grants.test.ts packages/e2e/tests/local/sandbox-workspace-grants-worker.test.ts
```

### Sandbox providers across an `AGENT_HARNESS` failover chain

These tests cover the documented chain rules: `auto` decides per harness, a
worker skips a fallback the explicit provider cannot wrap, and interactive
(one-shot) runs use only the first entry. Every harness CLI is a local stub, so
no agent account or model call is involved.

| Test                                                                                                | File                                                      | Proves                                                                                                                                                                                                                                                                                                                                                                                                                      | Prerequisite                                                       |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| sandbox doctor decides auto per chain entry and warns when no provider wraps the fallback           | `tests/local/sandbox.test.ts`                             | With `AGENT_SANDBOX=auto`, `AGENT_HARNESS=claude-code,opencode` and nono removed from `PATH`, the doctor prints a per-harness "Next run": native for claude-code, an explicit unsandboxed warning for opencode. A ready stub `sbx` is never picked.                                                                                                                                                                         | built CLI only                                                     |
| sandbox doctor picks native for claude-code and nono for opencode in an auto chain                  | `tests/local/sandbox.test.ts`                             | Same chain with nono installed: native for claude-code, nono for opencode, docker never picked.                                                                                                                                                                                                                                                                                                                             | nono on `PATH` (skips otherwise)                                   |
| an explicit native provider skips an opencode fallback it cannot wrap in a worker chain             | `tests/local/sandbox-harness-chain-worker.test.ts`        | A real worker with `AGENT_SANDBOX=native` drops opencode at startup. When the claude-code stub hits a usage limit, the task is requeued with one `deferred` run, the claude-code window is persisted, nothing is pushed, and the opencode stub is never spawned (checked through its invocation log and the queue database).                                                                                                | built CLI only                                                     |
| a one-shot run with a chain fails closed on a first entry native cannot wrap                        | `tests/local/sandbox.test.ts`                             | `devintern <task.md> --sandbox native` with `AGENT_HARNESS=opencode,claude-code` (no `--create-pr`) exits non-zero with the provider/harness error. The claude-code stub is never spawned, opencode never receives an agent argv, and the repo is unchanged.                                                                                                                                                                | built CLI only                                                     |
| an auto worker chain runs claude-code under native and fails over to opencode under nono            | `tests/local/sandbox-auto-chain-worker.test.ts`           | A real worker with `AGENT_SANDBOX=auto`: the claude-code agent run carries native's `--settings` file with the sandbox enabled and hits a usage limit; the worker fails over and the opencode run (with `NONO_CAP_FILE` set) completes and pushes. The doctor in the same environment names native and nono.                                                                                                                | nono on `PATH` and able to start (skips with the reason otherwise) |
| an auto worker chain runs opencode unsandboxed with a warning when nono is off PATH                 | `tests/local/sandbox-auto-chain-worker.test.ts`           | Same chain with nono filtered out of `PATH`: claude-code still runs under native; opencode completes without a nono marker and the worker log carries the documented `AGENT_SANDBOX=auto: no sandbox provider available ... running the agent unsandboxed` warning. The doctor reports the same unsandboxed decision.                                                                                                       | built CLI only                                                     |
| auto with an installed nono that cannot start never runs the agent under a sandbox it did not apply | `tests/local/sandbox-auto-preferred-cannot-start.test.ts` | A `nono` stub that answers `--version` but fails every `nono run`, `AGENT_HARNESS=opencode`: the doctor still says auto picks nono and shows nono's start error in the harness preflight; the one-shot run never spawns the agent without the unsandboxed warning, and the doctor's exit status matches the run's. Today the run fails closed with nono's error and the repo is unchanged (see Observed in the `auto` row). | built CLI only                                                     |

The one-shot test does not pass `--agent-path`, so each harness resolves its
own recording stub through `<HARNESS>_CLI_PATH`. With `--agent-path` the probe
agent would also answer the CLI's `--version` detection and edit the repo
before the sandbox check runs.

Both `auto` worker-chain tests reuse the worker fixture with a root outside
the OS temp dir and stubs under `$HOME/bin`, since nono's policy only grants
read on top-level `$HOME` entries. Each harness stub appends one line per spawn
saying whether it was the `--version` probe, whether nono's `NONO_CAP_FILE`
marker was set, and whether the argv carried a native `--settings` file with
`sandbox.enabled`. A ready stub `sbx` logs every subcommand, and the test
requires that only `ls`/`version` were called. A passing `bwrap` stub keeps
native detection independent of the host's user namespaces. The nono variant
skips with a named reason when nono is missing, when the test already runs
inside a nono sandbox (`NONO_CAP_FILE` set, since nono cannot nest), when no
fixture base outside the OS temp dir is writable, or when a `nono run -- true`
probe with an isolated home fails (another outer sandbox).

The cannot-start test shadows the real `nono` and `sbx` with stubs and does not
pass `--agent-path`, so opencode resolves through `OPENCODE_CLI_PATH`.

```sh
bun run --filter @getdevintern/code build
bun run --filter @devintern/e2e test
```

### Worker sandbox fail-closed tests

- `tests/local/sandbox-auto-preferred-cannot-start-worker.test.ts` and `tests/local/sandbox-docker-chain-worker.test.ts`: run with `bun run --filter @devintern/e2e test` after `bun run --filter @getdevintern/code build`. They start the real built worker with stub `nono`, `sbx`, `bwrap`, and harness CLIs on `PATH`; no real sandbox binary, agent account, or network is needed. The docker test keeps its fixture root outside the OS temp dir because docker refuses `/tmp` worktrees.
