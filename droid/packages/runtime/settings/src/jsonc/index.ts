/**
 * The JSONC decoding shared by the settings load and the startup consent
 * read. A leaf (only the JSONC parser) so the startup read, which cannot load
 * the settings parsers, decodes a file exactly as the settings load does.
 */
import {
  type ParseError,
  parse as parseJsonc,
  printParseErrorCode,
} from 'jsonc-parser';

/**
 * Decodes a managed settings file by its byte order mark, or returns
 * `undefined` for a UTF-16 file with an odd byte count: dropping the
 * incomplete final code unit can leave valid JSON (truncated `{}\r\n` reads
 * as `{}`), which would turn a damaged policy into an authoritative empty one.
 */
function decodeManagedSettingsBytes(bytes: Buffer): string | undefined {
  const utf16le = bytes[0] === 0xff && bytes[1] === 0xfe;
  const utf16be = bytes[0] === 0xfe && bytes[1] === 0xff;
  if ((utf16le || utf16be) && bytes.length % 2 !== 0) return undefined;
  if (utf16le) return bytes.subarray(2).toString('utf16le');
  if (utf16be) {
    return Buffer.from(bytes.subarray(2)).swap16().toString('utf16le');
  }
  return bytes.toString('utf8');
}
/** Editors on Windows often save UTF-8 with a byte order mark, which JSONC rejects. */
export function stripUtf8Bom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

function offsetToLineCol(
  content: string,
  offset: number
): { line: number; col: number } {
  let line = 1;
  let col = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content[i] === '\n') {
      line++;
      col = 1;
    } else {
      col++;
    }
  }
  return { line, col };
}

/** Describes the first JSONC parse error as `line L, col C: <code>`. */
export function formatJsoncParseError(
  content: string,
  errors: ParseError[]
): string {
  const first = errors[0];
  if (!first) return 'Invalid JSON/JSONC';
  const { line, col } = offsetToLineCol(content, first.offset);
  return `line ${line}, col ${col}: ${printParseErrorCode(first.error)}`;
}

/**
 * Parses a settings document as JSONC after stripping a byte order mark.
 * `error` locates the first syntax error (see `formatJsoncParseError`) and
 * never quotes the content.
 */
export function parseJsoncText(content: string): {
  value: unknown;
  error?: string;
} {
  const text = stripUtf8Bom(content);
  const errors: ParseError[] = [];
  const value: unknown = parseJsonc(text, errors);
  return {
    value,
    ...(errors.length > 0
      ? { error: formatJsoncParseError(text, errors) }
      : {}),
  };
}

/**
 * Parses a managed settings file (the system-managed file or the org local
 * path) as {@link parseJsoncText} does, decoding it by its byte order mark
 * first. Windows PowerShell 5.1 `>` and `Out-File` write UTF-16LE with a BOM,
 * which reads as unparseable text when decoded as UTF-8; a file without a
 * UTF-16 BOM is UTF-8. User, project and folder settings files stay UTF-8.
 * A truncated UTF-16 file is a parse `error`, so it fails closed as malformed.
 */
export function parseManagedSettingsBytes(bytes: Buffer): {
  value: unknown;
  error?: string;
} {
  const text = decodeManagedSettingsBytes(bytes);
  if (text === undefined) {
    return {
      value: undefined,
      error: 'UTF-16 file ends in an incomplete code unit',
    };
  }
  return parseJsoncText(text);
}
