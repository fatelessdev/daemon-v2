/**
 * ThemeEngine — singleton that manages the active theme and applies
 * OSC escape sequences to override the terminal's ANSI palette.
 */
import fs from 'node:fs';

import { mapValues } from 'lodash-es';

import { BuiltInThemeName } from '@factory/common/theme/enums';

import type { ColorPalette } from '@/components/chat/types';
import {
  DARK_TONE,
  KIND_HUES,
  LIGHT_TONE,
} from '@/components/context-map/constants';
import { ContextMapSyntheticKind } from '@/components/context-map/enums';
import type {
  ContextMapTileColors,
  ContextMapTone,
  TileKind,
} from '@/components/context-map/types';
import type { McColorPalette } from '@/components/mission-control/types';
import { getThemeColors, setThemeColors } from '@/theme/themeColorState';
import { loadUserThemes } from '@/theme/themeLoader';
import { builtInThemes, factoryDark } from '@/theme/themes';
import type {
  AnsiPalette,
  DroidTheme,
  ResolvedTheme,
  ThemeMarkdownColors,
} from '@/theme/types';
import { TerminalAppearance } from '@/utils/terminalAppearanceDetector/enums';
import type { KnownTerminalAppearance } from '@/utils/terminalAppearanceDetector/types';

/** Ordered ANSI-16 color names matching OSC 4 indices 0–15 */
const ANSI_INDEX_ORDER: (keyof AnsiPalette)[] = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
];

/** Default MC palette — matches the factory-dark theme */
const DEFAULT_MC: McColorPalette = factoryDark.colors.mc as McColorPalette;

function hslToHex(hue: number, saturation: number, lightness: number): string {
  const a = saturation * Math.min(lightness, 1 - lightness);
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    const value = lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(value * 255)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

/** Each tile kind's tone at one lightness; a fold has no hue, so it is grey. */
function tileTones(
  saturation: number,
  lightness: number
): Record<TileKind, string> {
  return {
    ...mapValues(KIND_HUES, (hue) => hslToHex(hue, saturation, lightness)),
    [ContextMapSyntheticKind.Folded]: hslToHex(0, 0, lightness),
  };
}

function builtInContextMapColors(tone: ContextMapTone): ContextMapTileColors {
  return {
    tile: tileTones(tone.saturation, tone.lightness),
    selectedTile: tileTones(tone.saturation, tone.selectedLightness),
  };
}

/** Default `/context` tile palettes, one per appearance */
const DEFAULT_CONTEXT_MAP: Record<
  ResolvedTheme['appearance'],
  ContextMapTileColors
> = {
  dark: builtInContextMapColors(DARK_TONE),
  light: builtInContextMapColors(LIGHT_TONE),
};

const TERMINAL_PALETTE_RESET =
  '\x1b]110\x07\x1b]111\x07\x1b]112\x07\x1b]104\x07';

function deepMerge<T extends Record<string, unknown>>(
  base: T,
  override: Partial<T>
): T {
  const result = { ...base };
  for (const key of Object.keys(override) as (keyof T)[]) {
    const val = override[key];
    if (
      val !== undefined &&
      typeof val === 'object' &&
      val !== null &&
      !Array.isArray(val) &&
      typeof result[key] === 'object' &&
      result[key] !== null
    ) {
      result[key] = deepMerge(
        result[key] as Record<string, unknown>,
        val as Record<string, unknown>
      ) as T[keyof T];
    } else if (val !== undefined) {
      result[key] = val as T[keyof T];
    }
  }
  return result;
}

class ThemeEngineImpl {
  private activeTheme: ResolvedTheme;

  private allThemes: Map<string, DroidTheme> = new Map();

  private terminalOverridden = false;

  private terminalOverrideGeneration = 0;

  private pendingRestoreGeneration: number | undefined;

  private overrideTerminalColors = false;

  private processExitSafetyRegistered = false;

  /**
   * Detected terminal appearance, consumed by `loadTheme(BuiltInThemeName.Auto)`.
   * Set at startup after the OSC 11 query resolves, and updated when the
   * terminal reports a background change. Defaults to dark so anything that
   * calls loadTheme(Auto) before detection completes still gets a sane palette.
   */
  private detectedAppearance: KnownTerminalAppearance = TerminalAppearance.Dark;

  /**
   * True when the current activeTheme was resolved from BuiltInThemeName.Auto.
   * Lets the theme selector show "auto (currently factory-light)".
   */
  private resolvedFromAuto = false;

  private readonly autoThemeChangeListeners = new Set<() => void>();

  constructor() {
    this.activeTheme = this.resolveTheme(factoryDark);
    setThemeColors(this.activeTheme);
    this.rebuildThemeMap(false);
  }

  /**
   * Rebuild the combined map of built-in + user themes. A user theme with a
   * built-in name replaces the built-in entry: persisted shadowing themes
   * (e.g. a customized `factory-dark`) keep working.
   */
  private rebuildThemeMap(includeUserThemes = true): void {
    this.allThemes.clear();
    for (const [name, theme] of Object.entries(builtInThemes)) {
      this.allThemes.set(name, theme);
    }
    if (includeUserThemes) {
      for (const userTheme of loadUserThemes()) {
        this.allThemes.set(userTheme.name, userTheme);
      }
    }
  }

  /** Resolve a theme by following its `extends` chain */
  private resolveTheme(theme: DroidTheme): ResolvedTheme {
    if (!theme.extends) {
      return { ...theme };
    }

    const visited = new Set<string>();
    let current = theme;
    const chain: DroidTheme[] = [current];

    while (current.extends && !visited.has(current.extends)) {
      visited.add(current.extends);
      const parent =
        this.allThemes.get(current.extends) ?? builtInThemes[current.extends];
      if (!parent) break;
      chain.push(parent);
      current = parent;
    }

    // Merge from base (last) to leaf (first)
    let merged: DroidTheme = { ...chain[chain.length - 1] };
    for (let i = chain.length - 2; i >= 0; i--) {
      merged = deepMerge(
        merged as unknown as Record<string, unknown>,
        chain[i] as unknown as Partial<Record<string, unknown>>
      ) as unknown as DroidTheme;
    }

    const { extends: _ext, ...rest } = merged;
    return rest;
  }

  /**
   * Set the detected terminal appearance. Used by
   * `loadTheme(BuiltInThemeName.Auto)` to pick between factory-light and
   * factory-dark.
   */
  setDetectedAppearance(appearance: KnownTerminalAppearance): void {
    this.detectedAppearance = appearance;
    if (this.resolvedFromAuto) {
      // Re-resolve so the in-memory active theme reflects the latest
      // detection if anyone has already loaded the Auto sentinel.
      this.loadTheme(BuiltInThemeName.Auto);
    }
  }

  /**
   * Follow a terminal background change reported while running. Re-resolves
   * and applies the Auto theme when it is active and the appearance flipped,
   * then notifies listeners so committed output repaints in the new palette.
   */
  followTerminalAppearance(appearance: KnownTerminalAppearance): void {
    // The override can turn on while a background query is in flight.
    if (
      !this.shouldQueryTerminalBackground() ||
      appearance === this.detectedAppearance
    ) {
      return;
    }
    this.restoreTheme();
    this.setDetectedAppearance(appearance);
    this.applyTheme();
    for (const listener of this.autoThemeChangeListeners) {
      listener();
    }
  }

  /**
   * Whether a terminal color scheme report should be answered with a
   * background query. While the theme overrides the terminal background, the
   * reply is the theme's own color and cannot reveal the user's switch.
   */
  shouldQueryTerminalBackground(): boolean {
    return (
      this.resolvedFromAuto &&
      !(this.overrideTerminalColors && this.activeTheme.terminal?.background)
    );
  }

  /** Subscribe to Auto theme switches made by `followTerminalAppearance`. */
  onAutoThemeChange(listener: () => void): () => void {
    this.autoThemeChangeListeners.add(listener);
    return () => {
      this.autoThemeChangeListeners.delete(listener);
    };
  }

  /** Resolve BuiltInThemeName.Auto to a concrete theme name. */
  resolveAutoTheme(): BuiltInThemeName {
    return this.detectedAppearance === TerminalAppearance.Light
      ? BuiltInThemeName.FactoryLight
      : BuiltInThemeName.FactoryDark;
  }

  /** True when the active theme was loaded via the Auto sentinel. */
  isResolvedFromAuto(): boolean {
    return this.resolvedFromAuto;
  }

  /**
   * Load and activate a theme by name. Always rescans user themes so a user
   * theme shadowing a built-in name keeps overriding it, exactly as persisted
   * configuration resolved before the startup-sensitive constructor fast
   * path existed; only the constructor's default paint skips the scan.
   */
  loadTheme(name: string): boolean {
    this.rebuildThemeMap();

    if (name === BuiltInThemeName.Auto) {
      const resolvedName = this.resolveAutoTheme();
      const theme = this.allThemes.get(resolvedName);
      if (!theme) return false;
      this.activeTheme = this.resolveTheme(theme);
      setThemeColors(this.activeTheme);
      this.resolvedFromAuto = true;
      return true;
    }

    const theme = this.allThemes.get(name);
    if (!theme) return false;

    this.activeTheme = this.resolveTheme(theme);
    if (!builtInThemes[name]) {
      this.activeTheme.isUserTheme = true;
    }
    setThemeColors(this.activeTheme);
    this.resolvedFromAuto = false;
    return true;
  }

  /** Get the currently active theme name */
  getActiveThemeName(): string {
    return this.activeTheme.name;
  }

  /** Get whether the currently active theme is light or dark */
  getActiveThemeAppearance(): ResolvedTheme['appearance'] {
    return this.activeTheme.appearance;
  }

  /**
   * The terminal background and foreground the active theme draws against:
   * its own, or those of the built-in theme of its appearance where it sets
   * no pair.
   */
  getTerminalColors(): { background?: string; foreground?: string } {
    const own = this.activeTheme.terminal;
    const terminal =
      own?.background && own.foreground
        ? own
        : builtInThemes[
            this.activeTheme.appearance === 'light'
              ? BuiltInThemeName.FactoryLight
              : BuiltInThemeName.FactoryDark
          ]?.terminal;
    return {
      background: terminal?.background,
      foreground: terminal?.foreground,
    };
  }

  /** Get all available theme names */
  getAvailableThemes(): Array<{
    name: string;
    appearance: string;
    isUserTheme: boolean;
  }> {
    this.rebuildThemeMap();
    return Array.from(this.allThemes.entries()).map(([name, theme]) => ({
      name,
      appearance: theme.appearance,
      isUserTheme: !builtInThemes[name],
    }));
  }

  /** Map resolved theme colors to the ColorPalette interface */
  getColors(): ColorPalette {
    return getThemeColors();
  }

  /** Map resolved theme colors to the McColorPalette interface */
  getMcColors(): McColorPalette {
    const mc = this.activeTheme.colors.mc;
    if (!mc) return DEFAULT_MC;
    return { ...DEFAULT_MC, ...mc } as McColorPalette;
  }

  /**
   * The `/context` map's tile backgrounds: the theme's own over the built-in
   * tones of its appearance, so text stays readable on a tile a theme
   * leaves unset.
   */
  getContextMapColors(): ContextMapTileColors {
    const base = DEFAULT_CONTEXT_MAP[this.activeTheme.appearance];
    const own = this.activeTheme.colors.contextMap;
    return {
      tile: { ...base.tile, ...own?.tile },
      selectedTile: { ...base.selectedTile, ...own?.selectedTile },
    };
  }

  /** Map resolved theme colors to the markdown color palette */
  getMarkdownColors(): ThemeMarkdownColors {
    return { ...this.activeTheme.colors.markdown };
  }

  /** Map resolved theme colors to the syntax highlighter color mapping */
  getSyntaxColors(): Record<string, string> {
    return this.activeTheme.colors.syntax ?? factoryDark.colors.syntax ?? {};
  }

  /** Set whether themes are allowed to override terminal colors via OSC sequences */
  setOverrideTerminalColors(enabled: boolean): void {
    this.overrideTerminalColors = enabled;
  }

  /** Get whether themes are allowed to override terminal colors via OSC sequences */
  getOverrideTerminalColors(): boolean {
    return this.overrideTerminalColors;
  }

  /**
   * Apply the active theme's terminal overrides via OSC escape sequences.
   * Only sends OSC sequences when overrideTerminalColors is enabled.
   * Theme colors are always available via getColors() for in-app rendering
   * regardless of this setting.
   */
  applyTheme(): void {
    const term = this.activeTheme.terminal;
    if (!term || !this.overrideTerminalColors) return;

    const sequences: string[] = [];

    if (term.foreground) {
      sequences.push(`\x1b]10;${term.foreground}\x07`);
    }
    if (term.background) {
      sequences.push(`\x1b]11;${term.background}\x07`);
    }
    if (term.cursor) {
      sequences.push(`\x1b]12;${term.cursor}\x07`);
    }
    if (term.ansi) {
      for (let i = 0; i < ANSI_INDEX_ORDER.length; i++) {
        const color = term.ansi[ANSI_INDEX_ORDER[i]];
        if (color) {
          sequences.push(`\x1b]4;${i};${color}\x07`);
        }
      }
    }
    if (sequences.length === 0) return;

    // Own restoration synchronously before the first palette mutation. The
    // coordinator hook is installed by run.ts, but this lower-level safety net
    // also protects callers that apply a theme before or outside that entrypoint.
    this.registerProcessExitSafetyIfNeeded();
    this.terminalOverrideGeneration += 1;
    this.terminalOverridden = true;
    process.stdout.write(sequences.join(''));
  }

  /** Reset the terminal to the user's original colors */
  resetTerminalColors(): void {
    if (!this.terminalOverridden) return;
    this.restoreTheme();
  }

  private registerProcessExitSafetyIfNeeded(): void {
    if (this.processExitSafetyRegistered) return;
    process.once('exit', () => {
      if (!this.terminalOverridden) return;
      try {
        const fd = process.stdout.fd;
        if (typeof fd === 'number' && !process.stdout.destroyed) {
          fs.writeSync(fd, TERMINAL_PALETTE_RESET);
        }
      } catch {
        this.terminalOverridden = false;
        this.pendingRestoreGeneration = undefined;
        return;
      }
      this.terminalOverridden = false;
      this.pendingRestoreGeneration = undefined;
    });
    this.processExitSafetyRegistered = true;
  }

  /**
   * Reset the terminal palette to its original values.
   * Called on exit to avoid polluting the user's shell.
   */
  restoreTheme(): void {
    if (!this.terminalOverridden) return;

    const generation = this.terminalOverrideGeneration;
    if (this.pendingRestoreGeneration === generation) return;
    this.pendingRestoreGeneration = generation;
    try {
      process.stdout.write(TERMINAL_PALETTE_RESET, () => {
        if (this.pendingRestoreGeneration === generation) {
          this.pendingRestoreGeneration = undefined;
        }
        if (this.terminalOverrideGeneration === generation) {
          this.terminalOverridden = false;
        }
      });
    } catch {
      // stdout may already be closed during exit
      this.pendingRestoreGeneration = undefined;
    }
  }
}

let instance: ThemeEngineImpl | null = null;

export function getThemeEngine(): ThemeEngineImpl {
  if (!instance) {
    instance = new ThemeEngineImpl();
  }
  return instance;
}

/**
 * The one startup theme sequence: terminal-color override, Auto resolution
 * from the detected appearance, load, and palette apply. Startup runs it
 * twice on shell launches (local settings for the first frame, resolved
 * settings after remote joins); restoring first keeps a provisional palette
 * from bleeding into a theme that does not set every color.
 */
export function applyStartupTheme({
  theme,
  overrideTerminalColors,
  appearance,
}: {
  theme: string | undefined;
  overrideTerminalColors: boolean;
  appearance: TerminalAppearance | undefined;
}): void {
  const engine = getThemeEngine();
  engine.restoreTheme();
  engine.setOverrideTerminalColors(overrideTerminalColors);
  if (!theme || theme === BuiltInThemeName.Auto) {
    if (
      appearance === TerminalAppearance.Light ||
      appearance === TerminalAppearance.Dark
    ) {
      engine.setDetectedAppearance(appearance);
    }
    engine.loadTheme(BuiltInThemeName.Auto);
  } else {
    engine.loadTheme(theme);
  }
  if (process.stdout.isTTY) {
    engine.applyTheme();
  }
}
