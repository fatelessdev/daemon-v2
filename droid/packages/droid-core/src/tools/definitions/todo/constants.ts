import {
  TODO_ITEM_MAX_CHAR_LENGTH,
  TODO_MAX_ITEMS_LENGTH,
} from '@factory/utils/todo';

export const TODO_WRITE_ACTION_TOOLS =
  '(Read, Grep, Glob, LS, Execute, Edit, Create)';
export const TODO_WRITE_ACTION_TOOLS_SEARCH_IN_EXECUTE =
  '(Read, Execute, Edit, Create)';

export const TODO_WRITE_PURPOSE =
  'Draft and maintain a structured todo list for the current session so multi-step work and its progress stay visible to the user.';

// The list rules that hold in every mode; the direct description adds the
// same-message batching rules around them.
export const TODO_WRITE_LIST_RULES = `- Mark [completed] immediately after an item's work is actually done and verified, never while tests fail or the work is partial; if blocked, keep it [in_progress] and add an item for the blocker.
- Write specific, actionable items; preserve user-provided commands and steps verbatim (flags, arguments, order).
- Update the list as new instructions arrive; remove items that have become obsolete or irrelevant instead of leaving them [pending].`;

export const TODO_WRITE_INPUT_FORMAT = `Numbered lines with a status marker; order is determined by line position (max ${TODO_MAX_ITEMS_LENGTH} items, ${TODO_ITEM_MAX_CHAR_LENGTH} chars each):

\`\`\`
1. [completed] First task that is done
2. [in_progress] Currently working on this
3. [pending] Not started yet
\`\`\``;
