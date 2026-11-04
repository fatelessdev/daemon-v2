#!/usr/bin/env bash
# Usage: _audit/run-agent.sh <WP id> <cli> <model> <label>
# Runs one read-only audit agent from references/ and writes
# _audit/reports/<WP>-<label>.md (the report) and _audit/logs/<WP>-<label>.log.
set -u
wp=$1 cli=$2 model=$3 label=$4
cd "$(dirname "$0")/.." || exit 1
mkdir -p _audit/reports _audit/logs
out="_audit/reports/$wp-$label.md"
log="_audit/logs/$wp-$label.log"
prompt=$(cat "_audit/wp/$wp.md")

# waku/ and diri/ are owned by SYSTEM; trust them for this process only.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'

start=$(date +%s)
case $cli in
  codex)
    # The read-only sandbox's restricted token cannot start the Store-installed
    # pwsh, so shell commands fail; the JavaScript tool still reads files.
    prompt="Environment note: shell commands fail in this sandbox (CreateProcessAsUserW access denied). Read and search files with the node_repl JavaScript tool (Node's fs module: readFileSync, readdirSync, and a small recursive search you write yourself). Do this from the start rather than retrying the shell.

$prompt"
    codex exec -C "$(pwd -W)" -s read-only -m "$model" \
      -c model_reasoning_effort=high --skip-git-repo-check --ephemeral \
      -o "$out" "$prompt" > "$log" 2>&1 ;;
  claude)
    # The tool-list flags are variadic, so the prompt goes in on stdin.
    printf '%s' "$prompt" | claude -p --model "$model" --effort high \
      --allowedTools "Read Grep Glob Bash(git:*) Bash(ls:*) Bash(wc:*) Bash(find:*) Bash(rg:*) Bash(head:*) Bash(sed:*)" \
      --disallowedTools "Edit Write NotebookEdit" \
      > "$out" 2> "$log" ;;
  opencode)
    opencode run --agent plan -m "$model" "$prompt" > "$out" 2> "$log" ;;
  agy)
    agy --model "$model" --mode plan --dangerously-skip-permissions \
      -p="$prompt" > "$out" 2> "$log" ;;
  *) echo "unknown cli $cli" >&2; exit 2 ;;
esac
status=$?
echo "$wp $label exit=$status $(( $(date +%s) - start ))s $(wc -c < "$out" 2>/dev/null || echo 0) bytes" | tee -a _audit/logs/summary.txt
exit $status
