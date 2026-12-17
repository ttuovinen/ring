#!/bin/sh
# Install ring from the latest GitHub Release (macOS and Linux).
#   curl -fsSL https://raw.githubusercontent.com/ttuovinen/ring/main/install.sh | sh
# Set RING_INSTALL_DIR to change the target (default ~/.local/bin).
set -eu

repo="ttuovinen/ring"
dir="${RING_INSTALL_DIR:-$HOME/.local/bin}"

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) echo "Unsupported OS: $(uname -s). Ring supports macOS and Linux (on Windows, use WSL)." >&2; exit 1 ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64 | amd64) arch=x64 ;;
  *) echo "Unsupported CPU: $(uname -m)" >&2; exit 1 ;;
esac

base="https://github.com/$repo/releases/latest/download"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
asset="ring-$os-$arch"

curl -fsSL "$base/$asset" -o "$tmp/$asset"
curl -fsSL "$base/SHA256SUMS" -o "$tmp/SHA256SUMS"
want="$(grep " $asset\$" "$tmp/SHA256SUMS" | cut -d' ' -f1)"
if command -v sha256sum >/dev/null 2>&1; then got="$(sha256sum "$tmp/$asset" | cut -d' ' -f1)"; else got="$(shasum -a 256 "$tmp/$asset" | cut -d' ' -f1)"; fi
[ -n "$want" ] && [ "$want" = "$got" ] || { echo "Checksum mismatch for $asset" >&2; exit 1; }

mkdir -p "$dir"
install -m 755 "$tmp/$asset" "$dir/ring"
echo "Installed ring $("$dir/ring" --version) to $dir/ring"
case ":$PATH:" in *":$dir:"*) ;; *) echo "Add $dir to your PATH to use it." ;; esac
