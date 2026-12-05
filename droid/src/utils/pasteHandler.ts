import { stripEscapeSequences } from '@factory/utils/text';

/**
 * Cleans pasted text, the one owner for every paste path: escape sequences
 * are removed whole (an unfinished one keeps the text after it, so a stray
 * `ESC ]` cannot swallow the rest of a command), then the remaining C0
 * controls and DEL. Search fields drop every line break; `keepLineBreaks`
 * keeps tab, LF, and CR for multi-line inputs.
 */
export function cleanPastedText(
  text: string,
  { keepLineBreaks = false }: { keepLineBreaks?: boolean } = {}
): string {
  const withoutEscapes = stripEscapeSequences(text, { unterminated: 'keep' });
  let cleaned = '';
  for (const char of withoutEscapes) {
    const code = char.charCodeAt(0);
    const isLineBreak = code === 0x09 || code === 0x0a || code === 0x0d;
    if ((code >= 0x20 && code !== 0x7f) || (keepLineBreaks && isLineBreak)) {
      cleaned += char;
    }
  }
  return cleaned;
}
