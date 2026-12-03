#!/usr/bin/env bash
# Agent sandboxes on a real Ubuntu VM with the AppArmor user-namespace
# restriction on (Ubuntu 23.10+ default). Run by .github/workflows/linux-sandbox.yml
# on a GitHub-hosted ubuntu-24.04 runner; needs passwordless sudo, the built
# CLI (packages/code/dist), and the Codex CLI on PATH.
#
# Not a Docker test on purpose: the restriction is a host-kernel setting, and
# Docker's seccomp profile blocks user namespaces for a different reason.
#
# Scenarios:
#   A. restricted, only Codex's bundled bwrap   -> Codex's sandbox fails, DevIntern says so
#   B. restricted, distro bubblewrap only       -> still fails (the package alone is not enough)
#   C. restricted, bwrap-userns-restrict loaded -> works (the documented fix)
#   D. restricted, no fix, AGENT_SANDBOX=nono   -> codex runs inside nono with its own sandbox off;
#      read-only runs stay read-only (enforced by nono)
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
CLI=(bun "$ROOT/packages/code/dist/index.js")
WORK=$(mktemp -d)
cd "$WORK" && git init -q
FAILURES=0
OUT="$WORK/.last-output"

run() { # label, command... ; output in $OUT, exit code in $CODE
  echo "::group::$1"
  shift
  echo "+ $*"
  "$@" >"$OUT" 2>&1
  CODE=$?
  cat "$OUT"
  echo "exit=$CODE"
  echo "::endgroup::"
}
check() { # description, condition (0 = pass)
  if [ "$2" -eq 0 ]; then echo "✅ $1"; else echo "::error::❌ $1"; FAILURES=$((FAILURES + 1)); fi
}
expect_exit() { [ "$CODE" -eq "$1" ]; check "$2 (exit $CODE, want $1)" $?; }
expect_fail() { [ "$CODE" -ne 0 ]; check "$1 (exit $CODE, want non-zero)" $?; }
expect_text() { grep -qF -- "$1" "$OUT"; check "$2" $?; }

WRITE='echo hi > written && cat written'
WW=(-c 'sandbox_mode="workspace-write"' -c sandbox_workspace_write.network_access=true
  -c features.network_proxy.enabled=true -c features.network_proxy.allow_local_binding=true
  -c 'features.network_proxy.domains={ "*" = "allow" }')
devintern_sandbox() { env AGENT_SANDBOX="$1" AGENT_HARNESS=codex "${CLI[@]}" sandbox; }

run "environment" sh -c '. /etc/os-release; echo "$PRETTY_NAME, kernel $(uname -r)"; codex --version; sysctl kernel.apparmor_restrict_unprivileged_userns'
sudo sysctl -qw kernel.apparmor_restrict_unprivileged_userns=1
sudo apt-get remove -y -qq bubblewrap >/dev/null 2>&1 || true

echo "=== A: restriction on, Codex's bundled bwrap only ==="
run "A codex sandbox" codex sandbox "${WW[@]}" -- sh -c "$WRITE"
expect_fail "A: Codex's own sandbox fails"
expect_text "RTM_NEWADDR" "A: with the AppArmor userns error"
run "A devintern sandbox native" devintern_sandbox native
expect_exit 1 "A: native is reported unusable"
expect_text "Ubuntu's AppArmor blocks unprivileged user namespaces for bwrap" "A: with the AppArmor fix"
run "A devintern sandbox none" devintern_sandbox none
expect_exit 1 "A: none + codex fails the next run"
expect_text "codex runs every command in its own sandbox, which cannot start on this host" "A: and says why"

echo "=== B: distro bubblewrap, no AppArmor profile ==="
sudo apt-get update -qq >/dev/null
sudo apt-get install -y -qq bubblewrap apparmor-profiles >/dev/null
run "B codex sandbox" codex sandbox "${WW[@]}" -- sh -c "$WRITE"
expect_fail "B: the bubblewrap package alone does not help"

echo "=== C: documented fix (bwrap-userns-restrict) ==="
PROFILE=/usr/share/apparmor/extra-profiles/bwrap-userns-restrict
[ -f "$PROFILE" ]
check "C: $PROFILE ships with apparmor-profiles" $?
sudo install -m 0644 "$PROFILE" /etc/apparmor.d/
run "C load profile" sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
expect_exit 0 "C: profile loads"
run "C codex sandbox read-only" codex sandbox -- true
expect_exit 0 "C: Codex read-only sandbox works"
run "C codex sandbox workspace-write" codex sandbox "${WW[@]}" -- sh -c "$WRITE"
expect_exit 0 "C: Codex workspace-write sandbox works"
expect_text "hi" "C: the sandboxed command wrote to the working directory"
run "C devintern sandbox native" devintern_sandbox native
expect_exit 0 "C: native is reported usable"

echo "=== D: no fix, AGENT_SANDBOX=nono ==="
sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict >/dev/null 2>&1 || true
sudo rm -f /etc/apparmor.d/bwrap-userns-restrict
sudo apt-get remove -y -qq bubblewrap >/dev/null 2>&1 || true
run "D install nono" sh -c 'curl -fsSL https://nono.sh/install.sh | sh'
export PATH="$HOME/.local/bin:$HOME/.nono/bin:$PATH"
run "D nono pull codex" nono pull nolabs-ai/codex
run "D devintern sandbox nono" devintern_sandbox nono
expect_exit 0 "D: nono is usable for codex"
expect_text "DevIntern turns it off inside nono" "D: says codex's own sandbox is turned off"
# What DevIntern runs, through spawnAgent and the nono provider. The working
# directory lives under $HOME like real worktrees (~/.devintern/worktrees);
# nono's base profile keeps /tmp writable, so read-only can't hold there.
NONO_WORK="$HOME/devintern-sandbox-smoke"
rm -rf "$NONO_WORK" && mkdir -p "$NONO_WORK" && git -C "$NONO_WORK" init -q
run "D codex write run under nono" bun "$ROOT/packages/e2e/scripts/nono-codex-nested.ts" "$NONO_WORK" write
expect_exit 0 "D: a codex run under nono can run commands"
expect_text "write-ok" "D: and write to the working directory"
run "D codex read-only run under nono" bun "$ROOT/packages/e2e/scripts/nono-codex-nested.ts" "$NONO_WORK" read-only
expect_exit 0 "D: a read-only codex run under nono can run commands"
expect_text "read-ok" "D: and read the working directory"
expect_text "write-blocked" "D: but not write to it"
[ ! -e "$NONO_WORK/blocked.txt" ]
check "D: nothing was written by the read-only run" $?
# Informational: Codex's own sandbox nested in nono (why DevIntern turns it off).
run "D codex own sandbox nested in nono (info)" bun "$ROOT/packages/e2e/scripts/nono-codex-nested.ts" "$NONO_WORK" raw-nested
echo "raw nested exit=$CODE (non-zero expected today)"

if [ "$FAILURES" -gt 0 ]; then
  echo "::error::$FAILURES check(s) failed"
  exit 1
fi
echo "All sandbox checks passed."
