#!/usr/bin/env bash
# Prepare one assigned checkout on a managed Linux setup Computer.
set -euo pipefail
umask 077
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $# == 2 ]] || fail 'Expected the selected clone URL and assigned checkout directory.'
url=$1
dest=$2
host='[a-zA-Z0-9._-]+'
repo_path='[a-zA-Z0-9.+_@:/-]+'
[[ "$url" =~ ^https://$host(:[0-9]+)?/$repo_path$ ]] || fail 'Expected the selected, credential-free HTTPS SCM URL.'
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE
root="$HOME/repos"
relative=${dest#"$root/"}
parent=${dest%/*}
name=${dest##*/}
[[ "$relative" != "$dest" && "$relative" =~ ^[a-zA-Z0-9+._-]+(/[a-zA-Z0-9+._-]+)*$ && "/${relative,,}/" != */.git/* ]] ||
  fail 'Expected the assigned path under the Computer repository directory.'
[[ "$(realpath -m -- "$dest")" == "$dest" ]] || fail 'Assigned checkout path is not canonical.'
mkdir -p -- "$parent"
cd -P -- "$parent"
[[ "$PWD" == "$parent" ]] || fail 'Checkout parent changed.'

# The kernel releases the lock when its last owner exits, including on Stop.
# Other selected repositories have their own locks and may clone in parallel.
locks="$HOME/.cache/factory-setup-checkouts"
[[ "$(realpath -m -- "$locks")" == "$locks" ]] || fail 'Checkout lock directory is not canonical.'
mkdir -p -- "$locks"
lock=$(printf %s "$dest" | sha256sum)
lock="$locks/${lock%% *}"
[[ ! -L "$lock" && ( ! -e "$lock" || -f "$lock" ) ]] || fail 'Checkout lock path is not a regular file.'
exec 9>>"$lock"
flock -x 9

# Compare every raw fetch URL: `--get` returns the last, but Git fetches the first.
matches_checkout() {
  local dir=$1
  [[ ! -L "$dir" && -d "$dir/.git" && ! -L "$dir/.git" && -f "$dir/.git/index" && ! -L "$dir/.git/index" ]] &&
    [[ "$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null)" == "$dir" ]] &&
    git -C "$dir" config --local --null --get-all remote.origin.url 2>/dev/null | cmp -s - <(printf '%s\0' "$url") &&
    git -C "$dir" rev-parse --verify 'HEAD^{commit}' >/dev/null 2>&1 &&
    git --no-optional-locks -C "$dir" ls-files --cached -z >/dev/null 2>&1
}
if [[ -e "$name" || -L "$name" ]]; then
  matches_checkout "$dest" || fail 'Assigned destination is not a complete checkout of the selected repository; it was not changed.'
  printf 'Reusing the selected checkout.\n'
  exit 0
fi

stage=$(mktemp -d -- .factory-checkout.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
printf 'Cloning the selected repository.\n'
GIT_TERMINAL_PROMPT=0 git clone --quiet --depth=1 -- "$url" "$stage/repo" >/dev/null 2>&1 ||
  fail 'Clone failed. Check repository access and network connectivity, then retry.'
matches_checkout "$parent/$stage/repo" || fail 'The clone did not produce the expected checkout.'
if ! mv -nT -- "$stage/repo" "$name" || [[ -e "$stage/repo" ]] || ! matches_checkout "$dest"; then
  fail 'Assigned checkout changed before the clone could be published.'
fi
printf 'Prepared the selected checkout.\n'
