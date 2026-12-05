import { FactoryEnv } from './enums';

export const FACTORY_DESKTOP_APP_NAMES: Record<FactoryEnv, string> = {
  [FactoryEnv.Development]: 'Factory (DEV)',
  [FactoryEnv.Production]: 'Factory',
};

/** Deep-link / OAuth redirect URL scheme of each desktop app build. */
export const FACTORY_DESKTOP_PROTOCOLS = {
  [FactoryEnv.Development]: 'factory-desktop-dev',
  [FactoryEnv.Production]: 'factory-desktop',
} as const satisfies Record<FactoryEnv, string>;

/**
 * Marks a web app link the user picked over an "open in desktop" link next to
 * it, so the tab stays in the browser even while the user's "Open links in
 * the desktop app" preference is on.
 */
export const STAY_IN_BROWSER_SEARCH_PARAM = 'stayInBrowser';

/**
 * Asks the desktop app to open a deep link in a new window instead of the
 * focused one. Carried on both the web app's hand-off page and the deep link.
 */
export const DESKTOP_NEW_WINDOW_SEARCH_PARAM = 'newWindow';
