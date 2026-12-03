#!/bin/sh
set -eu
[ "$(id -u)" -eq 0 ] || { echo "Administrator installation is required; see README.md." >&2; exit 1; }
[ "$(uname -s)" = Darwin ] || { echo "macOS is required." >&2; exit 1; }
[ "$#" -eq 2 ] && [ "$1" = --user ] || { echo "Usage: install-macos.sh --user SERVICE_USER" >&2; exit 1; }
user=$2
case "$user" in ''|*[!A-Za-z0-9._-]*) echo "Invalid service user." >&2; exit 1 ;; esac
[ "$(id -u "$user")" -ne 0 ] || { echo "The service must not run as root." >&2; exit 1; }
group=$(id -gn "$user")
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
node="$root/runtime/bin/node"
[ -x "$node" ] && [ -f "$root/dist/index.js" ] && [ -d "$root/node_modules" ] || { echo "Run prepare-macos.sh first." >&2; exit 1; }
version=$("$node" -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1])).version)' "$root/package.json")
case "$version" in ''|*[!0-9.]*) echo "Invalid release version." >&2; exit 1 ;; esac
base="/Library/Application Support/RingONVIF"
release="$base/releases/$version"
plist=/Library/LaunchDaemons/org.ring-onvif.service.plist
label=org.ring-onvif.service
if [ -e "$base/state/credentials.json" ]; then
  [ "$(stat -f %Su "$base/state/credentials.json")" = "$user" ] || { echo "Existing credentials belong to another user. No changes made." >&2; exit 1; }
fi
[ ! -e "$release" ] || { echo "This release is already installed. No files changed." >&2; exit 1; }
if [ -e "$base/current" ] && [ ! -L "$base/current" ]; then
  echo "Refusing to replace an unexpected current directory." >&2
  exit 1
fi
if [ -e /usr/local/bin/ring-onvif ] || [ -L /usr/local/bin/ring-onvif ]; then
  [ "$(readlink /usr/local/bin/ring-onvif)" = "$base/current/scripts/control.sh" ] || { echo "An unrelated ring-onvif command exists." >&2; exit 1; }
fi
if ! launchctl print "system/$label" >/dev/null 2>&1; then
  if lsof -nP -iTCP:9080 -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Admin port 9080 is already occupied. No services were stopped." >&2
    exit 1
  fi
fi
install -d -m 755 "$base/releases" "$release" /usr/local/bin
for item in dist public scripts runtime node_modules; do cp -R "$root/$item" "$release/$item"; done
cp "$root/package.json" "$root/LICENSE" "$root/UPSTREAM.md" "$release/"
chown -R root:wheel "$release"
chmod -R go-w "$release"
install -d -m 700 -o "$user" -g "$group" "$base/state"
"$node" "$root/scripts/launchd.mjs" --generate "$user" > "$release/service.plist"
plutil -lint "$release/service.plist"
if launchctl print "system/$label" >/dev/null 2>&1; then launchctl bootout "system/$label"; fi
install -m 644 -o root -g wheel "$release/service.plist" "$plist"
ln -sfn "releases/$version" "$base/current"
ln -sfn "$base/current/scripts/control.sh" /usr/local/bin/ring-onvif
launchctl enable "system/$label"
launchctl bootstrap system "$plist"
curl --fail --silent --retry 15 --retry-delay 1 --retry-connrefused http://127.0.0.1:9080/ >/dev/null
echo "Ring ONVIF installed and responding on loopback port 9080."
echo "It runs as $user at boot, independently of Homebridge. New state starts with exports disabled."
echo "Run ring-onvif --admin-key privately as $user, then open the UI through an SSH tunnel."
