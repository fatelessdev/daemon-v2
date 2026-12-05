import {
  isVisibleProgressUpdate,
  MessageContentBlockType,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  TOOL_LLM_ID_READ,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';

import type {
  ContentBlock,
  DocumentBlock,
  FactoryDroidMessage,
  ImageBlock,
  RuntimeContentBlock,
  ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

// These render text, not structured state, and fetch the full result when
// opened. Task, mission, edits, and unknown tool results must remain whole.
const ELIDABLE_TOOL_RESULT_NAMES: ReadonlySet<string> = new Set([
  TOOL_LLM_ID_READ,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_WEB_SEARCH,
]);
const encoder = new TextEncoder();
const MAX_ATTACHMENT_BYTES = 4096;
const MAX_TOOL_RESULT_BYTES = 2048;
const MAX_PREVIEW_BYTES = 1024;

function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

interface ImageSize {
  height: number;
  width: number;
}

type ByteReader = (offset: number) => number | undefined;

// The only 4-character (or shorter, final) chunks atob accepts on their own.
const BASE64_QUANTUM =
  /^(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=?|[A-Za-z0-9+/]{2}(?:==)?)$/;

// Decodes only the base64 quanta a header parser touches, so sizing a large
// attachment never decodes its pixel data.
function createByteReader(base64: string): ByteReader {
  const quanta = new Map<number, string>();
  return (offset) => {
    const quantum = Math.floor(offset / 3);
    let bytes = quanta.get(quantum);
    if (bytes === undefined) {
      const chunk = base64.slice(quantum * 4, quantum * 4 + 4);
      if (!BASE64_QUANTUM.test(chunk)) return undefined;
      bytes = atob(chunk);
      quanta.set(quantum, bytes);
    }
    const byte = bytes.charCodeAt(offset % 3);
    return Number.isNaN(byte) ? undefined : byte;
  };
}

function readUint(
  read: ByteReader,
  offset: number,
  length: number,
  littleEndian: boolean
): number | undefined {
  let value = 0;
  for (let i = 0; i < length; i++) {
    const byte = read(littleEndian ? offset + length - 1 - i : offset + i);
    if (byte === undefined) return undefined;
    value = value * 256 + byte;
  }
  return value;
}

function matchesAscii(read: ByteReader, offset: number, text: string) {
  for (let i = 0; i < text.length; i++) {
    if (read(offset + i) !== text.charCodeAt(i)) return false;
  }
  return true;
}

function toSize(
  width: number | undefined,
  height: number | undefined
): ImageSize | undefined {
  return width && height ? { height, width } : undefined;
}

function readExifOrientation(
  read: ByteReader,
  tiff: number
): number | undefined {
  const byteOrder = readUint(read, tiff, 2, false);
  if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) return undefined;
  const littleEndian = byteOrder === 0x4949;
  const ifdOffset = readUint(read, tiff + 4, 4, littleEndian);
  if (ifdOffset === undefined) return undefined;
  const ifd = tiff + ifdOffset;
  const entries = readUint(read, ifd, 2, littleEndian) ?? 0;
  for (let i = 0; i < entries; i++) {
    const entry = ifd + 2 + i * 12;
    if (readUint(read, entry, 2, littleEndian) === 0x0112) {
      return readUint(read, entry + 8, 2, littleEndian);
    }
  }
  return undefined;
}

function readJpegSize(read: ByteReader): ImageSize | undefined {
  let orientation: number | undefined;
  let offset = 2;
  // Bounds a malformed stream; real headers reach a frame marker quickly.
  for (let segments = 0; segments < 256; segments++) {
    if (read(offset) !== 0xff) return undefined;
    const marker = read(offset + 1);
    if (marker === undefined || marker === 0xd9 || marker === 0xda) {
      return undefined;
    }
    if (marker === 0xff) {
      offset++;
      continue;
    }
    const length = readUint(read, offset + 2, 2, false);
    if (length === undefined || length < 2) return undefined;
    const isFrameHeader =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isFrameHeader) {
      const height = readUint(read, offset + 5, 2, false);
      const width = readUint(read, offset + 7, 2, false);
      // Browsers apply EXIF orientation; 5-8 rotate the image a quarter turn.
      return orientation !== undefined && orientation >= 5 && orientation <= 8
        ? toSize(height, width)
        : toSize(width, height);
    }
    // Browsers honor the first EXIF segment only.
    if (
      orientation === undefined &&
      marker === 0xe1 &&
      matchesAscii(read, offset + 4, 'Exif\0\0')
    ) {
      orientation = readExifOrientation(read, offset + 10) ?? 0;
    }
    offset += 2 + length;
  }
  return undefined;
}

function readWebpSize(read: ByteReader): ImageSize | undefined {
  if (matchesAscii(read, 12, 'VP8X')) {
    const width = readUint(read, 24, 3, true);
    const height = readUint(read, 27, 3, true);
    return width === undefined || height === undefined
      ? undefined
      : toSize(width + 1, height + 1);
  }
  if (matchesAscii(read, 12, 'VP8L')) {
    const bits = readUint(read, 21, 4, true);
    // Two packed 14-bit fields, each storing the dimension minus one.
    return bits === undefined
      ? undefined
      : toSize((bits % 0x4000) + 1, (Math.floor(bits / 0x4000) % 0x4000) + 1);
  }
  if (matchesAscii(read, 12, 'VP8 ')) {
    const width = readUint(read, 26, 2, true);
    const height = readUint(read, 28, 2, true);
    // The top two bits of each 16-bit field are an upscaling hint.
    return width === undefined || height === undefined
      ? undefined
      : toSize(width % 0x4000, height % 0x4000);
  }
  return undefined;
}

/**
 * Reads the displayed pixel size of a base64-encoded PNG, JPEG, GIF, or WebP
 * from its header, so layout can reserve the image's box before it decodes.
 * Returns undefined for anything it cannot read with confidence.
 */
export function getBase64ImageSize(base64: string): ImageSize | undefined {
  const read = createByteReader(base64);
  if (matchesAscii(read, 0, '\x89PNG\r\n\x1a\n')) {
    return matchesAscii(read, 12, 'IHDR')
      ? toSize(readUint(read, 16, 4, false), readUint(read, 20, 4, false))
      : undefined;
  }
  if (read(0) === 0xff && read(1) === 0xd8) return readJpegSize(read);
  if (matchesAscii(read, 0, 'GIF8')) {
    return toSize(readUint(read, 6, 2, true), readUint(read, 8, 2, true));
  }
  if (matchesAscii(read, 0, 'RIFF') && matchesAscii(read, 8, 'WEBP')) {
    return readWebpSize(read);
  }
  return undefined;
}

function projectAttachment<T extends ImageBlock | DocumentBlock>(block: T): T {
  if (
    block.elided ||
    block.source.type !== 'base64' ||
    byteLength(block.source.data) <= MAX_ATTACHMENT_BYTES
  ) {
    return block;
  }
  return {
    ...block,
    source: { ...block.source, data: '' },
    elided: {
      bytes: byteLength(block.source.data),
      ...(block.type === MessageContentBlockType.Image
        ? getBase64ImageSize(block.source.data)
        : {}),
    },
  };
}

function projectToolResult(block: ToolResultBlock): ToolResultBlock {
  if (block.elided || block.content === undefined) return block;
  const content = block.content;
  const payload =
    typeof content === 'string' ? content : JSON.stringify(content);
  if (byteLength(payload) <= MAX_TOOL_RESULT_BYTES) {
    return block;
  }
  const text =
    typeof content === 'string'
      ? content
      : content
          .filter((part) => part.type === MessageContentBlockType.Text)
          .map((part) => part.text)
          .join('\n');
  let prefix = text.slice(0, MAX_PREVIEW_BYTES);
  while (byteLength(prefix) > MAX_PREVIEW_BYTES) {
    prefix = prefix.slice(0, -1);
  }
  return {
    ...block,
    content: '',
    elided: {
      bytes: byteLength(payload),
      lines: text === '' ? 0 : text.split('\n').length,
      preview: prefix.includes('\n')
        ? prefix.slice(0, prefix.lastIndexOf('\n') + 1)
        : prefix,
    },
  };
}

/**
 * Display-only projection; indices and model-facing input remain unchanged.
 * A tool result is elided by its tool's name, so `toolUseSources` must hold
 * the messages carrying the tool uses, which may precede `messages`.
 */
export function projectMessagesForDisplay(
  messages: FactoryDroidMessage[],
  toolUseSources: FactoryDroidMessage[] = messages
): FactoryDroidMessage[] {
  const toolNames = new Map<string, string>();
  for (const message of toolUseSources) {
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolUse) {
        toolNames.set(block.id, block.name);
      }
    }
  }
  return messages.map((message) => ({
    ...message,
    content: message.content.map((block): ContentBlock => {
      switch (block.type) {
        case MessageContentBlockType.Thinking:
          return { ...block, signature: '' };
        case MessageContentBlockType.ToolUse: {
          const { thoughtSignature: _thoughtSignature, ...display } = block;
          return display;
        }
        case MessageContentBlockType.ToolResult: {
          const { modelContent: _modelContent, ...display } = block;
          return ELIDABLE_TOOL_RESULT_NAMES.has(
            toolNames.get(block.toolUseId) ?? ''
          )
            ? projectToolResult(display)
            : display;
        }
        case MessageContentBlockType.Image:
        case MessageContentBlockType.Document:
          return projectAttachment(block);
        default:
          return block;
      }
    }),
  }));
}

/** Newest-first byte accumulation over chronological messages, including []. */
export function takeNewestWithinBytes<T>(messages: T[], maxBytes: number): T[] {
  let bytes = 2;
  let start = messages.length;
  while (start > 0) {
    const nextBytes =
      byteLength(JSON.stringify(messages[start - 1])) +
      (start < messages.length ? 1 : 0);
    if (start < messages.length && bytes + nextBytes > maxBytes) break;
    bytes += nextBytes;
    start--;
  }
  return messages.slice(start);
}

/**
 * The message as clients show it: each visible progress update becomes a
 * text block, ending in a blank line when more text follows so joined text
 * keeps the note apart from the answer. Returns the message itself when it
 * has none; the saved message and the request replay keep the thinking block.
 */
export function projectProgressUpdatesAsText<
  Message extends { content: RuntimeContentBlock[] },
>(
  message: Message
): Omit<Message, 'content'> & { content: RuntimeContentBlock[] } {
  // Legacy saved messages can carry string content.
  if (
    !Array.isArray(message.content) ||
    !message.content.some(isVisibleProgressUpdate)
  ) {
    return message;
  }
  let lastTextIndex = -1;
  message.content.forEach((block, index) => {
    if (
      block.type === MessageContentBlockType.Text ||
      isVisibleProgressUpdate(block)
    ) {
      lastTextIndex = index;
    }
  });
  return {
    ...message,
    content: message.content.map((block, index): RuntimeContentBlock => {
      if (
        block.type !== MessageContentBlockType.Thinking ||
        !isVisibleProgressUpdate(block)
      ) {
        return block;
      }
      const note = block.thinking;
      return {
        type: MessageContentBlockType.Text,
        text: index < lastTextIndex ? `${note}\n\n` : note,
        ...(block.isStreaming && { isStreaming: true }),
      };
    }),
  };
}
