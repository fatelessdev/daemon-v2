import { LEADING_ONLY_SKILL_NAMES } from './constants';

import type { SkillToken } from './types';

const SLASH_TOKEN_PATTERN = /(^|\s)\/([^\s/]+)(?=$|\s)/g;
const LEADING_COMMAND_PATTERN = /^\s*\/([^\s/]+)(?=$|\s)/;
/** A word joiner: invisible, and not whitespace, so no token boundary. */
const SKILL_TOKEN_ESCAPE = '\u2060';

/**
 * Whether the prompt starts with a command other than a skill; that command
 * owns the rest of the prompt as its arguments. Path-like text such as
 * `/Users/me/a.ts` is not a command.
 */
export function startsWithNonSkillCommand(
  text: string,
  skillNamesLowercase: ReadonlySet<string>
): boolean {
  const name = LEADING_COMMAND_PATTERN.exec(text)?.[1];
  return name !== undefined && !skillNamesLowercase.has(name.toLowerCase());
}

/**
 * Finds the skill invocations the prompt resolver activates. Every
 * whitespace-bounded `/name` naming a skill counts (a leading-only skill just
 * at the start), unless the prompt starts with a non-skill command, which owns
 * the whole prompt. A slash inside a word, as in `analyze/review`, or one with
 * punctuation attached, as in `/review?`, stays plain text.
 */
export function findSkillTokens(
  text: string,
  skillNamesLowercase: ReadonlySet<string>
): SkillToken[] {
  if (startsWithNonSkillCommand(text, skillNamesLowercase)) return [];
  const tokens: SkillToken[] = [];
  for (const match of text.matchAll(SLASH_TOKEN_PATTERN)) {
    const [, boundary = '', name = ''] = match;
    const nameLowercase = name.toLowerCase();
    if (!skillNamesLowercase.has(nameLowercase)) continue;
    const start = match.index + boundary.length;
    if (
      LEADING_ONLY_SKILL_NAMES.has(nameLowercase) &&
      text.slice(0, start).trim() !== ''
    ) {
      continue;
    }
    tokens.push({ start, end: start + name.length + 1, name });
  }
  return tokens;
}

/**
 * Text that invokes no skill or command when sent as a prompt, for quoting
 * content such as diffs: every slash token gets a word joiner before its
 * slash. {@link unescapeSkillTokens} removes them from text that copies it.
 */
export function escapeSkillTokens(text: string): string {
  return text.replace(SLASH_TOKEN_PATTERN, `$1${SKILL_TOKEN_ESCAPE}/$2`);
}

export function unescapeSkillTokens(text: string): string {
  return text.replaceAll(`${SKILL_TOKEN_ESCAPE}/`, '/');
}
