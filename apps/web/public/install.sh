#!/bin/sh
set -eu
umask 077
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-x86_64 ;;
  Linux-aarch64|Linux-arm64) platform=linux-aarch64 ;;
  Darwin-arm64) platform=macos-arm64 ;;
  Darwin-x86_64) platform=macos-x86_64 ;;
  *) echo "Unsupported system" >&2; exit 1 ;;
esac
base=https://github.com/LaytonGott/weight-index/releases/download/v0.1.1
asset=weight-index-$platform
bin="$HOME/.local/bin"
mkdir -p "$bin"
tmp=$(mktemp -d "$bin/.weight-index.XXXXXXXX")
trap 'rm -f "$tmp/$asset" "$tmp/SHA256SUMS.txt"; rmdir "$tmp"' EXIT
for file in "$asset" SHA256SUMS.txt; do
  curl -fsSL --proto '=https' --proto-redir '=https' "$base/$file" -o "$tmp/$file"
done
expected=$(awk -v f="$asset" '$2==f {print $1}' "$tmp/SHA256SUMS.txt")
if command -v sha256sum >/dev/null; then
  actual=$(sha256sum "$tmp/$asset")
else
  actual=$(shasum -a 256 "$tmp/$asset")
fi
[ "${#expected}" = 64 ] && [ "$expected" = "${actual%% *}" ] || { echo 'Checksum failed' >&2; exit 1; }
chmod 755 "$tmp/$asset"
mv -f "$tmp/$asset" "$bin/weight-index"
case "${SHELL:-}" in
  */zsh) profile="$HOME/.zshrc" ;;
  */bash) profile="$HOME/.bashrc" ;;
  *) profile="$HOME/.profile" ;;
esac
line='export PATH="$HOME/.local/bin:$PATH"'
case ":$PATH:" in
  *":$bin:"*) ;;
  *) grep -qxF "$line" "$profile" 2>/dev/null || printf '\n%s\n' "$line" >> "$profile" ;;
esac
echo 'Installed weight-index. Open a new terminal or run ~/.local/bin/weight-index --version.'
