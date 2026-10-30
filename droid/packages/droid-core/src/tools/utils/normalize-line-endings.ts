import { alignLineEndingsToContent } from './file-encoding';
import { FileEditChange } from './types';

export function normalizeChangeLineEndings(
  content: string,
  change: FileEditChange
): FileEditChange {
  // Explicitly create a new plain object to avoid readonly property issues
  const normalized: FileEditChange = {
    old_str: alignLineEndingsToContent(content, change.old_str),
    new_str: alignLineEndingsToContent(content, change.new_str),
  };

  // Only add change_all if it exists in the original
  if (change.change_all !== undefined) {
    normalized.change_all = change.change_all;
  }

  return normalized;
}
