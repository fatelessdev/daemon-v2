import { ExternalImportSessionGroup } from '@factory/droid-sdk-core/protocol/daemon';

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The groups that start off which `--all` switches on: archived sessions and
 * SSH mirrors are still the user's own conversations, automated runs and
 * helper conversations are not.
 */
export const ALL_SELECTION_GROUPS: readonly ExternalImportSessionGroup[] = [
  ExternalImportSessionGroup.Archived,
  ExternalImportSessionGroup.SshMirror,
];

/**
 * Remove in the terminal keeps every session of the run, because it cannot
 * tell which sessions another Factory process has open.
 */
export const REMOVE_IN_APP_HINT =
  'The terminal cannot tell whether a session is open in another Factory window, so no session was removed. Remove this import in the Factory app to remove its sessions.';

/** A running app does not read the session list again by itself. */
export const RELOAD_HINT =
  'If the Factory app is open, reload its window to see these sessions.';

/** Erases the terminal line the progress is written on. */
export const CLEAR_LINE = '\r\u001b[2K';
