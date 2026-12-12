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
#   ~/.local/opt/daemon/<version>/   zeron (the interface), zeron-engine, ui/,
#                                    plugins-builtin/, bin/droid; named and
#                                    marked as upstream's Linux package, which
#                                    the engine requires before it grants its
#                                    own plugins (crates/engine/src/plugins
#                                    `packaged_layout_matches_typed`)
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
install -m755 "$APP" "$STAGE/zeron"
install -m644 "$ROOT/dist/zeron.desktop" "$STAGE/zeron.desktop"
install -m755 "$ENGINE" "$STAGE/zeron-engine"
install -Dm755 "$DROID" "$STAGE/bin/droid"
install -m644 "$ROOT/dist/zeron.png" "$STAGE/daemon.png"
install -m644 "$ROOT/LICENSE" "$ROOT/THIRD_PARTY_NOTICES.md" "$STAGE/"
mkdir -p "$STAGE/licenses/fonts"
cp "$ROOT"/assets/fonts/licenses/* "$STAGE/licenses/fonts/"
cp "$ROOT"/apps/zgx/fonts/*-OFL.txt "$STAGE/licenses/fonts/"
cp "$ROOT/crates/voice/NOTICE.md" "$STAGE/licenses/parakeet-v3.txt"
rsync -a --exclude .zgx/ --exclude /tests/ --exclude .lock --exclude .DS_Store "$ROOT/apps/zgx/ui/" "$STAGE/ui/"
# (Dot-named files left out, as the engine's plugin hashing leaves them out:
# crates/engine/src/plugins/files.rs, scripts/package-linux.sh.)
rsync -a --exclude '.*' "$ROOT/apps/zgx/plugins-builtin/" "$STAGE/plugins-builtin/"
for dir in "$STAGE/plugins-builtin/"*/; do cp "$ROOT/apps/zgx/plugins-sdk/zeron.luau" "$dir/zeron.luau"; done
printf '%s\n' "$VERSION" >"$STAGE/zgx-package"
# The package manifest the interface requires on Linux before it starts
# (apps/zgx/src/main.rs `verify_packaged_resources`, crates/update
# `PACKAGE_MANIFEST_FILE`): every ui/ and plugins-builtin/ file with its
# SHA-256, and the engine's version; the plugins' digest must be the one the
# engine was built with. Same shape as scripts/package-linux.sh writes.
ENGINE_VERSION="$("$ENGINE" --version | sed -n 's/^zeron-engine //p')"
[[ -n "$ENGINE_VERSION" ]] || fail "cannot read the engine's version"
ENGINE_DIGEST="$("$ENGINE" --builtin-plugins-digest | tr -d '\r\n')"
[[ "$ENGINE_DIGEST" =~ ^[0-9a-f]{64}$ ]] || fail "$ENGINE didn't report a valid --builtin-plugins-digest (got '$ENGINE_DIGEST'); rebuild zeron-engine from this checkout"
python3 - "$STAGE" "$ENGINE_VERSION" "$ENGINE_DIGEST" <<'PY' || fail "package manifest"
import hashlib, json, os, struct, sys
stage, engine_version, engine_digest = sys.argv[1:4]
def files(base):
    out = []
    for d, _, names in os.walk(base):
        out += [os.path.relpath(os.path.join(d, n), base).replace(os.sep, "/") for n in names]
    return sorted(out, key=lambda s: s.encode())
def sha(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()
ui = os.path.join(stage, "ui")
plugins = os.path.join(stage, "plugins-builtin")
ids = sorted((n for n in os.listdir(plugins) if os.path.isdir(os.path.join(plugins, n))), key=lambda s: s.encode())
m = {
    "engine_version": engine_version,
    "ui": files(ui),
    "ui_sha256": {f: sha(os.path.join(ui, f)) for f in files(ui)},
    "builtins": {i: files(os.path.join(plugins, i)) for i in ids},
    "builtins_sha256": {i: {f: sha(os.path.join(plugins, i, f)) for f in files(os.path.join(plugins, i))} for i in ids},
}
h = hashlib.sha256(b"zeron-builtins-v1\n")
for i in ids:
    for f in sorted(m["builtins_sha256"][i], key=lambda s: s.encode()):
        for part in (i.encode(), f.encode(), m["builtins_sha256"][i][f].encode()):
            h.update(struct.pack("<Q", len(part)) + part)
if h.hexdigest() != engine_digest:
    sys.exit(f"built-in plugins digest {h.hexdigest()} isn't the engine's {engine_digest}: rebuild the engine from this checkout")
json.dump(m, open(os.path.join(stage, "package-manifest.json"), "w"), indent=2)
PY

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
exec "$HOME/.local/opt/daemon/current/zeron" "$@"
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
