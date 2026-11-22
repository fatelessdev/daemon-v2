import { createHash } from 'node:crypto';

/**
 * Claude Code's billing block carries a 3-hex code taken from a few
 * characters of the first user message, so the code must match the messages
 * the relay actually sends. Decoded from `claude` 2.1.329
 * (docs/claude-plan-relay.md, step 1): sha256(salt + text[4] + text[7] +
 * text[20] + version), first 3 hex digits, "0" for a missing character.
 */
const SALT = '59cf53e54c78';
const POSITIONS = [4, 7, 20] as const;

const HEADER_PATTERN =
  /^(x-anthropic-billing-header: cc_version=)(\d+\.\d+\.\d+)\.([0-9a-f]{3})(;.*)$/s;

type MessageLike = { role?: unknown; content?: unknown };

/** The text Claude Code hashes: the first text block (or string content) of the first user message. */
export function firstUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  const first = (messages as MessageLike[]).find((m) => m?.role === 'user');
  const content = first?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  for (const block of content as { type?: unknown; text?: unknown }[]) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      return block.text;
    }
  }
  return '';
}

export function billingCode(text: string, version: string): string {
  // Code units, as Claude Code indexes a JS string.
  const picked = POSITIONS.map((i) => text[i] ?? '0').join('');
  return createHash('sha256')
    .update(`${SALT}${picked}${version}`)
    .digest('hex')
    .slice(0, 3);
}

export type BillingBlockResult =
  | { text: string; status: 'match' | 'rewritten' }
  /** Claude Code's code could not be reproduced: its algorithm changed. Kept as Claude Code wrote it. */
  | { text: string; status: 'unverified' }
  /** The block is not a billing header Claude Code is known to write. Kept as is. */
  | { text: string; status: 'unrecognized' };

/**
 * The billing block for the body the relay sends. Claude Code computed its
 * code from `fedText`; when the messages actually sent start differently
 * (Claude Code trimmed or added to its own first message), the code is
 * rewritten, but only after the algorithm reproduces Claude Code's own code,
 * so a changed algorithm is never guessed at.
 */
export function billingBlockFor({
  ccBlockText,
  fedText,
  sentText,
}: {
  ccBlockText: string;
  fedText: string;
  sentText: string;
}): BillingBlockResult {
  const match = HEADER_PATTERN.exec(ccBlockText);
  if (!match) return { text: ccBlockText, status: 'unrecognized' };
  const [, prefix, version, ccCode, rest] = match;
  const wanted = billingCode(sentText, version!);
  if (wanted === ccCode) return { text: ccBlockText, status: 'match' };
  if (billingCode(fedText, version!) !== ccCode) {
    return { text: ccBlockText, status: 'unverified' };
  }
  return { text: `${prefix}${version}.${wanted}${rest}`, status: 'rewritten' };
}
