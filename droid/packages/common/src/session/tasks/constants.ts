/** Folder in a mission's shared space that holds one subfolder per task. */
export const TASKS_DIRECTORY = 'tasks';

/** A task id names its folder under `tasks/`, so it is one safe path segment. */
export const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Folder in a mission's shared space that holds experiments, one file each. */
export const EXPERIMENTS_DIRECTORY = 'experiments';

/** The task record inside each `tasks/<id>/` folder. */
export const TASK_FILE = 'task.json';

/** Longest values the task tools accept for a task's title, notes and links. */
export const TASK_INPUT_MAX_LENGTH = {
  title: 300,
  notes: 10_000,
  url: 2000,
  linkLabel: 200,
} as const;

/**
 * A task's stage id, and each name in its fields, as the task tools accept
 * them: a letter or digit, then up to 63 letters, digits, `_` or `-`.
 */
export const TASK_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Limits the task tools apply to a task's fields. */
export const TASK_FIELDS_LIMITS = {
  /** Names in one task's fields. */
  keys: 24,
  /** Characters in a text value. */
  text: 500,
  /** Strings in a list value. */
  listItems: 50,
  /** Characters in each string of a list value. */
  listItem: 200,
  /** UTF-8 bytes of a task's whole fields as compact JSON. */
  bytes: 64 * 1024,
} as const;

/** Changes of status or stage the task tools keep on a task; past it, the oldest are dropped. */
export const TASK_STATUS_HISTORY_MAX_ENTRIES = 100;
