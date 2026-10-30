import { projectSessionListingMessage } from '../messages';

/**
 * How a session appears in session-search results, shared by the local index
 * and the cloud so both admit the same sessions.
 */

/**
 * Whether one transcript line makes its session visible to search. A message
 * counts when a user can see it; a line that is not a message (a todo list, a
 * compaction summary) shows nothing and never does. Only a line that cannot
 * be read counts as visible, the raw text of an unparseable line or a message
 * the session-listing projection cannot read: hiding a session because of one
 * would lose it, while showing it costs nothing.
 */
export function isSessionSearchVisibleEvent(event: unknown): boolean {
  if (typeof event === 'string') return true;
  if (
    typeof event !== 'object' ||
    event === null ||
    !('type' in event) ||
    event.type !== 'message'
  ) {
    return false;
  }
  const projected = projectSessionListingMessage(event);
  return projected?.isUserVisible ?? true;
}
