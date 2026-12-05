import { BuiltInThemeName } from '@factory/common/theme/enums';

import type { DroidTheme } from '@/theme/types';

/**
 * Factory Dark — the default Droid theme.
 *
 * All hex values are the exact ANSI-256-safe colors the CLI used
 * before the theme system was introduced, preserving the original
 * warm-gray aesthetic from the Mission Control reskin.
 */
// eslint-disable-next-line factory/constants-file-organization
export const factoryDark: DroidTheme = {
  name: BuiltInThemeName.FactoryDark,
  appearance: 'dark',

  colors: {
    // ── Chat palette (original COLORS_DARK) ──────────────────────────
    primary: '#d75f00', // 166 – brand orange
    border: '#878787', // 102 – medium gray
    success: '#afaf5f', // 41  – green
    error: '#d75f5f', // 167 – muted red
    warning: '#ffaf00', // 214 – amber
    spec: '#afafff', // 147 – lavender
    agi: '#afaf5f', // olive yellow-green for mission/orchestrator UI
    btw: '#8fb9c9', // muted cyan for /btw side-conversations
    asciiArt: '#d75f00', // 166 – brand orange
    headerLogo: '#eeeeee', // 255 – near-white (DROID ASCII logo)
    toolName: '#d7875f', // 173 – warm muted orange
    toolParam: '#b2b2b2', // 249 – MC tool param gray
    hookBadgeBg: '#af87ff', // 141 – purple
    hookBadgeFg: '#000000', // 0   – black
    toolBadgeBg: '#FEB17F', // warm peach
    toolBadgeFg: '#000000', // 0   – black
    statusActive: '#00ff00', // bright green for active status dots
    highlight: '#d78700', // 172 – amber highlight
    highlightDanger: '#d75f5f', // 167 – muted red
    disconnected: '#ff8787', // 210 – soft red
    gitAdditions: '#7db87a', // pastel green for +lines
    gitDeletions: '#b87a7a', // pastel red for -lines
    text: {
      primary: '#eeeeee', // 255 – near-white
      secondary: '#a8a8a8', // 248 – light gray
      muted: '#767676', // 243 – mid gray
      userText: '#D8D4D2', // warm near-white
      userBg: '#262626', // 235 – slightly lighter than terminal bg for user messages
      selectionBg: '#303030', // 236 – focused Droids View / missions list row
      userSymbol: '#d75f00', // 166 – brand orange vertical bar
      helpKey: '#908a86', // help bar keyboard shortcuts
      helpLabel: '#645e5a', // help bar descriptions
      menuTitle: '#eeeeee', // near-white – menu titles
      menuSectionHeader: '#eeeeee', // near-white – menu section headers
      modelMultiplier: '#5f8787', // model token multiplier
      queuedSymbol: '#a04800', // dim orange – queued message left bar
      queuedText: '#8a8a8a', // gray – queued message text
    },
    diff: {
      added: '#5fff5f', // 83  – bright green
      addedBg: '#0a2e10', // dark green bg
      addedWordBg: '#1a5a22', // brighter green for word highlights
      removed: '#ff5f5f', // 203 – red
      removedBg: '#2e0a0a', // dark red bg
      removedWordBg: '#5a1a1a', // brighter red for word highlights
      border: '#585858', // 240 – dark gray
      lineNumber: '#767676', // 243 – mid gray
      header: '#5fafd7', // 74  – steel blue
      unchanged: '#767676', // 243 – mid gray
      dimUnchanged: '#5f5f5f', // 59  – dim gray
    },

    // ── Markdown rendering ──────────────────────────────────────────
    markdown: {
      bold: '#bcbcbc', // 250 – light gray
      italic: '#bcbcbc', // 250 – light gray
      code: '#8a8a8a', // 245 – medium gray
      link: '#af87af', // 139 – muted purple
      heading: '#dadada', // 253 – near-white
      blockquote: '#8a8a8a', // 245 – medium gray
      strikethrough: '#8a8a8a', // 245 – medium gray
    },

    // ── Mermaid diagram rendering ──────────────────────────────────────
    mermaid: {
      text: '#dadada', // 253 – near-white labels
      border: '#878787', // 102 – medium gray box borders
      line: '#626262', // 241 – dim gray edge paths
      arrow: '#d7875f', // 173 – warm orange arrowheads
    },

    // ── Mission Control palette (original MC_COLORS_DARK) ────────────
    mc: {
      emphasis: '#eeeeee', // 255 – Titles, active items, counts
      primary: '#dadada', // 253 – Main readable text
      secondary: '#8a8a8a', // 245 – Supporting info, labels
      tertiary: '#626262', // 241 – Bullets, timestamps
      ghost: '#3a3a3a', // 237 – Barely visible structural hints
      dataValue: '#9e9e9e', // 247 – Key data points
      paused: '#dadada', // 253 – Paused progress bar
      border: '#4e4e4e', // 239 – Dark gray border
      active: '#ff5f00', // 202 – Mica orange
      done: '#afaf5f', // 143 – Olive yellow-green
      fail: '#af5f5f', // 131 – Wine
      info: '#626262', // 241 – Info text
      ref: '#5f8787', // 66  – Feature references
      worker: '#878787', // 244 – Worker IDs
      progress: '#00d75f', // 42  – Green progress bar
      barFillFrom: '#ff5f00', // 202 – Mica orange
      barFillTo: '#ff5f00', // 202 – Mica orange
      barEmpty: '#585858', // 240 – Empty bar ░
      hlBg: '#bcbcbc', // 250 – Highlight background
      hlFg: '#080808', // 232 – Highlight foreground
      t2: '#e4e4e4', // 254 – Assistant message text
      t4: '#bcbcbc', // 250 – Section headers
      t6: '#b2b2b2', // 249 – Tool names, tool params
      t9: '#808080', // 244 – Bullet item text
      t12: '#626262', // 241 – "+N more" text, timestamps
      ts: '#626262', // 241 – Progress log timestamps
      qb: '#585858', // 240 – Blockquote ▌
    },

    // ── Syntax highlighting ─────────────────────────────────────────
    syntax: {
      'hljs-keyword': '#afafff', // lavender (magenta slot)
      'hljs-built_in': '#5f8787', // teal (cyan slot)
      'hljs-type': '#ffaf00', // amber (yellow slot)
      'hljs-literal': '#ffaf00', // amber
      'hljs-number': '#ffaf00', // amber
      'hljs-string': '#00d75f', // green
      'hljs-doctag': '#00d75f', // green
      'hljs-quote': '#00d75f', // green
      'hljs-comment': '#767676', // mid gray
      'hljs-function': '#5fafd7', // steel blue
      'hljs-class': '#5fafd7', // steel blue
      'hljs-title': '#5fafd7', // steel blue
      'hljs-variable': '#d75f5f', // muted red
      'hljs-attr': '#d75f5f', // muted red
      'hljs-property': '#5f8787', // teal
      'hljs-tag': '#d75f5f', // muted red
      'hljs-name': '#d75f5f', // muted red
      'hljs-selector-tag': '#d75f5f', // muted red
      'hljs-selector-class': '#ffaf00', // amber
      'hljs-selector-id': '#ffaf00', // amber
      'hljs-value': '#00d75f', // green
      'hljs-params': '#eeeeee', // near-white
      'hljs-meta': '#767676', // mid gray
      'hljs-regexp': '#d75f5f', // muted red
      'hljs-operator': '#eeeeee', // near-white
      'hljs-punctuation': '#eeeeee', // near-white
      'hljs-symbol': '#5f8787', // teal
      'hljs-bullet': '#5f8787', // teal
      'hljs-link': '#5fafd7', // steel blue
      'hljs-emphasis': '#eeeeee', // near-white
      'hljs-strong': '#eeeeee', // near-white
      'hljs-section': '#5fafd7', // steel blue
      'hljs-addition': '#00d75f', // green
      'hljs-deletion': '#d75f5f', // muted red
      'hljs-subst': '#eeeeee', // near-white
      'hljs-template-tag': '#afafff', // lavender
      'hljs-template-variable': '#d75f5f', // muted red
    },
  },

  // ── Terminal ANSI palette (OSC overrides) ────────────────────────
  // Defines what the ANSI names in syntax colors resolve to.
  terminal: {
    background: '#1c1c1c', // 234 – near-black
    foreground: '#eeeeee', // 255 – near-white
    cursor: '#d75f00', // 166 – brand orange
    ansi: {
      black: '#1c1c1c', // 234
      red: '#d75f5f', // 167
      green: '#00d75f', // 41
      yellow: '#ffaf00', // 214
      blue: '#5fafd7', // 74
      magenta: '#afafff', // 147
      cyan: '#5f8787', // 66
      white: '#dadada', // 253
      brightBlack: '#767676', // 243
      brightRed: '#ff5f5f', // 203
      brightGreen: '#5fff5f', // 83
      brightYellow: '#ffd75f', // 221
      brightBlue: '#87afd7', // 110
      brightMagenta: '#d7afff', // 183
      brightCyan: '#87d7d7', // 116
      brightWhite: '#eeeeee', // 255
    },
  },
};
