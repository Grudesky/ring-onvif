#!/bin/sh
set -eu
if [ "$(id -u)" -eq 0 ]; then
  echo "Run preparation as your regular user, not root." >&2
  exit 1
fi
[ "$(uname -s)" = Darwin ] || { echo "macOS is required." >&2; exit 1; }
[ "$(sw_vers -productVersion | cut -d. -f1)" -ge 14 ] || { echo "macOS 14 or newer is required." >&2; exit 1; }
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
version=22.23.5
case "$(uname -m)" in
  x86_64) arch=x64; checksum=c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422 ;;
  arm64) arch=arm64; checksum=e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d ;;
  *) echo "Unsupported Mac architecture." >&2; exit 1 ;;
esac
if [ ! -d runtime ]; then
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/ring-onvif-node.XXXXXXXX")
  archive="$scratch/node.tar.gz"
  trap 'rm -f "$archive"; rmdir "$scratch"' EXIT HUP INT TERM
  curl --fail --location --proto '=https' --tlsv1.2 \
    "https://nodejs.org/dist/v$version/node-v$version-darwin-$arch.tar.gz" -o "$archive"
  printf '%s  %s\n' "$checksum" "$archive" | shasum -a 256 -c -
  mkdir runtime
  tar -xzf "$archive" --strip-components=1 -C runtime
fi
actual=$("$root/runtime/bin/node" -p 'process.versions.node + " " + process.arch')
[ "$actual" = "$version $arch" ] || { echo "Private Node runtime does not match the pinned version and target architecture." >&2; exit 1; }
PATH="$root/runtime/bin:$PATH"
export PATH
npm ci --omit=dev --ignore-scripts
[ -f dist/index.js ] || { echo "Use a built release archive, not an unbuilt source checkout." >&2; exit 1; }
node dist/index.js --help
echo "Prepared without changing system Node or Homebridge."
echo "Next, run the administrator install command documented in README.md."
