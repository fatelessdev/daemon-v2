/**
 * Session title auto-generation stage.
 */
export enum SessionTitleAutoStage {
  FirstMessage = 'first_message',
  FirstFileEdit = 'first_file_edit',
}

/**
 * Compaction summary kind.
 */
export enum CompactionSummaryKind {
  LlmSummary = 'llm_summary',
  ProviderSwitchSerialization = 'provider_switch_serialization',
}

/**
 * Result payload stored for a completed agent turn.
 */
export enum AgentTurnResultKind {
  Structured = 'structured',
  Text = 'text',
  Null = 'null',
}
