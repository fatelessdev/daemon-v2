#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

TROOT="$WORK/root"
mkdir -p \
  "$TROOT/scripts" \
  "$TROOT/apps/zgx/target/release" \
  "$TROOT/target/release" \
  "$TROOT/droid/dist" \
  "$TROOT/assets" \
  "$TROOT/crates/voice"

cp "$ROOT/scripts/install-daemon-linux.sh" "$TROOT/scripts/install-daemon-linux.sh"
chmod 755 "$TROOT/scripts/install-daemon-linux.sh"

ln -s "$ROOT/apps/zgx/ui" "$TROOT/apps/zgx/ui"
ln -s "$ROOT/apps/zgx/plugins-builtin" "$TROOT/apps/zgx/plugins-builtin"
ln -s "$ROOT/apps/zgx/plugins-sdk" "$TROOT/apps/zgx/plugins-sdk"
ln -s "$ROOT/apps/zgx/fonts" "$TROOT/apps/zgx/fonts"
ln -s "$ROOT/assets/fonts" "$TROOT/assets/fonts"
ln -s "$ROOT/dist" "$TROOT/dist"
ln -s "$ROOT/LICENSE" "$TROOT/LICENSE"
ln -s "$ROOT/THIRD_PARTY_NOTICES.md" "$TROOT/THIRD_PARTY_NOTICES.md"
ln -s "$ROOT/crates/voice/NOTICE.md" "$TROOT/crates/voice/NOTICE.md"

cat >"$TROOT/apps/zgx/target/release/zeron-zgx" <<'STUB'
#!/bin/sh
case "${1:-}" in
  --version) echo "zeron 9.9.9"; exit 0 ;;
  *) exit 0 ;;
esac
STUB
chmod 755 "$TROOT/apps/zgx/target/release/zeron-zgx"

cat >"$TROOT/droid/dist/droid" <<'STUB'
#!/bin/sh
exit 0
STUB
chmod 755 "$TROOT/droid/dist/droid"

write_engine_stub() {
  local mode="$1" digest="${2:-}"
  cat >"$TROOT/target/release/zeron-engine" <<STUB
#!/bin/sh
# Multi-device controller for coding agents
case "\${1:-}" in
  --version) echo "zeron-engine 9.9.8"; exit 0 ;;
  --builtin-plugins-digest)
    case "$mode" in
      crash) echo "simulated engine crash" >&2; exit 1 ;;
      empty) exit 0 ;;
      digest) printf '%s\n' "$digest"; exit 0 ;;
    esac
    ;;
  *) exit 0 ;;
esac
STUB
  chmod 755 "$TROOT/target/release/zeron-engine"
}

# Compute the expected built-in plugins digest the same way the installer does.
STAGE_PLUGINS="$WORK/staged-plugins"
rsync -a --exclude '.*' "$ROOT/apps/zgx/plugins-builtin/" "$STAGE_PLUGINS/"
for dir in "$STAGE_PLUGINS/"*/; do
  cp "$ROOT/apps/zgx/plugins-sdk/zeron.luau" "$dir/zeron.luau"
done
VALID_DIGEST="$(python3 - "$STAGE_PLUGINS" <<'PY'
import hashlib, os, struct, sys
plugins = sys.argv[1]
def files(base):
    out = []
    for d, _, names in os.walk(base):
        out += [os.path.relpath(os.path.join(d, n), base).replace(os.sep, "/") for n in names]
    return sorted(out, key=lambda s: s.encode())
def sha(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()
ids = sorted((n for n in os.listdir(plugins) if os.path.isdir(os.path.join(plugins, n))), key=lambda s: s.encode())
h = hashlib.sha256(b"zeron-builtins-v1\n")
for i in ids:
    for f in files(os.path.join(plugins, i)):
        digest = sha(os.path.join(plugins, i, f))
        for part in (i.encode(), f.encode(), digest.encode()):
            h.update(struct.pack("<Q", len(part)) + part)
print(h.hexdigest())
PY
)"
WRONG_DIGEST="$(printf '%064d' 0)"

assert_refused() {
  local name="$1" mode="$2" digest="${3:-}"
  local home="$WORK/home-$name"
  mkdir -p "$home"
  write_engine_stub "$mode" "$digest"
  if HOME="$home" bash "$TROOT/scripts/install-daemon-linux.sh" >"$WORK/$name.log" 2>&1; then
    cat "$WORK/$name.log" >&2
    fail "$name: installer unexpectedly exited 0"
  fi
  [ -z "$(find "$home/.local/opt/daemon" -name package-manifest.json 2>/dev/null)" ] \
    || fail "$name: left package-manifest.json behind"
  [ ! -L "$home/.local/opt/daemon/current" ] && [ ! -e "$home/.local/opt/daemon/current" ] \
    || fail "$name: left current symlink behind"
  echo "ok: $name refused"
}

assert_refused crash crash
assert_refused empty empty
assert_refused wrong-digest digest "$WRONG_DIGEST"

home="$WORK/home-valid"
mkdir -p "$home"
write_engine_stub digest "$VALID_DIGEST"
HOME="$home" bash "$TROOT/scripts/install-daemon-linux.sh" >"$WORK/valid.log" 2>&1 \
  || { cat "$WORK/valid.log" >&2; fail "valid-digest: installer exited non-zero"; }
[ -f "$home/.local/opt/daemon/9.9.9/package-manifest.json" ] \
  || fail "valid-digest: missing package-manifest.json"
[ -L "$home/.local/opt/daemon/current" ] \
  && [ "$(readlink "$home/.local/opt/daemon/current")" = "9.9.9" ] \
  || fail "valid-digest: current symlink missing or wrong"
echo "ok: valid-digest installed"
