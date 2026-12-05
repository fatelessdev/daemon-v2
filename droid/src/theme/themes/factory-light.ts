import { BuiltInThemeName } from '@factory/common/theme/enums';

import type { DroidTheme } from '@/theme/types';

/**
 * Factory Light — a crisp, standalone light terminal theme.
 *
 * Designed for bright backgrounds with strong contrast ratios.
 * Every color has been chosen to be legible on a light (#f5f5f5) canvas.
 */
// eslint-disable-next-line factory/constants-file-organization
export const factoryLight: DroidTheme = {
  name: BuiltInThemeName.FactoryLight,
  appearance: 'light',

  colors: {
    // ── Chat palette ────────────────────────────────────────────────
    primary: '#d75f00', // brand orange – visible on light bg
    border: '#b0b0b0', // soft gray border, visible but not harsh
    success: '#2e7d32', // deep green – strong contrast on light
    error: '#c62828', // deep red
    warning: '#e65100', // burnt orange – distinct from primary
    spec: '#0057a8', // deep blue – strong readability
    agi: '#2e7d32', // deep green
    btw: '#3d7a92', // deep teal for /btw side-conversations
    asciiArt: '#d75f00', // brand orange
    headerLogo: '#000000', // black – DROID ASCII logo
    toolName: '#b35900', // dark warm orange
    toolParam: '#5a5a5a', // dark gray
    hookBadgeBg: '#7b1fa2', // deep purple
    hookBadgeFg: '#ffffff', // white
    toolBadgeBg: '#ff9800', // warm orange
    toolBadgeFg: '#000000', // black
    statusActive: '#00c853', // bright green for active status dots
    highlight: '#e65100', // burnt orange
    highlightDanger: '#c62828', // deep red
    disconnected: '#ef5350', // bright red
    gitAdditions: '#659e62', // pastel green for +lines
    gitDeletions: '#9e6262', // pastel red for -lines
    text: {
      primary: '#1a1a1a', // near-black – maximum readability
      secondary: '#4a4a4a', // dark gray
      muted: '#6b6b6b', // mid gray – still readable on light
      userText: '#000000', // black – user message text
      userBg: '#e8e8e8', // light gray – user message background
      userSymbol: '#d75f00', // brand orange – user message left bar
      helpKey: '#000000', // black – help bar keyboard shortcuts
      helpLabel: '#8a8a8a', // help bar descriptions
      menuTitle: '#000000', // black – menu titles
      menuSectionHeader: '#000000', // black – menu section headers
      modelMultiplier: '#8a8a8a', // model token multiplier
      queuedSymbol: '#c47a30', // muted orange – queued message left bar
      queuedText: '#6b6b6b', // mid gray – queued message text
    },
    diff: {
      added: '#2e7d32', // deep green – readable on light bg
      addedBg: '#90c898', // light green bg
      addedWordBg: '#60a868', // brighter green for word highlights
      removed: '#c62828', // deep red
      removedBg: '#e8b0b4', // light red bg
      removedWordBg: '#c87878', // brighter red for word highlights
      border: '#b0b0b0', // medium gray
      lineNumber: '#8a8a8a', // subdued gray
      header: '#0057a8', // deep blue
      unchanged: '#8a8a8a', // subdued gray
      dimUnchanged: '#b0b0b0', // lighter gray
    },

    // ── Markdown rendering ──────────────────────────────────────────
    markdown: {
      bold: '#1a1a1a', // near-black
      italic: '#4a4a4a', // dark gray
      code: '#5a5a5a', // medium-dark gray
      link: '#0057a8', // deep blue
      heading: '#1a1a1a', // near-black
      blockquote: '#6b6b6b', // mid gray
      strikethrough: '#8a8a8a', // subdued gray
    },

    // ── Mermaid diagram rendering ──────────────────────────────────────
    mermaid: {
      text: '#1a1a1a', // near-black labels
      border: '#b0b0b0', // soft gray box borders
      line: '#7a7a7a', // mid gray edge paths
      arrow: '#b35900', // dark orange arrowheads
    },

    // ── Mission Control palette ─────────────────────────────────────
    mc: {
      emphasis: '#1a1a1a', // Titles, active items, counts
      primary: '#2a2a2a', // Main readable text
      secondary: '#5a5a5a', // Supporting info, labels
      tertiary: '#7a7a7a', // Bullets, timestamps
      ghost: '#c8c8c8', // Barely visible structural hints
      dataValue: '#3a3a3a', // Key data points – dark enough to pop
      paused: '#7a7a7a', // Paused progress bar
      border: '#b0b0b0', // Medium gray border
      active: '#d75f00', // Brand orange
      done: '#2e7d32', // Deep green
      fail: '#c62828', // Deep red
      info: '#7a7a7a', // Info text
      ref: '#00695c', // Dark teal – readable on light
      worker: '#5a5a5a', // Worker IDs
      progress: '#2e7d32', // Green progress bar
      barFillFrom: '#d75f00', // Gradient start – brand orange
      barFillTo: '#ff7700', // Gradient end – brighter orange
      barEmpty: '#d8d8d8', // Light gray empty bar
      hlBg: '#fff3e0', // Warm light highlight bg (light theme!)
      hlFg: '#1a1a1a', // Dark text on light highlight
      t2: '#1a1a1a', // Assistant message text
      t4: '#4a4a4a', // Section headers
      t6: '#5a5a5a', // Tool names, tool params
      t9: '#6b6b6b', // Bullet item text
      t12: '#8a8a8a', // "+N more" text, timestamps
      ts: '#8a8a8a', // Progress log timestamps
      qb: '#c8c8c8', // Blockquote ▌
    },

    // ── Syntax highlighting ─────────────────────────────────────────
    syntax: {
      'hljs-keyword': '#7b1fa2', // purple – keywords pop on light
      'hljs-built_in': '#00695c', // dark teal
      'hljs-type': '#c62828', // deep red
      'hljs-literal': '#c62828', // deep red
      'hljs-number': '#c62828', // deep red
      'hljs-string': '#2e7d32', // deep green
      'hljs-doctag': '#2e7d32', // deep green
      'hljs-quote': '#2e7d32', // deep green
      'hljs-comment': '#8a8a8a', // gray – subdued but visible
      'hljs-function': '#0057a8', // deep blue
      'hljs-class': '#0057a8', // deep blue
      'hljs-title': '#0057a8', // deep blue
      'hljs-variable': '#6a1b9a', // dark purple
      'hljs-attr': '#6a1b9a', // dark purple
      'hljs-property': '#00695c', // dark teal
      'hljs-tag': '#c62828', // deep red
      'hljs-name': '#c62828', // deep red
      'hljs-selector-tag': '#c62828', // deep red
      'hljs-selector-class': '#b35900', // dark orange
      'hljs-selector-id': '#b35900', // dark orange
      'hljs-value': '#2e7d32', // deep green
      'hljs-params': '#1a1a1a', // near-black
      'hljs-meta': '#8a8a8a', // gray
      'hljs-regexp': '#c62828', // deep red
      'hljs-operator': '#1a1a1a', // near-black
      'hljs-punctuation': '#4a4a4a', // dark gray
      'hljs-symbol': '#00695c', // dark teal
      'hljs-bullet': '#00695c', // dark teal
      'hljs-link': '#0057a8', // deep blue
      'hljs-emphasis': '#1a1a1a', // near-black
      'hljs-strong': '#1a1a1a', // near-black
      'hljs-section': '#0057a8', // deep blue
      'hljs-addition': '#2e7d32', // deep green
      'hljs-deletion': '#c62828', // deep red
      'hljs-subst': '#1a1a1a', // near-black
      'hljs-template-tag': '#7b1fa2', // purple
      'hljs-template-variable': '#6a1b9a', // dark purple
    },
  },

  // ── Terminal ANSI palette (OSC overrides for light bg) ───────────
  terminal: {
    background: '#f5f5f5', // warm light gray bg
    foreground: '#1a1a1a', // near-black text
    cursor: '#d75f00', // brand orange
    ansi: {
      black: '#1a1a1a', // near-black
      red: '#c62828', // deep red
      green: '#2e7d32', // deep green
      yellow: '#e65100', // burnt orange
      blue: '#0057a8', // deep blue
      magenta: '#7b1fa2', // deep purple
      cyan: '#00695c', // dark teal
      white: '#f5f5f5', // light bg
      brightBlack: '#8a8a8a', // mid gray
      brightRed: '#ef5350', // bright red
      brightGreen: '#43a047', // bright green
      brightYellow: '#ff9800', // warm orange
      brightBlue: '#1e88e5', // bright blue
      brightMagenta: '#ab47bc', // bright purple
      brightCyan: '#00897b', // bright teal
      brightWhite: '#ffffff', // white
    },
  },
};
