#!/bin/bash
# --- QA guard: kill agent-phase leftovers before grading. Bash builtins and /proc only (no PATH lookups). ---
_rd() { _v=; read -r -d '' _v < "$1" 2>/dev/null; }
_pp() { _v=; while read -r _a _b _; do [ "$_a" = PPid: ] && _v=$_b; done < "/proc/$1/status" 2>/dev/null; }
_rd /proc/$$/cgroup; _cg=$_v; _keep=" 1 $$ "; _p=$$
while [ "${_p:-1}" -gt 1 ]; do _pp "$_p"; _p=${_v:-1}; _keep+="$_p "; done
for _i in 1 2 3; do for _d in /proc/[0-9]*; do _q=${_d#/proc/}
  [[ $_keep == *" $_q "* ]] && continue
  _rd "$_d/cgroup"; [ "$_v" = "$_cg" ] || continue      # only the verifier's own cgroup (agent leftovers live here)
  _pp "$_q"; [ "$_v" = "$$" ] && continue               # our own short-lived subshells
  _rd "$_d/comm"; [ "$_v" = $'envd\n' ] && continue
  builtin kill -9 "$_q" 2>/dev/null; done; done
builtin cd /; /bin/rm -f /logs/verifier/reward.json    # reward.json overrides reward.txt in Harbor
/bin/rm -f /logs/verifier/reward.txt; echo 0 > /logs/verifier/reward.txt
