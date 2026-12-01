#!/usr/bin/env bash
# Exploratory: record how Codex's sandbox, DevIntern's detection, and nono
# behave on a real Ubuntu VM with the AppArmor userns restriction on.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
CLI=(bun "$ROOT/packages/code/dist/index.js")
WORK=$(mktemp -d)
cd "$WORK" && git init -q

try() { # label, command...
  local label=$1; shift
  echo "::group::$label"
  echo "+ $*"
  "$@" 2>&1 | tail -40
  local code=${PIPESTATUS[0]}
  echo "exit=$code"
  echo "::endgroup::"
  echo "RESULT | $label | exit=$code" >> "$WORK/summary.txt"
}

WW=(-c 'sandbox_mode="workspace-write"' -c sandbox_workspace_write.network_access=true
    -c features.network_proxy.enabled=true -c features.network_proxy.allow_local_binding=true
    -c 'features.network_proxy.domains={ "*" = "allow" }')

scenario() { # name
  local n=$1
  try "$n: which bwrap" sh -c 'command -v bwrap; ls -l /usr/bin/bwrap 2>&1; true'
  try "$n: codex sandbox read-only" codex sandbox -- true
  try "$n: codex sandbox workspace-write" codex sandbox "${WW[@]}" -- sh -c 'echo hi > written && cat written'
  try "$n: devintern sandbox native/codex" env AGENT_SANDBOX=native AGENT_HARNESS=codex "${CLI[@]}" sandbox
  try "$n: devintern sandbox none/codex" env AGENT_SANDBOX=none AGENT_HARNESS=codex "${CLI[@]}" sandbox
}

try "env" sh -c 'uname -r; . /etc/os-release; echo $PRETTY_NAME; codex --version; sysctl kernel.apparmor_restrict_unprivileged_userns kernel.unprivileged_userns_clone 2>&1; dpkg -l | grep -E "bubblewrap|apparmor" ; ls /etc/apparmor.d | head -50'

sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1
sudo apt-get remove -y bubblewrap >/dev/null 2>&1 || true
scenario "A restricted, no system bwrap"

sudo apt-get update -qq >/dev/null
sudo apt-get install -y -qq bubblewrap >/dev/null
scenario "B restricted, distro bubblewrap only"

sudo apt-get install -y -qq apparmor-profiles >/dev/null
try "C profile present?" sh -c 'ls -l /usr/share/apparmor/extra-profiles/ | grep -i bwrap; ls -l /etc/apparmor.d | grep -i bwrap; true'
if [ -f /usr/share/apparmor/extra-profiles/bwrap-userns-restrict ]; then
  sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/
  try "C load profile" sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
fi
scenario "C restricted, bubblewrap + bwrap-userns-restrict"
try "C nono install" sh -c 'curl -fsSL https://nono.sh/install.sh | sh'
export PATH="$HOME/.local/bin:$HOME/.nono/bin:$PATH"
try "C nono run codex sandbox workspace-write (nested, profile loaded)" nono run --allow "$WORK" --allow "$HOME/.codex" -- codex sandbox "${WW[@]}" -- sh -c 'echo hi > written3'

# D: the community minimal profile (userns for /usr/bin/bwrap, unconfined)
if [ -f /etc/apparmor.d/bwrap-userns-restrict ]; then sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict || true; sudo rm -f /etc/apparmor.d/bwrap-userns-restrict; fi
sudo tee /etc/apparmor.d/bwrap >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
try "D load minimal profile" sudo apparmor_parser -r /etc/apparmor.d/bwrap
scenario "D restricted, bubblewrap + minimal unconfined userns profile"
sudo apparmor_parser -R /etc/apparmor.d/bwrap || true; sudo rm -f /etc/apparmor.d/bwrap

# E: nono, no profile, system bwrap removed (the customer's no-sudo path)
sudo apt-get remove -y bubblewrap >/dev/null 2>&1 || true
try "E nono version" nono --version
try "E nono pull codex" nono pull nolabs-ai/codex
try "E nono run plain" nono run --allow "$WORK" -- sh -c 'echo ok > nono-written && cat nono-written'
try "E nono run codex sandbox workspace-write (nested)" nono run --allow "$WORK" --allow "$HOME/.codex" -- codex sandbox "${WW[@]}" -- sh -c 'echo hi > written2'
try "E devintern sandbox nono/codex" env AGENT_SANDBOX=nono AGENT_HARNESS=codex "${CLI[@]}" sandbox

echo "===== SUMMARY ====="
cat "$WORK/summary.txt"
