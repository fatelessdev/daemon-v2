export enum FactoryBinaryName {
  Droid = 'droid',
}

export enum FactoryBinaryS3Prefix {
  Droid = 'factory-cli',
}

export enum TodoDisplayMode {
  Inline = 'inline',
  Pinned = 'pinned',
}

export enum ToolResultDisplay {
  Expanded = 'expanded',
  Compact = 'compact',
}

/**
 * TUI tool output mode, stored under `toolOutputDisplay`. Older CLIs only
 * accept {@link ToolResultDisplay} values under `toolResultDisplay`, so the
 * new values live under their own key.
 *
 * Compact is only the mode the CLI renders while the concise release gate is
 * off. It is never written to `toolOutputDisplay`, and with the gate on any
 * stored or legacy `compact` reads as Concise.
 */
export enum ToolOutputDisplay {
  Expanded = 'expanded',
  Compact = 'compact',
  Concise = 'concise',
  Minimal = 'minimal',
}

export enum TuiDisplay {
  Scrollback = 'scrollback',
  Fullscreen = 'fullscreen',
}

export enum OutputStyle {
  Default = 'default',
  Concise = 'concise',
}

export enum LogoAnimationMode {
  Once = 'once',
  Always = 'always',
  Off = 'off',
}

export enum DiffMode {
  Github = 'github',
  Unified = 'unified',
}

export enum SessionSurface {
  InteractiveTui = 'interactive-tui',
  Exec = 'exec',
  SubAgent = 'sub-agent',
  Daemon = 'daemon',
}
