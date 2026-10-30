/** Portable configuration categories, excluding MCP and credentials. */
export enum ConfigItemCategory {
  Skill = 'skill',
  Instructions = 'instructions',
  HookSet = 'hook-set',
  Plugin = 'plugin',
  Droid = 'droid',
  Command = 'command',
}

/** Reasons emitted by configuration publication writers, not a closed wire reader. */
export enum ConfigPublicationConflictReason {
  ItemExists = 'item-exists',
  HeadMoved = 'head-moved',
  ItemDeleted = 'item-deleted',
  RevisionLimit = 'revision-limit',
}
