export enum MessageVisibility {
  Both = 'both',
  LLMOnly = 'llm_only',
  UserOnly = 'user_only',
}

/** What a system notice reports, for readers that present one kind differently. */
export enum SystemNoticeKind {
  ReasoningEffortDisabled = 'reasoning_effort_disabled',
}

export enum MessageRoleNoSystem {
  User = 'user',
  Assistant = 'assistant',
  Tool = 'tool',
}

export enum MessageRole {
  User = 'user',
  Assistant = 'assistant',
  Tool = 'tool',
  System = 'system',
}

export enum MessageContentBlockType {
  Text = 'text',
  Image = 'image',
  Thinking = 'thinking',
  RedactedThinking = 'redacted_thinking',
  ToolUse = 'tool_use',
  ToolResult = 'tool_result',
  Document = 'document',
}

export enum MessageReactionAction {
  Add = 'add',
  Remove = 'remove',
}

export enum DocumentSourceType {
  Base64 = 'base64',
  Text = 'text',
}
