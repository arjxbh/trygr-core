#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
target=${1:-${TRYGR_DEPLOY_HOST:?Supply a deployment host or set TRYGR_DEPLOY_HOST}}
if [[ ! $target =~ ^[[:alnum:]_][[:alnum:]_.@-]*$ ]]; then
  echo 'Expected an SSH hostname or user@hostname' >&2
  exit 1
fi
npm run check
remote_stage=$(ssh "$target" 'set -eu
  test "$(uname -s)" = Darwin
  umask 077
  base="$HOME/.local/share/trygr"
  mkdir -p "$base/releases"
  mktemp -d "$base/releases/build.XXXXXXXX"')
# Send only compiled code, manifests and host-side helper scripts.
tar --exclude='*.test.js' -czf - dist web package.json package-lock.json scripts/install-mac.sh scripts/set-secret.sh scripts/kasa_modern.py scripts/matter.sh scripts/eufy_x10.py scripts/ecoflow_river2.py |
  ssh "$target" "tar -xzf - -C '$remote_stage'"
# The installer now registers a system LaunchDaemon and needs a sudo password.
ssh -t "$target" "cd '$remote_stage' && exec bash scripts/install-mac.sh"
