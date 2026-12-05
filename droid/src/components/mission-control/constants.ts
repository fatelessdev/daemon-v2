/**
 * Constants for Mission Control components
 */

import type { McColorPalette } from '@/components/mission-control/types';
// eslint-disable-next-line factory/constants-file-organization
import { getThemeEngine } from '@/theme/ThemeEngine';

export const MISSION_CONTROL_HEADER_HEIGHT = 3;

/** Footer height: footer divider (├─┤) + footer hints row + bottom border (└─┘) */
export const MISSION_CONTROL_FOOTER_HEIGHT = 3;

/** Gap between keyboard hints on the Mission Control footer row. */
export const MISSION_CONTROL_FOOTER_HINT_SEPARATOR = '    ';

export const MISSION_CONTROL_SCROLL_INPUT_STALE_AFTER_MS = 100;

/** Rows a message keeps in a compact transcript before it is cut with "…". */
export const COMPACT_TRANSCRIPT_MESSAGE_MAX_LINES = 3;

/**
 * Mission Control color palette – always sourced from the ThemeEngine.
 */
export const MC_COLORS: McColorPalette = new Proxy({} as McColorPalette, {
  get(_target, prop: string) {
    return getThemeEngine().getMcColors()[prop as keyof McColorPalette];
  },
});
