const SPEC_HANDOFF_OPENING_LINE = 'Implement the following plan:';
const SPEC_HANDOFF_DETAILS_LEAD =
  'If you need specific details from the planning session';
const SPEC_HANDOFF_CLOSING_PATTERN =
  /\n\nIf you need specific details from the planning session[^\n]*, read the full (?:transcript|spec) at: [^\n]+$/;

/**
 * Builds the first user message of a session started from an approved spec.
 * `isSpecHandoffPrompt` recognizes exactly this shape, so change both together.
 */
export function buildSpecHandoffPrompt({
  plan,
  userComment,
  sourceTranscriptPath,
  specFilePath,
}: {
  plan: string;
  userComment?: string;
  sourceTranscriptPath?: string;
  specFilePath: string;
}): string {
  return [
    SPEC_HANDOFF_OPENING_LINE,
    userComment ? `User note: ${userComment}` : undefined,
    plan,
    sourceTranscriptPath
      ? `${SPEC_HANDOFF_DETAILS_LEAD} (like exact code snippets, error messages, or content generated), read the full transcript at: ${sourceTranscriptPath}`
      : `${SPEC_HANDOFF_DETAILS_LEAD}, read the full spec at: ${specFilePath}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Whether `text` is a message `buildSpecHandoffPrompt` produced. Requires its
 * opening line and its closing pointer, so a typed message that only starts
 * the same way is not mistaken for a handoff.
 */
export function isSpecHandoffPrompt(text: string): boolean {
  return (
    text.startsWith(`${SPEC_HANDOFF_OPENING_LINE}\n\n`) &&
    SPEC_HANDOFF_CLOSING_PATTERN.test(text)
  );
}
