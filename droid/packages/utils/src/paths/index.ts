/**
 * Whether a path follows the Windows convention, told by its root: a drive
 * letter followed by either separator, or a UNC `\\` prefix. Only such a
 * path reads a backslash as a separator; anywhere else it is a byte of a
 * file name.
 */
export function isWindowsPath(path: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path);
}
