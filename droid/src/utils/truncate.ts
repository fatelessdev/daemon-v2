import fs from 'fs';
import path from 'path';

import { DEFAULT_READ_LIMIT } from '@factory/droid-core/tools/definitions/cli/constants';
import { MODEL_TEXT_BUDGET_BYTES } from '@factory/droid-core/tools/utils/constants';

import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { DEFAULT_MAX_LINE_LENGTH } from '@/utils/constants';
import {
  displayWidth as getDisplayWidth,
  sliceByDisplayWidth,
  splitGraphemes,
} from '@/utils/displayWidth';
import type { FileLinesResult, TruncateCommandResult } from '@/utils/types';

/**
 * The lines of `content` from `offset` (0-based; negative counts from the end,
 * Python-style) up to `limit` lines, optionally numbered. A model-facing read
 * names the range shown in `note`; a programmatic read gets the data alone.
 */
export function truncateFileLines(
  content: string,
  offset: number = 0,
  limit: number = DEFAULT_READ_LIMIT,
  {
    includeLineNumbers = false,
    programmaticExecution = false,
    contentOffset = 0,
    totalLines: fileTotalLines,
  }: {
    includeLineNumbers?: boolean;
    programmaticExecution?: boolean;
    contentOffset?: number;
    totalLines?: number;
  } = {}
): FileLinesResult {
  const lines = content.split('\n');
  const totalLines = fileTotalLines ?? lines.length;

  // -1 means the last line, -10 the last ten.
  const startLine =
    offset < 0 ? Math.max(0, totalLines + offset) : Math.max(0, offset);
  const endLine = Math.min(totalLines, startLine + limit);
  const selectedLines = lines.slice(
    startLine - contentOffset,
    endLine - contentOffset
  );
  if (selectedLines.length === 0) {
    return { text: '' };
  }

  const processedLines = includeLineNumbers
    ? selectedLines.map((line, index) => `${startLine + index + 1}→${line}`)
    : selectedLines;
  const text = processedLines.join('\n');

  if (programmaticExecution || (startLine === 0 && endLine === totalLines)) {
    return { text };
  }
  const showingStart = startLine + 1;
  const showingEnd = startLine + processedLines.length;
  return {
    text,
    note: `[Showing lines ${showingStart}-${showingEnd} of ${totalLines} total lines]`,
  };
}

/** Files at or under this many lines are always returned whole. */
const OUTLINE_MIN_LINES = 200;
/** An outline is offered only when it has at least this many entries and stays well under the file. */
const OUTLINE_MIN_ENTRIES = 8;
const OUTLINE_MAX_SHARE = 0.4;
const OUTLINE_LINE_WIDTH = 160;
// Prose is read whole: a Markdown file's headings are its table of contents,
// not declarations to jump between.
const OUTLINE_EXCLUDED_EXTENSIONS = new Set(['.md', '.mdx']);

// Declaration shapes across the languages the harness meets most: types,
// functions and methods, and test anchors. A heuristic on purpose; files it
// cannot outline are returned whole, so a miss costs nothing.
// Formatters wrap any signature that overflows the line right after the
// opening parenthesis, so a method line may end in `(`; a generator method
// carries `*` before its name.
const OUTLINE_LINE_PATTERNS: readonly RegExp[] = [
  /^(export\s+)?(default\s+)?((abstract|final|public|private|protected|internal|static|sealed|data|open|partial)\s+)*(class|interface|enum|record|struct|trait|impl|object|type|module|namespace|protocol|extension)\s+[A-Za-z_]/,
  /^(export\s+)?(default\s+)?(async\s+)?(def|fn|func|function|fun|sub|proc)\s+[A-Za-z_]/,
  /^(export\s+)?(const|let|var)\s+[A-Za-z_$][\w$]*\s*(:[^=]*)?=\s*(async\s*)?(\(.*\)(\s*:[^=]*)?\s*=>|function\b|[A-Za-z_$][\w$]*\s*=>)/,
  /^((public|private|protected|internal|static|final|abstract|synchronized|default|override|native|suspend|async|virtual)\s+)+\*?[\w<>[\],.?]+(\s+\*?[\w<>[\],.?]+)*\s*\([^;]*$/,
  /^(public|private|protected|static|async|get|set|override)?\s*\*?[A-Za-z_$][\w$]*\s*\(([^;]*\)\s*(:\s*[^{;]+)?\s*\{\s*$|$)/,
  /^[\w<>[\],.?]+\s+[A-Za-z_]\w*\s*\([^;]*\)\s*(throws\s+[\w., ]+)?\s*\{\s*$/,
  /^(@Test\b|@ParameterizedTest\b|@BeforeEach\b|@BeforeAll\b|@Nested\b|(describe|it|test|context|suite)\s*\(|def test_)/,
];
// Control flow at method depth has the shape of a declaration (`if (x) {`,
// `catch (e) {`, `return function () {`, `new Foo() {`).
const OUTLINE_EXCLUDED_KEYWORDS =
  /^(if|else|for|while|switch|try|catch|using|return|new)\b/;

/**
 * A declaration-level view of a long file: numbered declaration lines the
 * caller can turn into offset/limit reads. Returns null when the file is
 * prose, short, has too few recognisable declarations to be worth a second
 * read, or would outline to more than a Read may return.
 */
export function outlineFileLines(
  content: string,
  filePath: string
): FileLinesResult | null {
  if (OUTLINE_EXCLUDED_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
    return null;
  }
  const lines = content.split('\n');
  if (lines.length <= OUTLINE_MIN_LINES) return null;
  const entries: string[] = [];
  for (const [index, line] of lines.entries()) {
    const indentation = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (indentation > 8 || trimmed.length === 0) continue;
    if (OUTLINE_EXCLUDED_KEYWORDS.test(trimmed)) continue;
    if (!OUTLINE_LINE_PATTERNS.some((pattern) => pattern.test(trimmed))) {
      continue;
    }
    entries.push(`${index + 1}→${trimmed.slice(0, OUTLINE_LINE_WIDTH)}`);
  }
  if (
    entries.length < OUTLINE_MIN_ENTRIES ||
    entries.length > lines.length * OUTLINE_MAX_SHARE
  ) {
    return null;
  }
  const note =
    `[Outline: ${entries.length} declaration lines of ${lines.length}; files over ${OUTLINE_MIN_LINES} lines open as an outline. ` +
    'Read with offset (and limit) for the lines you need]';
  const text = entries.join('\n');
  return Buffer.byteLength(text) + Buffer.byteLength(note) >
    MODEL_TEXT_BUDGET_BYTES
    ? null
    : { text, note };
}

/** `filePath` relative to `cwd`, or undefined for a path outside it. */
export function pathInWorkingDirectory(
  filePath: string,
  cwd: string = getAgentWorkingDirectory()
): string | undefined {
  const isSeparator = (character: string | undefined) =>
    character === '/' || character === '\\';

  // `/repo-copy` shares `/repo`'s prefix but is no directory of it.
  if (
    !filePath.startsWith(cwd) ||
    !(
      filePath.length === cwd.length ||
      isSeparator(cwd.at(-1)) ||
      isSeparator(filePath[cwd.length])
    )
  ) {
    return undefined;
  }
  const relativePath = filePath.substring(cwd.length);
  return isSeparator(relativePath[0])
    ? relativePath.substring(1)
    : relativePath;
}

const resolvedFolders = new Map<string, string>();

/** `folder` with its links resolved on this machine, or as given. */
function resolveFolder(folder: string): string {
  let resolved = resolvedFolders.get(folder);
  if (resolved === undefined) {
    try {
      resolved = fs.realpathSync.native(folder);
    } catch {
      // Another machine's folder need not exist here.
      resolved = folder;
    }
    resolvedFolders.set(folder, resolved);
  }
  return resolved;
}

/**
 * `filePath` from `cwd`, climbing out of it with `..` to the folder they
 * share, or undefined when they share only the root or either is relative.
 */
function pathFromFolder(filePath: string, cwd: string): string | undefined {
  const separator =
    !filePath.includes('/') && filePath.includes('\\') ? '\\' : '/';
  const paths = separator === '\\' ? path.win32 : path.posix;
  // A relative path is already the session's own; resolving it would use
  // this process's folder instead.
  if (!paths.isAbsolute(filePath) || !paths.isAbsolute(cwd)) return undefined;
  const relativePath = paths.relative(cwd, filePath);
  // Another drive leaves no relative path.
  if (paths.isAbsolute(relativePath)) return undefined;
  const parts = relativePath.split(separator);
  const climbs = parts.findIndex((part) => part !== '..');
  const depth = cwd
    .slice(paths.parse(cwd).root.length)
    .split(separator)
    .filter(Boolean).length;
  return (climbs === -1 ? parts.length : climbs) >= depth
    ? undefined
    : relativePath;
}

/**
 * Truncates file paths by removing the working directory prefix: `cwd`'s
 * when given, else the agent's. Shows relative paths when possible for
 * cleaner tool headers.
 */
export function truncateFilePath(filePath: string, cwd?: string): string {
  if (!filePath || typeof filePath !== 'string') {
    return filePath || '';
  }

  // Every path is named from `cwd` alone, so two files never share a name.
  // The agent's folder counts only when `cwd` is a link to it, whose tools'
  // paths name it resolved. An empty `cwd` stands for an unknown folder.
  if (cwd) {
    const agentCwd = getAgentWorkingDirectory();
    const linksToAgentFolder =
      cwd !== agentCwd && resolveFolder(cwd) === resolveFolder(agentCwd);
    return (
      pathInWorkingDirectory(filePath, cwd) ??
      (linksToAgentFolder
        ? pathInWorkingDirectory(filePath, agentCwd)
        : undefined) ??
      pathFromFolder(filePath, cwd) ??
      filePath
    );
  }
  const relativePath = pathInWorkingDirectory(filePath);
  if (relativePath !== undefined) return relativePath;

  // If not under current directory, show at most 2 parent dirs + filename,
  // split on the separator the path is written with.
  const separator =
    !filePath.includes('/') && filePath.includes('\\') ? '\\' : '/';
  const parts = filePath.split(separator).filter(Boolean);
  if (parts.length > 3) {
    return `…${separator}${parts.slice(-3).join(separator)}`;
  }
  return filePath;
}

/**
 * Truncates a single line to a maximum display width for safe display.
 * Uses display width (string-width) so CJK double-width characters are
 * counted correctly. The result is never wider than `maxLength`: a room
 * narrower than the ellipsis gets as much of the ellipsis as fits.
 */
export function truncateLongLine(
  line: string,
  maxLength: number = DEFAULT_MAX_LINE_LENGTH
): string {
  if (!line || getDisplayWidth(line) <= maxLength) {
    return line;
  }

  const ellipsis = '...'.slice(0, Math.max(0, maxLength));
  const { slice } = sliceByDisplayWidth(line, maxLength - ellipsis.length);
  // The slice keeps a first character wider than the room beside the ellipsis.
  return getDisplayWidth(slice) + ellipsis.length > maxLength
    ? ellipsis
    : `${slice}${ellipsis}`;
}

const TAB_SPACES = '    ';

export function expandTabs(text: string): string {
  return text.includes('\t') ? text.replace(/\t/g, TAB_SPACES) : text;
}

/**
 * Display form of one file-preview line: carriage returns stripped, tabs
 * expanded to four spaces, and capped by `truncateLongLine`. The preview
 * renderers and the detailed-preview row budget both measure this form.
 */
export function prepareDisplayLine(line: string): string {
  return truncateLongLine(expandTabs(line.replace(/\r/g, '')));
}

/**
 * Truncate text in the middle, preserving start and end.
 * Useful for file names where both the beginning and extension are important.
 * Uses display width (string-width) so CJK double-width characters are
 * counted correctly and never split.
 *
 * @param text - The text to truncate
 * @param maxWidth - Maximum display width (terminal columns) including ellipsis
 * @param ellipsis - What stands in for the cut middle
 * @returns Truncated text with ellipsis in the middle, or original if within max width
 */
export function truncateMiddle(
  text: string,
  maxWidth: number,
  ellipsis = '...'
): string {
  if (!text || getDisplayWidth(text) <= maxWidth) {
    return text || '';
  }

  // Without room for a column beside it, the ellipsis stands alone
  const ellipsisWidth = getDisplayWidth(ellipsis);
  if (maxWidth <= ellipsisWidth) {
    return ellipsis;
  }

  const availableWidth = maxWidth - ellipsisWidth;

  // Split available width between start and end
  // Slightly favor the end to preserve extensions and test indicators
  const startWidth = Math.floor(availableWidth * 0.45);

  // Slice from the start by display width. The slice keeps a first cluster
  // wider than its share, which would overrun maxWidth: then no start is
  // kept, and its room goes to the end.
  const { slice } = sliceByDisplayWidth(text, startWidth);
  const start = getDisplayWidth(slice) > startWidth ? '' : slice;
  const endWidth = availableWidth - (start ? startWidth : 0);

  // For the end, we need to take from the end of the string by display width.
  // Iterate from the end of the string backwards to accumulate endWidth columns.
  const chars = splitGraphemes(text);
  let endStr = '';
  let endCurrentWidth = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const charWidth = getDisplayWidth(chars[i]);
    if (endCurrentWidth + charWidth > endWidth) {
      break;
    }
    endStr = chars[i] + endStr;
    endCurrentWidth += charWidth;
  }

  return `${start}${ellipsis}${endStr}`;
}

/**
 * Truncates a command string by both display width and line count.
 * Whichever limit is hit first triggers truncation.
 * Uses display width (string-width) so CJK double-width characters are
 * counted correctly.
 *
 * @param command - The command string to truncate
 * @param maxLength - Maximum display width in terminal columns (default: 80)
 * @param maxLines - Maximum number of lines (default: 3)
 * @returns Object with truncated text and whether truncation occurred
 */
export function truncateCommand(
  command: string,
  maxLength: number = 80,
  maxLines: number = 3
): TruncateCommandResult {
  if (!command) {
    return { text: command || '', isTruncated: false };
  }

  const lines = command.split('\n');
  const needsLineTruncation = lines.length > maxLines;
  const needsCharTruncation = getDisplayWidth(command) > maxLength;

  if (!needsLineTruncation && !needsCharTruncation) {
    return { text: command, isTruncated: false };
  }

  // Truncate by lines first if needed
  let truncatedCmd = needsLineTruncation
    ? lines.slice(0, maxLines).join('\n')
    : command;

  // Then truncate by display width if still too wide
  if (getDisplayWidth(truncatedCmd) > maxLength) {
    const { slice } = sliceByDisplayWidth(truncatedCmd, maxLength);
    truncatedCmd = slice;
  }

  return {
    text: truncatedCmd,
    isTruncated: true,
  };
}

const CMD_OUTPUT_MAX_LINES = 20;
const CMD_OUTPUT_MAX_CHARS = 2000;

/**
 * Truncates command output by line count and character count.
 * Used for system info command outputs (ls, git status, etc.) to prevent
 * oversized context in LLM requests.
 */
export function truncateCommandOutput(
  output: string,
  maxLines: number = CMD_OUTPUT_MAX_LINES,
  maxChars: number = CMD_OUTPUT_MAX_CHARS
): string {
  if (!output) return output;

  const lines = output.split('\n');
  let truncated = false;

  let result: string[];
  if (lines.length > maxLines) {
    result = lines.slice(0, maxLines);
    truncated = true;
  } else {
    result = lines;
  }

  let text = result.join('\n');
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncated = true;
  }

  if (truncated) {
    text += '\n... [truncated]';
  }
  return text;
}
