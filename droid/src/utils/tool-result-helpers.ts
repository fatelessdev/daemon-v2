import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

type JsonDisplayContainer = Record<string, unknown> | unknown[];

function isJsonDisplayContainer(value: unknown): value is JsonDisplayContainer {
  return (
    Array.isArray(value) ||
    (value !== null && typeof value === 'object' && !Array.isArray(value))
  );
}

function formatJsonScalarForMarkdown(value: unknown): string {
  if (typeof value === 'string') {
    const normalized = value.replaceAll('\r\n', '\n');
    return normalized.includes('\n')
      ? normalized.replaceAll('\n', '\\n')
      : normalized;
  }

  if (value === null) {
    return 'null';
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }

  return JSON.stringify(value) ?? String(value);
}

function indentMarkdownLines(value: string): string {
  return value
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
}

function formatJsonValueAsMarkdown(value: JsonDisplayContainer): string {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '[]';
    }

    return value
      .map((item, index) =>
        isJsonDisplayContainer(item)
          ? `* ${index + 1}:\n${indentMarkdownLines(formatJsonValueAsMarkdown(item))}`
          : `* ${formatJsonScalarForMarkdown(item)}`
      )
      .join('\n');
  }

  const entries = Object.entries(value);
  if (entries.length === 0) {
    return '{}';
  }

  return entries
    .map(([key, nestedValue]) =>
      isJsonDisplayContainer(nestedValue)
        ? `* ${key}:\n${indentMarkdownLines(formatJsonValueAsMarkdown(nestedValue))}`
        : `* ${key}: ${formatJsonScalarForMarkdown(nestedValue)}`
    )
    .join('\n');
}

/**
 * Convert a JSON object/array result string into a markdown bullet list for UI
 * rendering. Returns `undefined` when the value is not a JSON object/array (so
 * callers fall back to the raw text path). String scalars keep newlines inline
 * as literal `\n` so multi-line values do not break the bullet structure.
 *
 * The rendered markdown is sanitized before return: `JSON.parse` turns escaped
 * terminal-control text (e.g. `\u001b]52;…`) back into real OSC/CSI bytes, so
 * sanitizing only the raw input upstream is not enough to keep them out of the
 * Ink-rendered output. Connector/MCP JSON values are untrusted display content,
 * so SGR sequences are also stripped (`stripSgr`) to defeat conceal-based
 * spoofing (e.g. `\x1b[8m...`) that the default sanitizer would preserve.
 */
export function formatJsonResultAsMarkdown(value: string): string | undefined {
  const trimmedValue = value.trim();
  if (!trimmedValue.startsWith('{') && !trimmedValue.startsWith('[')) {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(trimmedValue);
    if (!isJsonDisplayContainer(parsed)) {
      return undefined;
    }

    return sanitizeTerminalDisplayText(formatJsonValueAsMarkdown(parsed), {
      stripSgr: true,
    });
  } catch {
    return undefined;
  }
}
