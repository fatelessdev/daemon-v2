import type { MarkdownConfig } from '@/utils/markdown/types';

/** The columns the input area indents a pending AskUser form or picker by. */
export const PENDING_USER_INPUT_INDENT = 3;

/** The question, the form's title: bold, with no links or diagrams to open. */
export const ASK_USER_MARKDOWN_CONFIG = {
  allowTerminalLinks: false,
  allowMermaid: false,
  bold: true,
} satisfies Partial<MarkdownConfig>;

/**
 * A question the review lists above its answer: drawn as the title is, not
 * bold.
 */
export const ASK_USER_REVIEW_MARKDOWN_CONFIG = {
  ...ASK_USER_MARKDOWN_CONFIG,
  bold: false,
} satisfies Partial<MarkdownConfig>;
