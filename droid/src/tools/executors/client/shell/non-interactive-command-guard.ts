import { extractExecutableInvocationsWithContext } from '@factory/utils/shell';

import type {
  InteractiveCommandMatch,
  InteractiveWaitMatch,
} from '@/tools/executors/client/shell/types';

const editors = new Set(['vim', 'vi', 'nvim', 'nano', 'emacs', 'pico', 'joe']);

/** Interpreters that open a REPL when run with no arguments and terminal stdin. */
const repls = new Map([
  ['python', 'interactive Python REPL'],
  ['python3', 'interactive Python REPL'],
  ['node', 'interactive Node REPL'],
  ['irb', 'interactive Ruby REPL'],
]);

// Only top's no-value flags may share a cluster with `b` or `n`, so a glued
// option value such as `-ubin` (`-u bin`) is not read as batch mode.
const TOP_FLAG_CLUSTER = /^-[bcHiSs1]+(?:n\d*)?$/;
const TOP_ITERATION_LIMIT = /^-[bcHiSs1]*n\d*$/;

/** `top -b -n 1` prints a bounded number of samples and exits. */
function isBoundedBatchTop(args: string[]): boolean {
  return (
    args.some((arg) => TOP_FLAG_CLUSTER.test(arg) && arg.includes('b')) &&
    args.some((arg) => TOP_ITERATION_LIMIT.test(arg))
  );
}

const INTERACTIVE_WAIT_PATTERNS: Array<{
  pattern: RegExp;
  desc: string;
}> = [
  {
    pattern: /^\[sudo\]\s+password for [^\n:]+:[\t\r ]*$/iu,
    desc: 'sudo password prompt',
  },
  {
    pattern: /^enter passphrase for key .+:[\t\r ]*$/iu,
    desc: 'SSH key passphrase prompt',
  },
  {
    pattern: /^(?:password|passphrase):[\t\r ]*$/iu,
    desc: 'password prompt',
  },
  {
    pattern:
      /^are you sure you want to continue connecting \(yes\/no(?:\/\[fingerprint\])?\)\?[\t\r ]*$/iu,
    desc: 'SSH host verification prompt',
  },
];

export function detectPreflightInteractiveCommand(
  command: string
): InteractiveCommandMatch | null {
  const { invocations } = extractExecutableInvocationsWithContext(command, {
    respectHeredocs: true,
  });
  for (const {
    argv: [executable, ...args],
    stdinIsHeredoc,
    hasSubstitutionWord,
  } of invocations) {
    if (executable === undefined) continue;
    const lowerExecutable = executable.toLowerCase();

    if (editors.has(lowerExecutable)) {
      return { executable, desc: 'terminal editor' };
    }
    if (lowerExecutable === 'less' || lowerExecutable === 'more') {
      return { executable, desc: 'pager' };
    }
    if (lowerExecutable === 'htop') {
      return { executable, desc: 'interactive process viewer' };
    }
    if (lowerExecutable === 'top' && !isBoundedBatchTop(args)) {
      return { executable, desc: 'interactive process viewer' };
    }
    if (lowerExecutable === 'man') {
      return { executable, desc: 'manual page viewer' };
    }
    const repl = repls.get(lowerExecutable);
    // A heredoc on stdin is a finite script, and a substitution word such as
    // `$(echo app.py)` expands to a script argument; neither opens a REPL.
    if (repl && args.length === 0 && !stdinIsHeredoc && !hasSubstitutionWord) {
      return { executable, desc: repl };
    }
  }

  return null;
}

export function detectInteractiveWaitFromOutput(
  output: string
): InteractiveWaitMatch | null {
  const tail = output.slice(-1000);
  const lastLine = tail.split('\n').at(-1)?.replace(/\r$/, '') ?? '';
  if (!lastLine.trim()) {
    return null;
  }

  for (const { pattern, desc } of INTERACTIVE_WAIT_PATTERNS) {
    if (pattern.test(lastLine)) {
      return { desc };
    }
  }

  return null;
}

export function formatInteractiveCommandBlockedMessage(
  match: InteractiveCommandMatch
): string {
  return `Interactive command detected (${match.desc}: ${match.executable}). Commands run without a TTY in Droid. Use non-interactive alternatives instead.`;
}

export function formatInteractiveWaitMessage(
  match: InteractiveWaitMatch
): string {
  return `Command was auto-stopped because it appears to be waiting for interactive input (${match.desc}), which is not supported in Droid. Use a non-interactive alternative or configure authentication ahead of time.`;
}
