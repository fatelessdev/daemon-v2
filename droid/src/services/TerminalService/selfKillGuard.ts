import { execFile } from 'child_process';
import * as fs from 'fs';
import path from 'path';

import { logWarn } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

const GUARD_DIR_NAME = 'droid-self-kill-guard';
const GUARDED_TOOLS = ['pkill', 'killall'] as const;
const GUARD_PROBE_ENV = 'DROID_SELF_KILL_GUARD_PROBE';
const GUARD_PROBE_TIMEOUT_MS = 5_000;
/** Names the PID whose process chain the wrappers protect. */
const SELF_KILL_GUARD_PID_ENV = 'DROID_PROTECTED_PID';

/**
 * Installed as both `pkill` and `killall`. `pkill -f` matches whole command
 * lines, and Droid's own command line (or a wrapper's, such as
 * `sh -c 'droid "$@"' droid exec ... "<prompt>"`) often contains the very
 * pattern a command uses to stop its server, so a plain `pkill -f server.js`
 * would terminate the session. The wrapper works out which processes the same
 * invocation would signal, refuses when that includes the protected PID or one
 * of its ancestors, and otherwise `exec`s the real tool so output and exit
 * codes are unchanged.
 *
 * Execute runs each command as `bash -c '<command>'`, so `pkill -f server.js;
 * ...` also matches the shells running it, and procps pkill (unlike macOS
 * pkill) would end the command there. When pkill's selection includes those
 * shells, the wrapper leaves them out and signals the rest with `kill`,
 * exiting 1 when nothing is left, as pkill does for no match.
 *
 * pkill: `pgrep` shares pkill's selection options, so it lists the recipients
 * once option clusters are split and the options pgrep lacks, or that change
 * what it prints, are removed. When pgrep cannot evaluate the selection, the
 * wrapper refuses instead of treating that as no match.
 *
 * killall: psmisc's killall has no dry run, so the wrapper evaluates its
 * selection (names, regex, case, and user) for each protected process. It
 * ignores filters that only narrow a selection (process age, namespace,
 * SELinux context), which can over-refuse but cannot let a protected process
 * through. It refuses `-g` outright, because that signals whole process
 * groups, which can include Droid without any name matching it.
 *
 * This is a best-effort mitigation: absolute paths, `sudo`, and the shell's
 * `kill` builtin do not go through PATH. macOS pgrep and pkill already exclude
 * their own ancestors, which include Droid, unless given `-a`.
 */
const SELF_KILL_GUARD_SCRIPT = `#!/bin/sh
# Installed by Droid on the PATH of its Execute commands. Refuses a pkill or
# killall that would signal the Droid process running the command, or one of
# its ancestors, and otherwise runs the real tool with the same arguments.
[ -n "\${${GUARD_PROBE_ENV}:-}" ] && exit 0

tool=\${0##*/}

find_real() {
  _saved_ifs=$IFS
  IFS=:
  set -f
  for _dir in $PATH; do
    [ -n "$_dir" ] || _dir=.
    _candidate=$_dir/$1
    if [ -f "$_candidate" ] && [ -x "$_candidate" ] && ! [ "$_candidate" -ef "$0" ]; then
      case $_dir in
        */${GUARD_DIR_NAME}) continue ;;
      esac
      IFS=$_saved_ifs
      set +f
      printf '%s\\n' "$_candidate"
      return 0
    fi
  done
  IFS=$_saved_ifs
  set +f
  return 1
}

real=$(find_real "$tool") || {
  printf '%s: command not found\\n' "$tool" >&2
  exit 127
}

protected_pid=\${${SELF_KILL_GUARD_PID_ENV}:-}
case $protected_pid in
  '' | *[!0-9]*) exec "$real" "$@" ;;
esac

# Prints PID $1 and its ancestors, stopping before PID $2 when given.
ancestors() {
  _pid=$1
  _depth=0
  while [ -n "$_pid" ] && [ "$_pid" -gt 0 ] && [ "$_pid" != "$2" ] && [ "$_depth" -lt 64 ]; do
    printf '%s\\n' "$_pid"
    [ "$_pid" -eq 1 ] && break
    _pid=$(ps -o ppid= -p "$_pid" 2>/dev/null | tr -d ' ')
    case $_pid in *[!0-9]*) break ;; esac
    _depth=$((_depth + 1))
  done
}

proc_args() {
  ps -ww -o args= -p "$1" 2>/dev/null || ps -o args= -p "$1" 2>/dev/null
}

# Whether pkill should leave PID $1 out: it has exited, as the subshells that
# ran pgrep with this wrapper's argv have, or it is a subshell of one of the
# shells running this command, which keeps that shell's argv.
leave_out() {
  _cand=$1
  _args=$(proc_args "$_cand")
  [ -n "$_args" ] || return 0
  _depth=0
  while [ "$_depth" -lt 64 ]; do
    _cand=$(ps -o ppid= -p "$_cand" 2>/dev/null | tr -d ' ')
    [ -n "$_cand" ] && [ "$(proc_args "$_cand")" = "$_args" ] || return 1
    case $self_shells in *" $_cand "*) return 0 ;; esac
    _depth=$((_depth + 1))
  done
  return 1
}

is_signal_name() {
  _name=$(printf '%s' "\${1#-}" | tr '[:lower:]' '[:upper:]')
  _name=\${_name#SIG}
  case $_name in
    [0-9] | [0-9][0-9] | HUP | INT | QUIT | ILL | TRAP | ABRT | IOT | BUS | FPE | KILL | USR1 | SEGV | USR2 | PIPE | ALRM | TERM | STKFLT | CHLD | CLD | CONT | STOP | TSTP | TTIN | TTOU | URG | XCPU | XFSZ | VTALRM | PROF | WINCH | IO | POLL | PWR | SYS | EMT | INFO | LOST | RTMIN* | RTMAX*) return 0 ;;
  esac
  return 1
}

# Asks pgrep which processes this pkill would signal. Prints "unknown" when
# pgrep cannot evaluate the selection. Also prints +signal=ARG for each signal
# option as given, +unsupported=OPTION for an option that signalling with
# \`kill\` cannot honor, and +invalid for argv that leaving own shells out
# does not handle, which the real pkill then judges.
pkill_matches() {
  _options=1
  _value=
  _dash_signal=
  for _arg do
    shift
    case $_value in
      drop) _value=; continue ;;
      keep) _value=; set -- "$@" "$_arg"; continue ;;
      signal) _value=; printf '+signal=--signal=%s\\n' "$_arg"; continue ;;
    esac
    if [ "$_options" = 1 ]; then
      # procps pkill accepts a -SIGNAL option at any position, but only once;
      # it parses a later one as other options.
      case $_arg in
        -?*)
          if is_signal_name "$_arg"; then
            if [ -z "$_dash_signal" ]; then
              _dash_signal=1
              printf '+signal=%s\\n' "$_arg"
            else
              echo +invalid
            fi
            continue
          fi
          ;;
      esac
      case $_arg in
        --) _options=0 ;;
        -h | --help | -V | --version) return 0 ;;
        --signal) _value=signal; continue ;;
        --signal=*) printf '+signal=%s\\n' "$_arg"; continue ;;
        --queue) echo +unsupported=--queue; _value=drop; continue ;;
        # pkill-only options, options that make pgrep print counts or names in
        # place of PIDs, and newest/oldest, for which pgrep could pick one of
        # this wrapper's own processes rather than pkill's choice. None of
        # them can be honored when signalling with \`kill\`.
        --queue=* | --echo | --require-handler | --count | --newest | --oldest) printf '+unsupported=%s\\n' "\${_arg%%=*}"; continue ;;
        --full | --exact | --ignore-case | --ignore-ancestors | --logpidfile) ;;
        --pgroup* | --group* | --older* | --parent* | --session* | --terminal* | --euid* | --uid* | --pidfile* | --runstates* | --cgroup* | --ns | --ns=* | --nslist*) ;;
        --*) echo +invalid ;;
        -?*)
          # Split clusters such as -fe; a value-taking letter keeps the rest.
          _rest=\${_arg#-}
          _kept=
          while [ -n "$_rest" ]; do
            _c=\${_rest%"\${_rest#?}"}
            _rest=\${_rest#?}
            case $_c in
              c | e | H | n | o) echo "+unsupported=-$_c" ;;
              d | q)
                # -d is pgrep's output delimiter.
                if [ "$_c" = q ]; then echo +unsupported=-q; else echo +invalid; fi
                [ -n "$_rest" ] || _value=drop
                _rest=
                ;;
              [FgGMNOPrstuU])
                _kept=$_kept$_c$_rest
                [ -n "$_rest" ] || _value=keep
                _rest=
                ;;
              A | f | i | L | x) _kept=$_kept$_c ;;
              *)
                echo +invalid
                _kept=$_kept$_c
                ;;
            esac
          done
          [ -n "$_kept" ] && set -- "$@" "-$_kept"
          continue
          ;;
      esac
    fi
    set -- "$@" "$_arg"
  done
  [ -z "$_value" ] || echo +invalid
  _pgrep=$(find_real pgrep) || {
    echo unknown
    return 0
  }
  _found=$("$_pgrep" "$@" 2>/dev/null)
  case $? in
    0) ;;
    1) return 0 ;;
    *)
      echo unknown
      return 0
      ;;
  esac
  printf '%s\\n' "$_found" | while read -r _match _ignored; do
    case $_match in
      '' | *[!0-9]*) echo unknown ;;
      *) echo "$_match" ;;
    esac
  done
}

process_names() {
  _comm=$(ps -o comm= -p "$1" 2>/dev/null)
  _comm=\${_comm#-}
  printf '%s\\n' "\${_comm##*/}"
  _args=$(ps -o args= -p "$1" 2>/dev/null)
  _argv0=\${_args%% *}
  _argv0=\${_argv0#-}
  printf '%s\\n' "\${_argv0##*/}"
}

# Whether killall's selection includes PID $1; the other arguments are the
# name operands.
killall_selects() {
  _candidate=$1
  shift
  if [ -n "$_user" ]; then
    [ "$(ps -o uid= -p "$_candidate" 2>/dev/null | tr -d ' ')" = "$_uid" ] || return 1
  fi
  # Without names, killall -u selects every process the user owns.
  [ "$#" -gt 0 ] || return 0
  # psmisc killall matches a name containing "/" against the executable file.
  for _wanted do
    case $_wanted in
      */*) [ "$_wanted" -ef "/proc/$_candidate/exe" ] && return 0 ;;
    esac
  done
  for _proc_name in $(process_names "$_candidate"); do
    for _wanted do
      if [ "$_regex" = 1 ]; then
        if [ "$_icase" = 1 ]; then
          printf '%s\\n' "$_proc_name" | grep -Eiq -- "$_wanted" 2>/dev/null && return 0
        else
          printf '%s\\n' "$_proc_name" | grep -Eq -- "$_wanted" 2>/dev/null && return 0
        fi
      elif [ "$_icase" = 1 ]; then
        [ "$(printf '%s' "$_proc_name" | tr '[:upper:]' '[:lower:]')" = "$(printf '%s' "$_wanted" | tr '[:upper:]' '[:lower:]')" ] && return 0
      elif [ "$_proc_name" = "$_wanted" ]; then
        return 0
      fi
    done
  done
  return 1
}

# Prints each protected process that this killall would signal, or "unknown"
# for -g.
killall_matches() {
  _regex=0
  _icase=0
  _group=0
  _user=
  _options=1
  _value=
  for _arg do
    shift
    if [ -n "$_value" ]; then
      [ "$_value" = u ] && _user=$_arg
      _value=
      continue
    fi
    if [ "$_options" = 1 ]; then
      case $_arg in
        --) _options=0; continue ;;
        --regexp) _regex=1; continue ;;
        --ignore-case) _icase=1; continue ;;
        --process-group) _group=1; continue ;;
        --user=*) _user=\${_arg#*=}; continue ;;
        --user) _value=u; continue ;;
        --signal | --ns | --context | --older-than | --younger-than) _value=-; continue ;;
        --*) continue ;;
        -?*)
          is_signal_name "$_arg" && continue
          _rest=\${_arg#-}
          while [ -n "$_rest" ]; do
            _c=\${_rest%"\${_rest#?}"}
            _rest=\${_rest#?}
            case $_c in
              r) _regex=1 ;;
              # macOS: a case-insensitive regex.
              m) _regex=1; _icase=1 ;;
              I) _icase=1 ;;
              g) _group=1 ;;
              # These take a value: the rest of the cluster or the next argument.
              c | n | o | s | t | u | y | Z)
                if [ -z "$_rest" ]; then
                  _value=$_c
                elif [ "$_c" = u ]; then
                  _user=$_rest
                fi
                _rest=
                ;;
            esac
          done
          continue
          ;;
      esac
    fi
    set -- "$@" "$_arg"
  done
  [ "$#" -gt 0 ] || [ -n "$_user" ] || return 0
  if [ "$_group" = 1 ]; then
    echo unknown
    return 0
  fi
  if [ -n "$_user" ]; then
    case $_user in
      *[!0-9]*) _uid=$(id -u "$_user" 2>/dev/null) || return 0 ;;
      *) _uid=$_user ;;
    esac
  fi
  for _protected in $(ancestors "$protected_pid"); do
    killall_selects "$_protected" "$@" && printf '%s\\n' "$_protected"
  done
}

# Matches are word-split below, and a +signal= value must not glob.
set -f
case $tool in
  pkill) matches=$(pkill_matches "$@") ;;
  killall) matches=$(killall_matches "$@") ;;
  *) matches= ;;
esac

_has_pid=
for _match in $matches; do
  case $_match in +* | "$$") ;; *) _has_pid=1 ;; esac
done
[ -n "$_has_pid" ] || exec "$real" "$@"

if [ -n "$matches" ]; then
  for _match in $matches; do
    [ "$_match" = unknown ] || continue
    printf '%s: refusing to run: cannot tell whether these options would also signal the Droid process running this command (PID %s). Use simpler options, or signal processes this shell started with \`pkill -P $$ ...\` or \`kill <pid>\`.\\n' "$tool" "$protected_pid" >&2
    exit 1
  done
  for _pid in $(ancestors "$protected_pid"); do
    for _match in $matches; do
      [ "$_match" = "$_pid" ] || continue
      if [ "$_pid" = "$protected_pid" ]; then
        printf '%s: refusing to run: this would also signal the Droid process running this command (PID %s). Narrow the pattern, or signal processes this shell started with \`pkill -P $$ ...\` or \`kill <pid>\`.\\n' "$tool" "$_pid" >&2
      else
        printf '%s: refusing to run: this would also signal PID %s, an ancestor of the Droid process running this command (PID %s). Narrow the pattern, or signal processes this shell started with \`pkill -P $$ ...\` or \`kill <pid>\`.\\n' "$tool" "$_pid" "$protected_pid" >&2
      fi
      exit 1
    done
  done
fi

[ "$tool" = pkill ] || exec "$real" "$@"

self_shells=" $(ancestors "$PPID" "$protected_pid" | tr '\\n' ' ') "
# Subshells of those shells, such as the foreground supervisor's owner
# watcher, carry the command text too. macOS pkill skips only ancestors.
own_children=" $("$(find_real pgrep)" -P "$(echo $self_shells | tr ' ' ',')" 2>/dev/null | tr '\\n' ' ') "
signal=
signal_args=
long_signal=
invalid=
unsupported=
targets=
own_matched=0
for _match in $matches; do
  case $_match in
    +signal=*)
      # --signal overrides -SIGNAL, and the last --signal wins.
      _sig=\${_match#+signal=}
      signal_args="$signal_args $_sig"
      case $_sig in
        --signal=*) signal=$_sig; long_signal=1 ;;
        *) [ -n "$long_signal" ] || signal=$_sig ;;
      esac
      ;;
    +invalid) invalid=1 ;;
    +unsupported=*) unsupported=\${_match#+unsupported=} ;;
    "$$" | unknown) ;;
    *)
      case $self_shells in *" $_match "*) own_matched=1; continue ;; esac
      case $own_children in
        *" $_match "*) leave_out "$_match" && { own_matched=1; continue; } ;;
      esac
      targets="$targets $_match"
      ;;
  esac
done
[ "$own_matched" = 1 ] || exec "$real" "$@"

# Argv that the real pkill would reject goes to it, so it fails as usual. A
# name longer than any comm cannot match the signal check.
[ -z "$invalid" ] || exec "$real" "$@"
for _sig in $signal_args; do
  "$real" "$_sig" -x droid-self-kill-guard-signal-check >/dev/null 2>&1
  [ "$?" = 1 ] || exec "$real" "$@"
done
if [ -n "$signal" ]; then
  signal=\${signal#--signal=}
  signal=\${signal#-}
  case $signal in
    [0-9]*[!0-9]*) exec "$real" "$@" ;;
    *[!0-9]*) ;;
    *) kill -l "$signal" >/dev/null 2>&1 || exec "$real" "$@" ;;
  esac
fi

if [ -n "$unsupported" ]; then
  printf 'pkill: refusing to run: the pattern also matches the shell running this command, and %s cannot be applied while leaving that shell out. Drop %s, keep the pattern out of the command text (for example \`pkill -f "[s]erver.js"\`), or use \`kill <pid>\`.\\n' "$unsupported" "$unsupported" >&2
  exit 1
fi

signal=$(printf '%s' "\${signal:-TERM}" | tr '[:lower:]' '[:upper:]')
signal=\${signal#SIG}
# leave_out judges a target by its argv now, but pgrep selected it earlier.
# A subshell of the shells running this command that pgrep caught before it
# exec'd (such as the owner watcher's sleep) is judged by the program it
# became, which no longer carries the command text. Selecting again once
# every target is judged keeps both readings on the same side of any exec,
# so only processes that still match are signalled.
unowned=
for _pid in $targets; do
  leave_out "$_pid" || unowned="$unowned $_pid"
done
signalled=0
if [ -n "$unowned" ]; then
  still_selected=" $(pkill_matches "$@" | tr '\\n' ' ') "
  for _pid in $unowned; do
    case $still_selected in *" $_pid "*) ;; *) continue ;; esac
    # The system kill shares pkill's signal names; builtins in dash and other
    # shells reject aliases such as IOT, CLD and POLL.
    case $signal in
      *[!0-9]*) env kill -s "$signal" "$_pid" ;;
      *) kill -"$signal" "$_pid" ;;
    esac && signalled=$((signalled + 1))
  done
fi
[ "$signalled" -gt 0 ]
`;

let installedGuardDir: Promise<string | undefined> | undefined;

function probeExitCode(file: string): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(
      file,
      [],
      {
        env: { ...process.env, [GUARD_PROBE_ENV]: '1' },
        timeout: GUARD_PROBE_TIMEOUT_MS,
      },
      (error) => {
        if (!error) resolve(0);
        else resolve(typeof error.code === 'number' ? error.code : null);
      }
    );
  });
}

async function installSelfKillGuard(): Promise<string | undefined> {
  const guardDir = path.join(
    getFactoryHome(),
    getFactoryDirName(),
    'bin',
    GUARD_DIR_NAME
  );
  try {
    await fs.promises.mkdir(guardDir, { recursive: true });
    for (const tool of GUARDED_TOOLS) {
      const target = path.join(guardDir, tool);
      let installed: string | undefined;
      try {
        installed = await fs.promises.readFile(target, 'utf8');
      } catch {
        installed = undefined;
      }
      if (installed === SELF_KILL_GUARD_SCRIPT) continue;
      // Rename into place so a command running the old copy is unaffected.
      const tmpPath = `${target}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmpPath, SELF_KILL_GUARD_SCRIPT, {
        mode: 0o755,
      });
      await fs.promises.rename(tmpPath, target);
    }
    // On a home directory mounted noexec, or where EDR blocks scripts there,
    // a wrapper would make every call to its tool fail, so the guard is used
    // only once both wrappers run.
    for (const tool of GUARDED_TOOLS) {
      const target = path.join(guardDir, tool);
      const exitCode = await probeExitCode(target);
      if (exitCode !== 0) {
        logWarn('Execute self-kill guard is not executable; skipping it', {
          path: target,
          exitCode: exitCode ?? undefined,
        });
        return undefined;
      }
    }
    return guardDir;
  } catch (error) {
    logWarn('Failed to install the Execute self-kill guard', {
      cause: error,
      path: guardDir,
    });
    return undefined;
  }
}

function ensureSelfKillGuardDir(): Promise<string | undefined> {
  if (process.platform === 'win32') return Promise.resolve(undefined);
  installedGuardDir ??= installSelfKillGuard();
  return installedGuardDir;
}

/**
 * Activates the guard for one Execute command: names this process as the one
 * to protect and puts the `pkill`/`killall` wrappers first on PATH. Call it
 * after every other change to `env`. The first call installs the wrappers;
 * when they cannot be installed or run (or on Windows), PATH is left alone and
 * commands use the real tools.
 */
export async function applySelfKillGuard(
  env: NodeJS.ProcessEnv
): Promise<void> {
  // Set even without a usable guard here: an inherited wrapper from a parent
  // Droid then protects this process, whose ancestors include the parent.
  env[SELF_KILL_GUARD_PID_ENV] = String(process.pid);
  const guardDir = await ensureSelfKillGuardDir();
  if (!guardDir) return;
  const pathKey =
    Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  // The wrappers only work ahead of the real tools, so an inherited entry
  // (from a nested Droid whose PATH was reordered) moves to the front.
  const existing = env[pathKey]
    ? env[pathKey].split(path.delimiter).filter((dir) => dir !== guardDir)
    : [];
  env[pathKey] = [guardDir, ...existing].join(path.delimiter);
}
