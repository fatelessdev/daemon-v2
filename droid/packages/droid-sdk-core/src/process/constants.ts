/**
 * Windows kernel error string emitted to a child process's stderr when
 * libuv's `uv_spawn` calls `AssignProcessToJobObject` on an
 * already-terminated child handle (CLI-2184).
 */
export const WINDOWS_JOB_OBJECT_ERROR_MARKER = 'AssignProcessToJobObject';

/**
 * How soon after it is spawned a failed Job Object assignment ends a child.
 * The failure is libuv's, at spawn; a child that ends later ended on its own.
 */
export const JOB_OBJECT_EXIT_WINDOW_MS = 250;
