/**
 * The fewest rows the fullscreen transcript keeps: taller pinned content,
 * such as a long approval, gives up its top rows instead.
 */
export const FULLSCREEN_MIN_TRANSCRIPT_ROWS = 3;

/**
 * The most lines an exit from fullscreen prints into terminal history:
 * VS Code's default scrollback, which a longer print would overrun.
 */
export const FULLSCREEN_EXIT_PRINT_MAX_LINES = 1_000;
