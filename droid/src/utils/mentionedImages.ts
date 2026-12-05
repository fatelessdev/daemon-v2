import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { imageSize } from 'image-size';

import { MAX_IMAGE_SIZE_BYTES } from '@factory/droid-core/tools/definitions/cli/constants';
import { expandTilde } from '@factory/runtime/shell';
import { hasJsonRenderTags } from '@factory/utils/jsonRender';

import { MessageRole, MessageType } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { ImageAttachment } from '@/types/types';
import { isBashResult } from '@/utils/bash-formatting';
import { isDecodableImageMediaType } from '@/utils/images/compressForLLM';
import { MAX_INLINE_SVG_BYTES } from '@/utils/images/constants';
import type { DecodableImageMediaType } from '@/utils/images/enums';
import { measureSvg } from '@/utils/images/svg';
import {
  collectDefinitions,
  parseMarkdown,
  walkMarkdown,
} from '@/utils/markdown/parser';
import {
  createStaticRenderFingerprint,
  getOrComputeStaticRenderCache,
} from '@/utils/staticRenderCache';
import type {
  ImageScope,
  MentionClaims,
  RemoteImageScope,
} from '@/utils/types';

import type { Definition, Nodes } from 'mdast';

/** The longest a row waits for its remote images, counted from discovery. */
const REMOTE_READ_BUDGET_MS = 5_000;
/** Bounds relay fan-out: a daemon answers with up to 15 MiB per file. */
const MAX_REMOTE_READS = 4;

/**
 * A path written in prose: a token holding a separator and ending in an image
 * file name. A trailing period, comma, or bracket stays prose.
 */
const MENTIONED_IMAGE_PATH =
  /(?<=^|[\s(<[{"'])[^\s()<>[\]{}"'`|;,]*[\\/][^\s()<>[\]{}"'`|;,\\/]+\.(?:png|jpe?g|gif|svg)(?=$|[\s)>\]}"'`|;,:!?]|\.(?:\s|$))/gi;
const IMAGE_FILE_NAME = /\.(?:png|jpe?g|gif|svg)$/i;
/** Every mention holds this, so text without it skips parsing. */
const IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|svg)/i;
const URL_SCHEME = /^[a-z][\w+.-]*:\/\//i;
/** UNC and device paths (`\\host\share`, `//?/C:`): reading one can reach the network. */
const NETWORK_PATH = /^[\\/]{2}/;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The exact text `MarkdownText` draws for an assistant reply row, and so the
 * only text whose paths it may claim; `undefined` for any other row,
 * including thinking, bash-result, and completed `<json-render>` rows.
 */
export function assistantMarkdownText(
  item: HistoryMessage
): string | undefined {
  if (
    item.role !== MessageRole.Assistant ||
    item.messageType !== MessageType.Markdown
  ) {
    return undefined;
  }
  const text = item.content.trimStart();
  // A partially streamed <json-render> spec is not parseable yet, so it draws
  // as Markdown until the block completes.
  if (item.isStreaming !== true && hasJsonRenderTags(text)) return undefined;
  return isBashResult(text) ? undefined : text;
}

type ImageMention = { kind: 'path' | 'url'; value: string };

function imageMentions(
  node: Nodes,
  definitions: ReadonlyMap<string, Definition>
): ImageMention[] {
  const mentions: ImageMention[] = [];
  const addPaths = (value: string) => {
    for (const match of value.match(MENTIONED_IMAGE_PATH) ?? []) {
      mentions.push({ kind: 'path', value: match });
    }
  };
  walkMarkdown(node, (current) => {
    switch (current.type) {
      case 'inlineCode':
        // Code spans may hold a whole path with spaces, or a command naming one.
        if (IMAGE_FILE_NAME.test(current.value.trim())) {
          mentions.push({ kind: 'path', value: current.value.trim() });
        }
        addPaths(current.value);
        break;
      case 'text':
        addPaths(current.value);
        break;
      case 'image':
      case 'link':
        if (IMAGE_FILE_NAME.test(current.url))
          mentions.push({ kind: 'url', value: current.url });
        break;
      case 'imageReference':
      case 'linkReference': {
        const url = definitions.get(current.identifier)?.url;
        if (url && IMAGE_FILE_NAME.test(url))
          mentions.push({ kind: 'url', value: url });
        break;
      }
      default:
        break;
    }
  });
  return mentions;
}

/**
 * A local mention resolves against this session's working directory. A remote
 * one goes to the daemon as written, which resolves it against the session's
 * live working directory there; normalizing it here could name another file
 * through a symlink. That daemon does not expand `~`, and runs on POSIX.
 */
function resolveImageMention(
  mention: ImageMention,
  scope: ImageScope
): string | undefined {
  let resolved = mention.value;
  if (NETWORK_PATH.test(resolved)) return undefined;
  try {
    if (/^file:\/\//i.test(resolved)) {
      const url = new URL(resolved);
      if (url.hostname && url.hostname !== 'localhost') return undefined;
      resolved =
        scope.kind === 'remote'
          ? decodeURIComponent(url.pathname)
          : fileURLToPath(url);
    } else {
      if (URL_SCHEME.test(resolved)) return undefined;
      if (mention.kind === 'url') resolved = decodeURIComponent(resolved);
    }
  } catch {
    return undefined;
  }
  if (NETWORK_PATH.test(resolved)) return undefined;
  if (scope.kind === 'remote') {
    return resolved.startsWith('~') ? undefined : resolved;
  }
  const expanded = expandTilde(resolved);
  return NETWORK_PATH.test(expanded)
    ? undefined
    : path.resolve(getAgentWorkingDirectory(), expanded);
}

/**
 * The image files a Markdown node names, in order: paths in its text or code
 * spans, and image or link targets, as `scope` reads them. Whether a file
 * exists is checked on draw.
 */
export function mentionedImagePaths(
  node: Nodes,
  definitions: ReadonlyMap<string, Definition>,
  scope: ImageScope
): string[] {
  return imageMentions(node, definitions).flatMap(
    (mention) => resolveImageMention(mention, scope) ?? []
  );
}

/**
 * The distinct image files `text` names, in order. A finished row's mentions
 * are cached by its exact content; a streaming row changes on every chunk, so
 * it is parsed afresh, and only while it holds a candidate.
 */
export function mentionedImageKeys(
  text: string,
  isStreaming: boolean,
  scope: ImageScope
): readonly string[] {
  if (!IMAGE_EXTENSION.test(text)) return [];
  const parse = () => {
    const { root } = parseMarkdown(text);
    return imageMentions(root, collectDefinitions(root.children));
  };
  const mentions = isStreaming
    ? parse()
    : getOrComputeStaticRenderCache(
        `mentioned-images|${createStaticRenderFingerprint(text)}`,
        text.length,
        parse
      );
  return [
    ...new Set(
      mentions.flatMap((mention) => resolveImageMention(mention, scope) ?? [])
    ),
  ];
}

/**
 * `owner`'s claims on the image files `named` that `claimed` does not hold
 * yet, which `claimed` then holds; none when it holds them all.
 */
export function claimMentionedImageKeys(
  named: readonly string[],
  claimed: Set<string>,
  scope: ImageScope,
  owner: string
): MentionClaims | undefined {
  const keys = named.filter((key) => !claimed.has(key));
  if (keys.length === 0) return undefined;
  for (const key of keys) claimed.add(key);
  return { scope, owner, keys };
}

/** The raster format `bytes` hold, if the transcript can decode it. */
function rasterMediaType(bytes: Buffer): DecodableImageMediaType | undefined {
  try {
    const { type } = imageSize(bytes);
    const mimeType = `image/${type === 'jpg' ? 'jpeg' : type}`;
    return isDecodableImageMediaType(mimeType) ? mimeType : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether `bytes` are an SVG the rasterizer draws faithfully. Only UTF-8 is
 * read: any other encoding would decode to replacement characters.
 */
function isDrawableSvg(bytes: Buffer): boolean {
  if (bytes.length > MAX_INLINE_SVG_BYTES) return false;
  try {
    return measureSvg(UTF8.decode(bytes)) !== undefined;
  } catch {
    return false;
  }
}

/**
 * The image `bytes` hold, or `null` when they are neither a PNG, JPEG, or
 * GIF small enough to show nor a UTF-8 SVG the rasterizer draws faithfully,
 * so the mention stays plain text.
 */
function decodeMentionedImage(
  bytes: Buffer,
  filePath: string
): ImageAttachment | null {
  if (bytes.length > MAX_IMAGE_SIZE_BYTES) return null;
  const mimeType =
    rasterMediaType(bytes) ??
    (isDrawableSvg(bytes) ? 'image/svg+xml' : undefined);
  if (mimeType === undefined) return null;
  return {
    id: filePath,
    filename: path.basename(filePath),
    path: filePath,
    size: bytes.length,
    mimeType,
    base64Data: bytes.toString('base64'),
  };
}

export function loadMentionedImage(filePath: string): ImageAttachment | null {
  try {
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size > MAX_IMAGE_SIZE_BYTES) return null;
    return decodeMentionedImage(readFileSync(filePath), filePath);
  } catch {
    return null;
  }
}

async function readRemoteMentionedImage(
  sessionId: string,
  machineId: string,
  filePath: string,
  timeoutMs: number
): Promise<ImageAttachment | null> {
  try {
    const file = await getTuiDaemonAdapter().readRemoteSessionFile(
      sessionId,
      machineId,
      filePath,
      timeoutMs
    );
    return file.encoding === 'base64'
      ? decodeMentionedImage(Buffer.from(file.content, 'base64'), filePath)
      : null;
  } catch {
    return null;
  }
}

/**
 * The images a remote session's rows name, read from its machine once per
 * key. Each key gets {@link REMOTE_READ_BUDGET_MS} from the first request
 * naming it, and at most {@link MAX_REMOTE_READS} reads run at once.
 */
export function createRemoteImageScope(
  sessionId: string,
  machineId: string
): RemoteImageScope {
  const settled = new Map<string, ImageAttachment | null>();
  const requested = new Set<string>();
  const queue: Array<{ key: string; deadline: number }> = [];
  const reading = new Set<string>();
  const listeners = new Set<() => void>();
  let version = 0;

  const settle = (key: string, image: ImageAttachment | null) => {
    settled.set(key, image);
    version += 1;
    for (const listener of listeners) listener();
  };
  // Keys are queued in discovery order and every read ends by its own,
  // earlier deadline, so a queued key is dequeued by its deadline without a
  // timer of its own. Deadlines use the monotonic clock, so a wall-clock jump
  // cannot stretch the budget.
  const drain = (): void => {
    while (reading.size < MAX_REMOTE_READS) {
      const next = queue.shift();
      if (!next) return;
      const { key, deadline } = next;
      const budget = deadline - performance.now();
      if (budget <= 0) {
        settle(key, null);
        continue;
      }
      reading.add(key);
      void readRemoteMentionedImage(sessionId, machineId, key, budget).then(
        (image) => {
          reading.delete(key);
          settle(key, image);
          drain();
        }
      );
    }
  };
  return {
    kind: 'remote',
    sessionId,
    machineId,
    read: (key) => settled.get(key),
    request: (keys) => {
      const deadline = performance.now() + REMOTE_READ_BUDGET_MS;
      for (const key of keys) {
        if (requested.has(key)) continue;
        requested.add(key);
        queue.push({ key, deadline });
      }
      drain();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    version: () => version,
  };
}
