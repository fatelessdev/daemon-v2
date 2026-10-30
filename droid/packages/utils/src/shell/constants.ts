/**
 * Environment variables that prevent interactive prompts from launching in
 * child processes. Commands run without a TTY so interactive programs would
 * hang indefinitely.
 */
export const NON_INTERACTIVE_ENV = {
  GIT_EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  SSH_ASKPASS: '',
  GIT_ASKPASS: '',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new',
  SUDO_ASKPASS: '',
} as const satisfies Record<string, string>;
