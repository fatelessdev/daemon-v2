export enum OpenAiPspStorageMode {
  FactoryManaged = 'factory_managed',
  CustomerManaged = 'customer_managed',
}

export enum DiffMode {
  Github = 'github',
  Unified = 'unified',
}

/** Internal model-harness override, not an SDK configuration option. */
export enum FileEditToolProfile {
  ApplyPatch = 'apply-patch',
  CreateEdit = 'create-edit',
}

/** Whether an Agent Readiness report may be uploaded to Factory. */
export enum ReadinessReportUploadMode {
  Ask = 'ask',
  Always = 'always',
  Never = 'never',
}

/**
 * Persisted impact level for an MCP tool/server approval. Mirrors RiskLevel
 * with an added 'none' for tools the resolver classifies as harmless. Kept as
 * a dedicated enum (rather than extending RiskLevel) so callers that switch
 * exhaustively on RiskLevel don't have to handle a new variant.
 */
export enum McpImpactLevel {
  None = 'none',
  Low = 'low',
  Medium = 'medium',
  High = 'high',
}

export enum SoundFocusMode {
  Always = 'always',
  Focused = 'focused',
  Unfocused = 'unfocused',
}

/**
 * Built-in sound identifiers shared between the CLI and the desktop/web
 * frontend. These string values are persisted in user settings, so adding
 * a new variant must be backwards compatible. Prefer keeping kebab-case
 * names that match the bundled WAV file basenames.
 */
export enum BuiltInSound {
  FX_OK01 = 'fx-ok01',
  FX_ACK01 = 'fx-ack01',
}

/** What settings load did with a hook settings entry it reports. */
export enum HookSettingsIssueOutcome {
  /** The entry is not loaded, along with every hook nested in it. */
  Ignored = 'ignored',
  /** The hook loads with the invalid option unset, so that option takes its default. */
  Defaulted = 'defaulted',
  /** The group loads unchanged, but its matcher, or one name in it, can never match. */
  NeverMatches = 'never-matches',
}

export enum TodoDisplayMode {
  Inline = 'inline',
  Pinned = 'pinned',
}

export enum CommandSource {
  Workspace = 'workspace',
  Global = 'global',
  Plugin = 'plugin',
}

export enum SubagentSoundMode {
  Off = 'off',
  Quiet = 'quiet',
  Inherit = 'inherit',
}

/**
 * Autonomy level applied to subagents spawned by the Task tool (Subagents V2).
 * Mirrors `AutonomyLevel` (off/low/medium/high) with an added `Inherit`, which
 * falls back to the parent session's autonomy level. Defaults to `Inherit`
 * when unset. Kept as a dedicated enum (rather than extending `AutonomyLevel`)
 * for the same reasons as `McpImpactLevel` vs `RiskLevel`: enum types cannot be
 * spread/extended, and this file may not import. The shared values are kept in
 * sync with `AutonomyLevel` by a compile-time guard in `settings/schema.ts`.
 */
export enum SubagentAutonomyLevel {
  Off = 'off',
  Low = 'low',
  Medium = 'medium',
  High = 'high',
  Inherit = 'inherit',
}

/**
 * Organization policy for naming the concrete model behind an Auto Model
 * pick on session model labels. Unset means `OffForEveryone`: the pick stays
 * hidden and members get no toggle. `UsersChoose` hands the decision to each
 * member's own `showRoutedModel` (default off); `OnForEveryone` shows it to
 * everyone. Routing itself is unaffected.
 */
export enum RoutedModelVisibilityPolicy {
  OffForEveryone = 'off_for_everyone',
  UsersChoose = 'users_choose',
  OnForEveryone = 'on_for_everyone',
}

/**
 * Result of resolving a session's subagent gating: should we play
 * normally, play the soft fallback chime, or skip the sound entirely?
 *
 * Lives alongside `SubagentSoundMode` so the gating helpers in
 * `soundGating.ts` can be reused by any platform (CLI, web, desktop).
 */
export enum SubagentSoundBehavior {
  Play = 'play',
  Quiet = 'quiet',
  Skip = 'skip',
}

/**
 * A skill validity rule outside the frontmatter schema that a skill broke.
 * Clients label it in the reader's language; `errors` carries the English.
 */
export enum SkillDefinitionIssue {
  MissingName = 'missing_name',
  InvalidNameCharacters = 'invalid_name_characters',
  NameWithoutLetterOrNumber = 'name_without_letter_or_number',
  MissingSystemPrompt = 'missing_system_prompt',
}
