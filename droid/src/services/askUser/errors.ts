import { ToolAbortError } from '@factory/logging/errors';

/**
 * A prompt closed without an answer: Esc in the TUI, a client's cancelled
 * answer, or the host withdrawing it as it stops, closes or cannot ask. It
 * keeps ToolAbortError's class and name, so every check for an interrupt
 * reads it as one; Script reads the subclass to tell a closed prompt from any
 * other abort a call reports, such as a transport's.
 */
export class PromptCancelledError extends ToolAbortError {}
