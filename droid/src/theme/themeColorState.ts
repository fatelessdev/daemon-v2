import type { ColorPalette } from '@/components/chat/types';
import { factoryDark } from '@/theme/themes';
import type { ResolvedTheme } from '@/theme/types';

function toColorPalette(theme: ResolvedTheme): ColorPalette {
  const c = theme.colors;
  return {
    primary: c.primary,
    border: c.border,
    success: c.success,
    error: c.error,
    warning: c.warning,
    spec: c.spec,
    agi: c.agi,
    missionV2: c.missionV2 ?? theme.terminal?.ansi?.blue ?? c.spec,
    btw: c.btw,
    queuedAccentPurple: theme.terminal?.ansi?.magenta ?? c.spec,
    asciiArt: c.asciiArt,
    headerLogo: c.headerLogo,
    toolName: c.toolName,
    toolParam: c.toolParam,
    hookBadgeBg: c.hookBadgeBg,
    hookBadgeFg: c.hookBadgeFg,
    toolBadgeBg: c.toolBadgeBg,
    toolBadgeFg: c.toolBadgeFg,
    statusActive: c.statusActive,
    highlight: c.highlight,
    highlightDanger: c.highlightDanger,
    disconnected: c.disconnected,
    gitAdditions: c.gitAdditions ?? 'magenta',
    gitDeletions: c.gitDeletions ?? 'cyan',
    text: {
      primary: c.text.primary,
      secondary: c.text.secondary,
      muted: c.text.muted,
      userText: c.text.userText ?? c.text.user ?? 'black',
      userBg: c.text.userBg ?? '',
      selectionBg: c.text.selectionBg ?? c.text.userBg ?? '',
      userSymbol: c.text.userSymbol ?? c.border,
      helpKey: c.text.helpKey ?? c.text.muted,
      helpLabel: c.text.helpLabel ?? c.text.muted,
      menuTitle: c.text.menuTitle ?? c.text.primary,
      menuSectionHeader: c.text.menuSectionHeader ?? c.text.primary,
      modelMultiplier: c.text.modelMultiplier ?? c.text.muted,
      queuedSymbol: c.text.queuedSymbol ?? c.primary,
      queuedText: c.text.queuedText ?? c.text.muted,
      info: c.text.info ?? c.spec,
    },
    diff: {
      added: {
        text: c.diff.added,
        bg: c.diff.addedBg ?? '',
        wordBg: c.diff.addedWordBg ?? '',
      },
      removed: {
        text: c.diff.removed,
        bg: c.diff.removedBg ?? '',
        wordBg: c.diff.removedWordBg ?? '',
      },
      border: c.diff.border,
      lineNumber: c.diff.lineNumber,
      header: c.diff.header,
      unchanged: {
        text: c.diff.unchanged,
        dimText: c.diff.dimUnchanged,
      },
    },
    markdown: { ...c.markdown },
    mermaid: {
      text: c.mermaid?.text ?? c.text.primary,
      border: c.mermaid?.border ?? c.border,
      line: c.mermaid?.line ?? c.text.muted,
      arrow: c.mermaid?.arrow ?? c.toolName,
      corner: c.mermaid?.corner,
      junction: c.mermaid?.junction,
    },
    subagent: {
      badgeColors: [
        { bg: c.toolBadgeBg, fg: c.toolBadgeFg },
        { bg: c.spec, fg: c.toolBadgeFg },
        { bg: c.hookBadgeBg, fg: c.hookBadgeFg },
        { bg: c.success, fg: c.text.primary },
        { bg: c.warning, fg: c.toolBadgeFg },
        { bg: c.error, fg: c.text.primary },
        { bg: c.primary, fg: c.toolBadgeFg },
        { bg: c.highlight, fg: c.toolBadgeFg },
      ],
      placeholderBg: c.diff.border,
      placeholderFg: c.text.muted,
      resultBadgeBg: c.spec,
      resultBadgeFg: c.toolBadgeFg,
      panelBg: c.primary,
    },
  };
}

let colors = toColorPalette(factoryDark);

/**
 * Replaces the process-wide rendered palette. ThemeEngine calls this on
 * every accepted theme activation; nothing else may write it, or the COLORS
 * proxy and the active theme drift apart.
 */
export function setThemeColors(theme: ResolvedTheme): void {
  colors = toColorPalette(theme);
}

/**
 * The palette currently rendered by every themed component (via the COLORS
 * proxy). Defaults to factory-dark before any theme loads so pre-theme
 * paints are never colorless.
 */
export function getThemeColors(): ColorPalette {
  return colors;
}
