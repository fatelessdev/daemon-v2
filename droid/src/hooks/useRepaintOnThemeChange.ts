import { useSyncExternalStore } from 'react';

import { getThemeEngine } from '@/theme/ThemeEngine';

const subscribeToAutoThemeChange = (onChange: () => void) =>
  getThemeEngine().onAutoThemeChange(onChange);

const getActiveThemeName = () => getThemeEngine().getActiveThemeName();

/**
 * Renders the caller again when an Auto theme follows the terminal to
 * another palette. Theme colors are read during render, so a memoized
 * component whose props did not change would otherwise keep the old ones.
 */
export function useRepaintOnThemeChange(): void {
  useSyncExternalStore(subscribeToAutoThemeChange, getActiveThemeName);
}
