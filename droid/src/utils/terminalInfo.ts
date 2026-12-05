import { spawnSync } from 'child_process';
import { readFileSync } from 'fs';

import { isWsl } from '@/utils/isWsl';
import type { TerminalInfo, TerminalSession } from '@/utils/types';

type Detector = () => TerminalInfo | null;

const env = (key: string): string | undefined => {
  const value = process.env[key];
  return value && value.length > 0 ? value : undefined;
};

const info = (name?: string, version?: string): TerminalInfo | null => {
  if (!name) return null;
  return version && version.length > 0 ? { name, version } : { name };
};

const detectFromTermProgram: Detector = () => {
  const name = env('TERM_PROGRAM');
  const version = env('TERM_PROGRAM_VERSION');
  return info(name, version);
};

const detectFromTerminalEmulator: Detector = () => {
  const name = env('TERMINAL_EMULATOR');
  return name ? { name } : null;
};

const detectFromWindowsEnv: Detector = () => {
  // Windows Terminal
  if (env('WT_SESSION') || env('WT_PROFILE_ID')) {
    return { name: 'windows-terminal' };
  }

  // PowerShell (check PSModulePath which is set by PowerShell)
  // Only detect if not in Windows Terminal (which also runs PowerShell)
  const psModulePath = env('PSModulePath');
  if (psModulePath) {
    return { name: 'powershell' };
  }

  // Terminus (Sublime Text terminal)
  if (env('TERMINUS_SUBLIME') || env('TERMINUS_CONFIG')) {
    return { name: 'terminus' };
  }

  // ConEmu
  if (env('ConEmuPID') || env('ConEmuBaseDir') || env('ConEmuDir')) {
    const version = env('ConEmuBuild');
    return info('conemu', version);
  }

  // Cmder
  if (env('CMDER_ROOT')) {
    return { name: 'cmder' };
  }

  // Babun
  if (env('BABUN_HOME')) {
    return { name: 'babun' };
  }

  return null;
};

const detectFromLinuxEnv: Detector = () => {
  const term = env('TERM');

  // Kitty
  if (env('KITTY_PID')) {
    return { name: 'kitty' };
  }

  // Alacritty
  if (env('ALACRITTY_SOCKET')) {
    return { name: 'alacritty' };
  }

  // WezTerm
  if (env('WEZTERM_EXECUTABLE')) {
    return { name: 'wezterm' };
  }

  // Terminator
  if (env('TERMINATOR_UUID')) {
    return { name: 'terminator' };
  }

  // GNOME Terminal
  if (env('GNOME_TERMINAL_SERVICE') || env('GNOME_TERMINAL_SCREEN')) {
    const version = env('VTE_VERSION');
    return info('gnome-terminal', version);
  }

  // Konsole
  const konsoleVersion = env('KONSOLE_VERSION');
  if (konsoleVersion) {
    return info('konsole', konsoleVersion);
  }

  // VTE-based terminals
  const vteVersion = env('VTE_VERSION');
  if (vteVersion) {
    return info(term ?? 'vte', vteVersion);
  }

  // Xterm
  const xtermVersion = env('XTERM_VERSION');
  if (xtermVersion) {
    return info('xterm', xtermVersion);
  }

  return null;
};

const detectFromMultiplexers: Detector = () => {
  const term = env('TERM');

  // Tmux
  const tmux = env('TMUX');
  if (tmux) {
    return { name: 'tmux' };
  }

  // GNU Screen
  const screen = env('STY');
  if (screen) {
    return { name: 'screen' };
  }

  // Detect from TERM value as fallback
  if (term && (term.includes('tmux') || term.includes('screen'))) {
    return { name: term };
  }

  return null;
};

/**
 * Map of patterns in process commands to terminal names and versions.
 * Used when walking the process tree to detect terminals (e.g., when running with sudo).
 */
const PROCESS_TREE_TERMINAL_PATTERNS: Array<{
  pattern: RegExp;
  name: string;
  versionExtractor?: (
    match: RegExpMatchArray | null,
    cmd: string
  ) => string | undefined;
}> = [
  // iTerm2 - look for iTerm in the path
  { pattern: /iTerm\.app|iTerm2|iTermServer/i, name: 'iTerm.app' },
  // Alacritty
  { pattern: /alacritty/i, name: 'Alacritty' },
  // Kitty
  { pattern: /kitty/i, name: 'kitty' },
  // WezTerm
  { pattern: /wezterm/i, name: 'WezTerm' },
  // Hyper
  { pattern: /hyper/i, name: 'Hyper' },
  // Apple Terminal
  { pattern: /Terminal\.app/i, name: 'Apple_Terminal' },
  // GNOME Terminal
  { pattern: /gnome-terminal/i, name: 'gnome-terminal' },
  // Konsole
  { pattern: /konsole/i, name: 'konsole' },
  // Windows Terminal
  { pattern: /WindowsTerminal/i, name: 'windows-terminal' },
];

function readLinuxProcess(
  pid: number
): { parentPid: number; command: string } | undefined {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  // comm can contain spaces, parentheses, and newlines; its final ')' ends it.
  const match = stat.match(/^\d+ \((.*)\) \S (\d+)(?: |$)/s);
  if (!match) return undefined;

  const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    .replaceAll('\0', ' ')
    .trim();
  return {
    parentPid: Number(match[2]),
    // Like ps, use comm when a process has no argv (e.g. a zombie).
    command: command || match[1],
  };
}

/**
 * Detect terminal by walking up the process tree.
 * This is useful when environment variables are not available (e.g., running with sudo).
 * Only works on Unix-like systems (macOS, Linux).
 */
const detectFromProcessTree: Detector = () => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    return null;
  }

  let currentPid = process.ppid;
  if (!currentPid || currentPid <= 1) return null;

  try {
    let processes:
      | Map<number, { parentPid: number; command: string }>
      | undefined;
    if (process.platform === 'darwin') {
      // macOS has no procfs: query once, not once per ancestor.
      const result = spawnSync(
        'ps',
        ['-A', '-ww', '-o', 'pid=,ppid=,command='],
        {
          encoding: 'utf8',
          timeout: 500,
          maxBuffer: 8 * 1024 * 1024,
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );
      if (result.error || result.status !== 0 || !result.stdout) return null;

      processes = new Map();
      for (const line of result.stdout.split('\n')) {
        const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
        if (!match) continue;
        processes.set(Number(match[1]), {
          parentPid: Number(match[2]),
          command: match[3],
        });
      }
    }

    for (let i = 0; i < 10 && currentPid > 1; i++) {
      const ancestor = processes
        ? processes.get(currentPid)
        : readLinuxProcess(currentPid);
      if (!ancestor) break;

      for (const { pattern, name } of PROCESS_TREE_TERMINAL_PATTERNS) {
        if (pattern.test(ancestor.command)) {
          return { name };
        }
      }
      currentPid = ancestor.parentPid;
    }
  } catch {
    // Unavailable process inspection falls through to TERM; logging would recurse.
  }

  return null;
};

const detectFromTerm: Detector = () => {
  const term = env('TERM');
  return term ? { name: term } : null;
};

let cachedTerminalInfo: TerminalInfo | null = null;

export function getTerminalInfo(): TerminalInfo {
  if (cachedTerminalInfo) return cachedTerminalInfo;

  const detectors: Detector[] = [
    detectFromTermProgram,
    detectFromTerminalEmulator,
    detectFromWindowsEnv,
    detectFromLinuxEnv,
    detectFromMultiplexers,
    // Process tree detection as fallback before TERM variable (e.g., for sudo)
    detectFromProcessTree,
    detectFromTerm,
  ];

  for (const detector of detectors) {
    const result = detector();
    if (result) {
      cachedTerminalInfo = result;
      return result;
    }
  }

  cachedTerminalInfo = { name: 'unknown' };
  return cachedTerminalInfo;
}

/** Whether this process runs in an SSH session. */
export function isSshSession(
  processEnv: NodeJS.ProcessEnv = process.env
): boolean {
  return Boolean(
    processEnv.SSH_CONNECTION || processEnv.SSH_TTY || processEnv.SSH_CLIENT
  );
}

/**
 * Variables an emulator sets that outlive what hides it from
 * {@link getTerminalInfo}: a shell in tmux keeps the environment the tmux
 * server started with, and SSH clients forward `LC_*` by default. A tmux
 * reattached from another emulator still names the first one. Over SSH
 * alone, kitty and Ghostty are named by the `TERM` they set, which SSH
 * forwards.
 */
const OUTER_TERMINAL_MARKERS: ReadonlyArray<{
  name: string;
  matches: () => boolean;
}> = [
  {
    name: 'iTerm.app',
    matches: () =>
      Boolean(env('ITERM_SESSION_ID')) || env('LC_TERMINAL') === 'iTerm2',
  },
  {
    name: 'ghostty',
    matches: () =>
      Boolean(env('GHOSTTY_RESOURCES_DIR')) || env('TERM') === 'xterm-ghostty',
  },
  {
    name: 'kitty',
    matches: () =>
      Boolean(env('KITTY_WINDOW_ID') || env('KITTY_PID')) ||
      env('TERM') === 'xterm-kitty',
  },
  { name: 'WezTerm', matches: () => Boolean(env('WEZTERM_EXECUTABLE')) },
  {
    name: 'alacritty',
    matches: () =>
      Boolean(env('ALACRITTY_WINDOW_ID') || env('ALACRITTY_SOCKET')),
  },
  {
    name: 'vscode',
    matches: () =>
      Boolean(env('VSCODE_IPC_HOOK_CLI') || env('VSCODE_GIT_IPC_HANDLE')),
  },
  {
    name: 'windows-terminal',
    matches: () => Boolean(env('WT_SESSION') || env('WT_PROFILE_ID')),
  },
  {
    name: 'JetBrains-JediTerm',
    matches: () => env('TERMINAL_EMULATOR') === 'JetBrains-JediTerm',
  },
  {
    name: 'Apple_Terminal',
    matches: () => env('__CFBundleIdentifier') === 'com.apple.Terminal',
  },
  {
    name: 'WarpTerminal',
    matches: () =>
      env('__CFBundleIdentifier')?.startsWith('dev.warp.') ?? false,
  },
];

let cachedTerminalSession: TerminalSession | null = null;

/**
 * Whether this process runs under GNU screen. SSH forwards `TERM` but not
 * `STY`, so a screen on the near side shows only as a bare `screen` TERM.
 * Only the bare name, and only outside tmux, which is often configured as
 * screen or screen-256color.
 */
export function isGnuScreenSession(
  processEnv: NodeJS.ProcessEnv = process.env
): boolean {
  return (
    Boolean(processEnv.STY) ||
    (!processEnv.TMUX && processEnv.TERM === 'screen')
  );
}

/**
 * What sits between this process and the user's terminal, read once from
 * the environment. SSH forwards `TERM` but not `TMUX` or `STY`, so a
 * multiplexer on the near side is read from `TERM`.
 */
export function getTerminalSession(): TerminalSession {
  if (cachedTerminalSession) return cachedTerminalSession;
  const term = env('TERM');
  const inTmux = Boolean(env('TMUX')) || (term?.startsWith('tmux') ?? false);
  const inScreen = isGnuScreenSession();
  const isSsh = isSshSession();
  const outerTerminal =
    inTmux || inScreen || isSsh
      ? OUTER_TERMINAL_MARKERS.find((marker) => marker.matches())?.name
      : undefined;
  cachedTerminalSession = {
    inTmux,
    inScreen,
    isSsh,
    isWsl: isWsl(),
    ...(outerTerminal && { outerTerminal }),
  };
  return cachedTerminalSession;
}
