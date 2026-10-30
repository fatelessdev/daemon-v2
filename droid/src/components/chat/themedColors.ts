import type { ColorPalette } from '@/components/chat/types';
import { getThemeColors } from '@/theme/themeColorState';

export function getThemedColors(): ColorPalette {
  return getThemeColors();
}

export const COLORS = new Proxy({} as ColorPalette, {
  get(_target, prop) {
    return getThemedColors()[prop as keyof ColorPalette];
  },
});
