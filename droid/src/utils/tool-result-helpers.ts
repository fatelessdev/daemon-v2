import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import type { JsonListRow } from '@/utils/types';

type JsonContainer = Record<string, unknown> | unknown[];

function isJsonContainer(value: unknown): value is JsonContainer {
  return value !== null && typeof value === 'object';
}

/**
 * JSON text, or a key or value decoded from it, without terminal controls.
 * `JSON.parse` turns escaped controls (e.g. `\u001b]52;…`) back into real
 * OSC/CSI bytes, so each key and value is sanitized on its own: an
 * unterminated sequence then cannot swallow the fields after it. Any tool's
 * result can carry text it did not write (MCP servers, connectors, remote
 * APIs behind droid commands), so SGR is stripped too, defeating
 * conceal-based spoofing (`\x1b[8m…`, or 8-bit CSI written literally) that
 * the default sanitizer keeps.
 */
export function terminalSafe(text: string): string {
  return sanitizeTerminalDisplayText(text.replaceAll('\r\n', '\n'), {
    stripSgr: true,
  });
}

/** Text as one display line: newlines stay inline as a literal `\n`. */
function inline(text: string): string {
  return text.replaceAll('\n', '\\n');
}

function listRows(container: JsonContainer, depth: number): JsonListRow[] {
  const entries: [string | undefined, unknown][] = Array.isArray(container)
    ? container.map((item, index) => [
        isJsonContainer(item) ? String(index + 1) : undefined,
        item,
      ])
    : Object.entries(container);

  return entries.flatMap(([key, item]): JsonListRow[] => {
    const name = key === undefined ? undefined : inline(terminalSafe(key));
    if (isJsonContainer(item) && Object.keys(item).length > 0) {
      return [
        { depth, label: `${name}:`, value: '' },
        ...listRows(item, depth + 1),
      ];
    }
    return [
      {
        depth,
        label: name === undefined ? '' : `${name}: `,
        value:
          typeof item === 'string'
            ? inline(terminalSafe(item))
            : isJsonContainer(item)
              ? JSON.stringify(item)
              : String(item),
      },
    ];
  });
}

/**
 * The rows of a JSON object or array result, or `undefined` when the text is
 * not a non-empty JSON object or array (callers then show the text as is).
 * Numbers keep the digits written in the source, since a JavaScript number
 * would round an id such as `9007199254740993`.
 */
export function formatJsonResultAsList(
  value: string
): JsonListRow[] | undefined {
  const trimmedValue = value.trim();
  if (!trimmedValue.startsWith('{') && !trimmedValue.startsWith('[')) {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(
      trimmedValue,
      (_key, item: unknown, context?: { source: string }) =>
        typeof item === 'number' && context ? context.source : item
    );
    if (!isJsonContainer(parsed) || Object.keys(parsed).length === 0) {
      return undefined;
    }
    return listRows(parsed, 0);
  } catch {
    return undefined;
  }
}
