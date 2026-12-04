#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH="/opt/homebrew/opt/node@24/bin:/usr/local/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
release=$(pwd -P)
base="$HOME/.local/share/trygr"
label=local.trygr.bridge
uid=$(id -u)
user=$(id -un)
group=$(id -gn)
domain=system
plist="/Library/LaunchDaemons/$label.plist"
agent="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p "$base/state" "$base/logs" "$(dirname "$agent")"
mkdir "$base/deploy.lock" || { echo 'Another deployment holds deploy.lock' >&2; exit 1; }
trap 'rmdir "$base/deploy.lock"' EXIT
launchctl print "$domain" >/dev/null
node -e 'if(process.versions.node.split(".")[0] !== "24") throw Error("Node 24 required")'
test "$(redis-cli ping)" = PONG
if [[ ! -x "$base/kasa-env/bin/python" ]]; then python3 -m venv "$base/kasa-env"; fi
"$base/kasa-env/bin/python" -m pip install --disable-pip-version-check 'python-kasa==0.12.0'
"$base/kasa-env/bin/python" -m venv "$release/eufy-env"
"$release/eufy-env/bin/python" -m pip install --disable-pip-version-check 'eufy-omni-cloud[map] @ https://github.com/adamg23/Eufy-Omni/archive/a5eeb4333b8a32ffd3cf04068277cb889acab7fe.zip' 'protobuf>=7.36.0,<8' Pillow
"$release/eufy-env/bin/python" -m pip install --disable-pip-version-check 'paho-mqtt==2.1.0'
"$release/eufy-env/bin/python" -c 'import eufy_omni_cloud.account, eufy_omni_cloud.maprender'
npm ci --omit=dev --no-audit --no-fund
node -e 'require("ring-client-api"); require("tplink-smarthome-api")'
node - "$release" "$base" "$label" "$(command -v node)" "$user" "$group" "$PATH" > daemon.json <<'JS'
const [, , release, base, Label, nodePath, UserName, GroupName, Path] = process.argv;
console.log(JSON.stringify({
  Label, ProgramArguments: [nodePath, release + '/dist/app.js'],
  UserName, GroupName,
  EnvironmentVariables: { HOME: process.env.HOME, PATH: Path },
  WorkingDirectory: base + '/state', RunAtLoad: true, KeepAlive: true,
  ThrottleInterval: 15, Umask: 63,
  StandardOutPath: base + '/logs/bridge.log', StandardErrorPath: base + '/logs/error.log',
}));
JS
plutil -convert xml1 -o daemon.plist daemon.json
previous_daemon="$release/previous-daemon.plist"
previous_agent="$release/previous-agent.plist"
sudo -v
if [[ -f $agent ]]; then cp "$agent" "$previous_agent"; fi
if sudo test -f "$plist"; then
  sudo cp "$plist" "$previous_daemon"
  sudo chown "$user:$group" "$previous_daemon"
fi
if launchctl print "$domain/$label" >/dev/null 2>&1; then sudo launchctl bootout "$domain/$label"; fi
if launchctl print "gui/$uid/$label" >/dev/null 2>&1; then launchctl bootout "gui/$uid/$label"; fi
activate() {
  sudo install -o root -g wheel -m 600 "$1" "$plist.tmp" || return 1
  sudo mv "$plist.tmp" "$plist" || return 1
  for ((i=0;i<5;i++)); do
    sudo launchctl bootstrap "$domain" "$plist" && return 0
    sleep 1
  done
  return 1
}
healthy() {
  local service_domain=${1:-$domain} pid response
  for ((attempt=0; attempt<20; attempt++)); do
    pid=$(launchctl print "$service_domain/$label" | awk '$1 == "pid" {print $3; exit}') || true
    response=$(curl -fsS --max-time 2 http://127.0.0.1:3333/health 2>/dev/null) || response=''
    if [[ -n $pid && -n $response ]] && node -e 'try {let h=JSON.parse(process.argv[1]);process.exit(h.service==="trygr" && h.pid===Number(process.argv[2])?0:1)}catch{process.exit(1)}' "$response" "$pid"; then return 0; fi
    sleep 1
  done
  return 1
}
if activate "$release/daemon.plist" && healthy; then
  rm -f "$agent"
  ln -sfn "$release/scripts/matter.sh" "$base/matter.sh"
  ln -sfn "$release/scripts/set-secret.sh" "$base/set-secret.sh"
  echo "Trygr is running from $release"
  exit 0
fi
echo "Release failed health check. See $base/logs/error.log" >&2
sudo launchctl bootout "$domain/$label" 2>/dev/null || true
if [[ -f $previous_daemon ]]; then
  activate "$previous_daemon" && healthy || { echo 'Previous daemon release failed to restart' >&2; exit 1; }
  echo 'Previous daemon release restored' >&2
elif [[ -f $previous_agent ]]; then
  sudo rm -f "$plist"
  cp "$previous_agent" "$agent"
  launchctl bootstrap "gui/$uid" "$agent" && healthy "gui/$uid" || { echo 'Previous agent release failed to restart' >&2; exit 1; }
  echo 'Previous agent release restored' >&2
else
  sudo rm -f "$plist"
fi
exit 1
