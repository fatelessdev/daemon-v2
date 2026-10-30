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
