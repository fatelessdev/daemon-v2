import { spawn } from 'node:child_process';

import { logException } from '@factory/logging';

/**
 * Gets the system's default executable for opening a path in the file browser.
 * @returns The platform-specific open executable ('open' | 'explorer.exe' | 'xdg-open')
 */
export function getSystemOpenCommand(): 'open' | 'explorer.exe' | 'xdg-open' {
  return process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32'
      ? 'explorer.exe'
      : 'xdg-open';
}

/**
 * Opens a file or directory with the system's default handler. The child is
 * detached so the TUI never waits on it; failures are logged, not thrown.
 */
export function openPathWithSystemCommand(targetPath: string): void {
  const child = spawn(getSystemOpenCommand(), [targetPath], {
    detached: true,
    stdio: 'ignore',
  });
  child.on('error', (spawnError) => {
    // The target may be a user or artifact path; only the failure is logged.
    logException(spawnError, 'Failed to open path with the system command');
  });
  child.unref();
}
