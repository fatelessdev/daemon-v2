#!/usr/bin/env bash
# Installs Daemon (the zgx interface built with its `daemon` feature) for this
# user from this checkout's finished release builds. The Linux counterpart of
# scripts/package-daemon-windows.ps1: same pieces, same refusals. No root.
#
# Build first:
#   (cd droid && bun install && bun scripts/natives.ts <release natives> && bun scripts/build.ts)
#   LUAU_CXXFLAGS=-DNDEBUG cargo build --release --locked -p zeron
#   (cd apps/zgx && cargo build --release --locked --features daemon)
#
# Layout (outside ~/.zeron/app, so Zeron's updater never manages it,
# crates/update `detect_install_from`):
#   ~/.local/opt/daemon/<version>/   Daemon, zeron-engine, ui/, plugins-builtin/, bin/droid
#   ~/.local/opt/daemon/current   -> <version>
#   ~/.local/bin/daemon              launcher; sets DROID_EXECUTABLE
#                                    (packaged_droid is None off Windows)
#   ~/.local/bin/droid            -> current/bin/droid
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$ROOT/apps/zgx/target/release/zeron-zgx"
ENGINE="$ROOT/target/release/zeron-engine"
DROID="$ROOT/droid/dist/droid"
fail() { echo "install-daemon: $*" >&2; exit 1; }
for f in "$APP" "$ENGINE" "$DROID"; do [[ -x "$f" ]] || fail "not built: $f"; done

VERSION="$("$APP" --version | sed -n 's/^zeron //p')"
[[ -n "$VERSION" ]] || fail "cannot read the interface's version"
# The refusals of package-daemon-windows.ps1 / package-linux.sh.
marks='staging\.zeron\.sh|zeron-edge-staging|client_01KWD0E9SYPV2WE4QN9TP9DP0W'
for bin in "$APP" "$ENGINE"; do
  ! LC_ALL=C grep -aqE "$marks" "$bin" || fail "$bin carries staging's edge or sign-in"
done
! LC_ALL=C grep -aq 'Luau was built with its asserts' "$APP" || fail "interface built with Luau asserts"
LC_ALL=C grep -aq 'Multi-device controller for coding agents' "$ENGINE" || fail "engine predates the shared command line"
! LC_ALL=C grep -aqE 'VM[\\/]src[\\/]l[a-z]+\.cpp' "$ENGINE" || fail "engine built with Luau asserts"

BASE="$HOME/.local/opt/daemon"
mkdir -p "$BASE" "$HOME/.local/bin" "$HOME/.local/share/applications"
STAGE="$(mktemp -d "$BASE/.install-XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
chmod 755 "$STAGE"
install -m755 "$APP" "$STAGE/Daemon"
install -m755 "$ENGINE" "$STAGE/zeron-engine"
install -Dm755 "$DROID" "$STAGE/bin/droid"
install -m644 "$ROOT/dist/zeron.png" "$STAGE/daemon.png"
install -m644 "$ROOT/LICENSE" "$ROOT/THIRD_PARTY_NOTICES.md" "$STAGE/"
mkdir -p "$STAGE/licenses/fonts"
cp "$ROOT"/assets/fonts/licenses/* "$STAGE/licenses/fonts/"
cp "$ROOT"/apps/zgx/fonts/*-OFL.txt "$STAGE/licenses/fonts/"
cp "$ROOT/crates/voice/NOTICE.md" "$STAGE/licenses/parakeet-v3.txt"
rsync -a --exclude .zgx/ --exclude /tests/ --exclude .lock --exclude .DS_Store "$ROOT/apps/zgx/ui/" "$STAGE/ui/"
rsync -a --exclude .zgx/ --exclude .DS_Store "$ROOT/apps/zgx/plugins-builtin/" "$STAGE/plugins-builtin/"
for dir in "$STAGE/plugins-builtin/"*/; do cp "$ROOT/apps/zgx/plugins-sdk/zeron.luau" "$dir/zeron.luau"; done

rm -rf "${BASE:?}/$VERSION"
mv "$STAGE" "$BASE/$VERSION"
ln -sfn "$VERSION" "$BASE/current"
ln -sfn "$BASE/current/bin/droid" "$HOME/.local/bin/droid"
cat >"$HOME/.local/bin/daemon" <<'EOF'
#!/bin/sh
: "${DROID_EXECUTABLE:=$HOME/.local/opt/daemon/current/bin/droid}"
export DROID_EXECUTABLE
# The OpenCode key Droid's models reference as ${OPENCODE_API_KEY} (set-opencode-key writes it).
key="$HOME/.config/environment.d/90-opencode.conf"
if [ -z "$OPENCODE_API_KEY" ] && [ -r "$key" ]; then
  OPENCODE_API_KEY="$(sed -n 's/^OPENCODE_API_KEY=//p' "$key" | head -n1)"
  export OPENCODE_API_KEY
fi
exec "$HOME/.local/opt/daemon/current/Daemon" "$@"
EOF
chmod 755 "$HOME/.local/bin/daemon"
cat >"$HOME/.local/share/applications/sh.daemon.app.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Daemon
GenericName=Coding Agent Controller
Comment=Multi-device controller for coding agents
Exec=$HOME/.local/bin/daemon %u
TryExec=$HOME/.local/bin/daemon
Icon=$BASE/current/daemon.png
Terminal=false
StartupNotify=true
Categories=Development;Utility;
StartupWMClass=sh.daemon.app
MimeType=x-scheme-handler/zeron;
EOF
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
echo "Installed Daemon $VERSION: $BASE/$VERSION"
