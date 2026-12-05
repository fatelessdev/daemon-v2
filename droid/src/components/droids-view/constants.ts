import { SlashCommandName } from '@factory/common/slash-commands';
import { WorktreeLifecycle } from '@factory/droid-sdk-core/protocol/droid';

import type { SlashCommandPresentation } from '@/commands/types';
import { MachinePickerCreateKind } from '@/components/droids-view/enums';
import type { DroidTarget } from '@/components/droids-view/types';

/**
 * Commands that act on the conversation on screen. The composer has none, so
 * it neither suggests nor runs them.
 */
export const DROIDS_VIEW_HIDDEN_COMMANDS: readonly string[] = [
  SlashCommandName.Compact,
  SlashCommandName.Compress,
  SlashCommandName.Handoff,
  SlashCommandName.RewindConversation,
  SlashCommandName.Tree,
  SlashCommandName.Copy,
  SlashCommandName.Context,
  SlashCommandName.Cost,
  SlashCommandName.Fork,
  SlashCommandName.Rename,
  SlashCommandName.Archive,
  SlashCommandName.Favorite,
  SlashCommandName.Pin,
  SlashCommandName.Share,
  SlashCommandName.LinkWork,
  SlashCommandName.Btw,
  SlashCommandName.Side,
];

/**
 * Commands a remote droid's chat hides that the composer still offers for a
 * new droid on another machine: they read this machine's sessions and usage
 * or set up this terminal, rather than set up the droid.
 */
export const DROIDS_VIEW_REMOTE_TARGET_KEPT_COMMANDS: readonly string[] = [
  SlashCommandName.Sessions,
  SlashCommandName.Resume,
  SlashCommandName.Stats,
  SlashCommandName.TerminalSetup,
  SlashCommandName.Statusline,
  SlashCommandName.Diagnostics,
];

/** Commands that leave the view and run in the conversation. */
export const DROIDS_VIEW_CHAT_COMMANDS: readonly string[] = [
  SlashCommandName.New,
  SlashCommandName.Clear,
  SlashCommandName.Login,
  SlashCommandName.Logout,
];

/**
 * A remote droid's skills before its machine lists them. This machine's skills
 * don't apply there, so the menu shows none meanwhile.
 */
export const NO_REMOTE_SKILLS: readonly SlashCommandPresentation[] = [];

/**
 * Put before the branch name every droid shares on the title row. Rows name
 * their branch bare to keep the column narrow. Fonts that have `⎇` draw it as
 * a wide keyboard key, so it gets a spare column to spill into rather than
 * the name.
 */
export const DROIDS_VIEW_BRANCH_PREFIX = '⎇  ';

/**
 * The Powerline branch icon, for the Nerd Font setting: it fits one column,
 * but without a Nerd Font its private-use slot shows another font's glyph.
 */
export const DROIDS_VIEW_NERD_FONT_BRANCH_PREFIX = '\ue0a0 ';

/** Lines of a command's notice shown under the composer. */
export const DROIDS_VIEW_NOTICE_MAX_LINES = 3;

/** Marks a list's selected row, filling its DROIDS_LIST_GUTTER_WIDTH columns. */
export const DROIDS_LIST_POINTER = '› ';

/** Columns before a top-level title: the `›` pointer and a space. */
export const DROIDS_LIST_GUTTER_WIDTH = 2;

/** Columns each subagent level sets its glyph in from its parent's. */
export const DROIDS_LIST_SUBAGENT_INDENT = 4;

/** Widest subagent type before it truncates, such as `Explorer`. */
export const DROIDS_LIST_KIND_MAX_WIDTH = 10;

/** Columns between a subagent's type and its title. */
export const DROIDS_LIST_KIND_GAP = 2;

/** Title columns a parent row keeps before shortening its subagent summary. */
export const DROIDS_LIST_MIN_TITLE_WIDTH = 16;

/** No droids are new, for lists that don't track them. */
export const NO_UNSEEN_DROIDS: ReadonlySet<string> = new Set();

/** Between the parts of a parent row's subagent summary. */
export const DROIDS_LIST_SUMMARY_SEPARATOR = ' · ';

/** Between a droid list's title and its tabs. */
export const DROIDS_HEADER_TABS_GAP = '   ';

/** Columns between a row's title and its subagent summary. */
export const DROIDS_LIST_SUMMARY_GAP = 2;

/**
 * Columns for a state glyph and the space after it: a row's status (spinner,
 * `✓`, `!` or blank) or a machine's (`●`, `○`, spinner or `!`).
 */
export const DROIDS_LIST_GLYPH_WIDTH = 2;

/** Blank where a machine's state glyph goes, so names line up. */
export const DROIDS_MACHINE_GLYPH_SLOT = ' '.repeat(DROIDS_LIST_GLYPH_WIDTH);

/** Share of the room after the title for the folder when a branch column shows. */
export const DROIDS_LIST_FOLDER_SHARE = 0.4;

/** Widest age cell (`23시간 전`) and the gap before it. */
export const DROIDS_LIST_AGE_WIDTH = 11;

/**
 * Widest branch column: `droid/` and the start of a generated name. Longer
 * branches are cut at the end; the room left goes to the folder, then the
 * title.
 */
export const DROIDS_LIST_BRANCH_MAX_WIDTH = 16;

/** Widest branch in an open remote droid's footer; longer ones are cut at the end. */
export const DROIDS_FOOTER_BRANCH_MAX_WIDTH = 32;

/** Folder and machine columns once droids can run on other machines. */
export const DROIDS_LIST_MACHINE_WIDTH = 14;

/** A droid table's machine column, its state glyph included. */
export const DROIDS_LIST_TABLE_MACHINE_WIDTH =
  DROIDS_LIST_MACHINE_WIDTH + DROIDS_LIST_GLYPH_WIDTH;

/** A droid table's pull request column at its narrowest, as `#1234`. */
export const DROIDS_LIST_TABLE_PULL_REQUEST_WIDTH = 5;

/** A droid table's credits column, as `212.4K`. */
export const DROIDS_LIST_TABLE_CREDITS_WIDTH = 7;

/**
 * Columns before each of a droid table's columns after the title; the
 * location and branch cells draw the same two-space gap themselves.
 */
export const DROIDS_LIST_TABLE_GAP = 2;

/** Title columns a droid table keeps; a whole column hides before it gets fewer. */
export const DROIDS_LIST_TABLE_MIN_TITLE_WIDTH = 30;

/**
 * Title columns a droid table keeps once its credits and machine columns
 * are hidden; its pull request column hides before the title gets fewer.
 */
export const DROIDS_LIST_TABLE_PULL_REQUEST_MIN_TITLE_WIDTH = 16;

/** Starts the id of the heading over the droids launched from one template. */
export const DROIDS_LIST_TEMPLATE_GROUP_PREFIX = 'template-group:';

/** Below this width the folder column hides; the machine column stays. */
export const DROIDS_LIST_FOLDER_MIN_TERMINAL_WIDTH = 70;

/** Widest a picker's name or kind column grows before its values are cut. */
export const DROIDS_VIEW_PICKER_COLUMN_MAX_WIDTH = 24;

/** Most rows, headings included, a machine or folder picker lists before it scrolls. */
export const DROIDS_VIEW_PICKER_ROWS = 10;

/** Fewest rows a picker lists, even when the terminal is too short for them. */
export const DROIDS_VIEW_PICKER_MIN_ROWS = 3;

/**
 * Each machine picker create row: the section it ends, and the web app page it
 * opens.
 */
export const DROIDS_VIEW_CREATE_ROWS: Readonly<
  Record<
    MachinePickerCreateKind,
    { section: DroidTarget['kind']; path: string }
  >
> = {
  [MachinePickerCreateKind.Computer]: {
    section: 'machine',
    path: '/settings/droid-computers',
  },
  [MachinePickerCreateKind.Environment]: {
    section: 'template',
    path: '/settings/environments',
  },
};

/** The worktree step's rows, in order: no worktree, then each lifecycle. */
export const DROIDS_VIEW_WORKTREE_OPTIONS: readonly (
  | WorktreeLifecycle
  | undefined
)[] = [undefined, WorktreeLifecycle.Ephemeral, WorktreeLifecycle.Persistent];

/** Refresh interval for the ages at the end of each row. */
export const DROIDS_VIEW_AGE_TICK_MS = 15_000;

/** The Droids view's filter under its title, and the blank row under it. */
export const DROIDS_VIEW_FILTER_ROWS = 2;

/** Below this height only a resize notice fits. */
export const DROIDS_VIEW_MIN_HEIGHT = 12;

/** Working droids a force reboot's confirmation names before counting the rest. */
export const DROIDS_VIEW_REBOOT_NAMED_DROIDS = 3;
