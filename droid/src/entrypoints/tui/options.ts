import { Option } from 'commander';

import { TuiDisplay } from '@factory/common/cli';

import {
  makeSettingsOption,
  markLaunchPath,
  readHomePath,
} from '@/utils/commanderParsers';

/** The TUI startup options, which the root program and `resume` both accept. */
export function makeTuiOptions(): Option[] {
  return [
    makeSettingsOption(),
    new Option(
      '--append-system-prompt <text>',
      'Append custom text to the end of the system prompt'
    ),
    markLaunchPath(
      new Option(
        '--append-system-prompt-file <path>',
        'Append file contents to the end of the system prompt'
      )
    ),
    new Option(
      '-r, --resume [sessionId]',
      'Resume a session by id or session link (shows a session picker without one)'
    ),
    new Option(
      '--last',
      'With --resume: skip the picker and resume the most recent session in the current folder'
    ),
    new Option('--fork <sessionId>', 'Fork and resume a session'),
    markLaunchPath(
      new Option('--cwd <path>', 'Working directory path'),
      readHomePath
    ),
    new Option('-w, --worktree [name]', 'Run in a git worktree'),
    new Option(
      '--worktree-dir <path>',
      'Deprecated: set the worktree directory in the Factory desktop app instead'
    ),
    new Option('--auto <level>', 'Autonomy level: low|medium|high'),
    new Option('--use-spec', 'Start in spec mode'),
    new Option(
      '--disable-builtin-skills',
      'Disable Factory-provided builtin skills'
    ),
    // Hidden while fullscreen ships behind its gate.
    new Option('--tui <display>', 'Display for this session only')
      .choices(Object.values(TuiDisplay))
      .hideHelp(),
  ];
}
