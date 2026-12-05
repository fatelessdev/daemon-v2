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

export const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Whitespace other than the space, tab, and newline Bash splits words on. The
 * tokenizers split on all of it, so `ls\u00a0/payload` reads as `ls` while
 * Bash runs a program named `ls\u00a0/payload`.
 */
export const NON_SHELL_WHITESPACE = /[^\S \t\n]/;
