/**
 * Uploads tool-result images to the terminal over the Kitty graphics protocol
 * so the transcript can show them through Unicode placeholder cells.
 *
 * Every new placement sends a virtual placement (`a=T,U=1`). The terminal
 * keeps it under a 24-bit id, and any placeholder cells written later
 * with that id in their foreground color display it, however many times Ink
 * replays the Static transcript. The terminal owns the pixels and may evict
 * them, so each upload sends them again. Nothing is deleted on exit: the
 * placeholder cells outlive the process in the terminal's scrollback, and
 * deleting their ids would blank every image there.
 *
 * Spec: https://sw.kovidgoyal.net/kitty/graphics-protocol/
 */

import { createHash, randomInt } from 'node:crypto';
import { deflateSync } from 'node:zlib';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logWarn } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';

import { getEnv } from '@/environment';
import { getSettingsService } from '@/services/SettingsService';
import { ESC, ST } from '@/utils/constants';
import {
  decodeGifFrames,
  decodeImage,
  downscaleImageBoxFilter,
} from '@/utils/images/compressForLLM';
import { DecodableImageMediaType } from '@/utils/images/enums';
import { rasterizeSvg } from '@/utils/images/svg';
import type { GifFrame } from '@/utils/images/types';
import {
  getGraphicsCapability,
  wrapGraphicsSequence,
} from '@/utils/terminalCapabilityProbe';
import type {
  GraphicsCapability,
  InlineImageGrid,
  InlineImagePlacement,
} from '@/utils/types';

/**
 * Whether this process shows tool-result images in the transcript: the kill
 * switch, the rollout gate, the user's preference and the terminal's
 * capability all have to agree.
 */
export function isInlineImagesEnabled(): boolean {
  return (
    !getEnv().extras.disableInlineImages &&
    getFlag(FactoryFeatureFlags.CliInlineImages) &&
    getSettingsService().getInlineImages() &&
    getGraphicsCapability().unicodePlaceholders
  );
}

const APC_START = `${ESC}_G`;
/** Spec: control data plus payload per escape stays at 4096 payload bytes. */
const CHUNK_BASE64_LENGTH = 4096;
/** Exclusive bound: ids are 24-bit. */
const MAX_IMAGE_ID = 0x1000000;

interface UploadInlineImageOptions extends InlineImagePlacement {
  cellPixels: GraphicsCapability['cellPixels'];
  write: (data: string) => void;
}

/**
 * The placeholder cells name their image through a truecolor foreground, so
 * ids are 24-bit and travel as the R, G and B components of that SGR.
 */
export function imageIdForegroundSgr(id: number): string {
  const red = Math.floor(id / 0x10000) % 0x100;
  const green = Math.floor(id / 0x100) % 0x100;
  const blue = id % 0x100;
  return `${ESC}[38;2;${red};${green};${blue}m`;
}

/**
 * The same bytes shown in a different cell grid are a different image to the
 * terminal: the placement is fit to the grid at upload time.
 */
function imageKey(bytes: Buffer, { cols, rows }: InlineImageGrid): string {
  return `${createHash('sha1').update(bytes).digest('hex')}:${cols}x${rows}`;
}

function decodeFrames(
  bytes: Buffer,
  mediaType: DecodableImageMediaType
): Iterable<GifFrame> {
  return mediaType === DecodableImageMediaType.Gif
    ? decodeGifFrames(bytes)
    : [{ ...decodeImage(bytes, mediaType), delayMs: 0 }];
}

function* chunkPayload(payload: string): Generator<string> {
  for (let offset = 0; offset < payload.length; offset += CHUNK_BASE64_LENGTH) {
    yield payload.slice(offset, offset + CHUNK_BASE64_LENGTH);
  }
}

function encodeTransmitSequence(
  firstControl: string,
  payload: string,
  continuationAction = ''
): string {
  const chunks = [...chunkPayload(payload)];
  return chunks
    .map((chunk, index) => {
      const more = index < chunks.length - 1 ? 1 : 0;
      // q=2 on every chunk: a reply would arrive as keystrokes in Ink's stdin.
      const control =
        index === 0
          ? `${firstControl},m=${more}`
          : `${continuationAction}m=${more},q=2`;
      return wrapGraphicsSequence(`${APC_START}${control};${chunk}${ST}`);
    })
    .join('');
}

export class InlineImageTransport {
  private readonly idsByKey = new Map<string, number>();

  private readonly ids = new Set<number>();

  /** The id the placeholder cells for this image and grid must carry. */
  imageId(bytes: Buffer, grid: InlineImageGrid): number {
    const key = imageKey(bytes, grid);
    let id = this.idsByKey.get(key);
    if (id === undefined) {
      // Random rather than sequential: a previous process in this terminal
      // may have left images behind under the low ids.
      do {
        id = randomInt(1, MAX_IMAGE_ID);
      } while (this.ids.has(id));
      this.ids.add(id);
      this.idsByKey.set(key, id);
    }
    return id;
  }

  /**
   * Sends the complete image for a new placement. The whole
   * transmission goes to `write` as a single string so no other terminal
   * output can land between two chunks of one image. An SVG is drawn
   * straight at the grid's pixel box.
   */
  async upload({
    id,
    mediaType,
    bytes,
    cols,
    rows,
    cellPixels,
    write,
  }: UploadInlineImageOptions): Promise<void> {
    const boxWidth = cols * cellPixels.width;
    const boxHeight = rows * cellPixels.height;
    let sequence = '';
    try {
      const frames =
        mediaType === 'image/svg+xml'
          ? [
              {
                ...(await rasterizeSvg(
                  bytes.toString('utf8'),
                  boxWidth,
                  boxHeight
                )),
                delayMs: 0,
              },
            ]
          : decodeFrames(bytes, mediaType);
      let frameCount = 0;
      let rootDelayMs = 0;
      for (const frame of frames) {
        const scaled = downscaleImageBoxFilter(
          frame,
          Math.min(boxWidth / frame.width, boxHeight / frame.height)
        );
        const payload = deflateSync(scaled.data).toString('base64');
        const dimensions = `f=32,o=z,s=${scaled.width},v=${scaled.height}`;
        if (frameCount === 0) {
          rootDelayMs = frame.delayMs;
          sequence += encodeTransmitSequence(
            `a=T,U=1,q=2,${dimensions},i=${id},c=${cols},r=${rows}`,
            payload
          );
        } else {
          sequence += encodeTransmitSequence(
            `a=f,i=${id},q=2,${dimensions},z=${frame.delayMs}`,
            payload,
            // Unlike root-image continuations, every frame chunk needs a=f.
            'a=f,'
          );
        }
        frameCount += 1;
      }
      if (frameCount > 1) {
        sequence += wrapGraphicsSequence(
          `${APC_START}a=a,i=${id},r=1,z=${rootDelayMs},q=2${ST}${APC_START}a=a,i=${id},s=3,v=1,q=2${ST}`
        );
      }
    } catch (error) {
      logWarn('[InlineImageTransport] Image could not be prepared for upload', {
        type: mediaType,
        cause: error,
      });
      return;
    }

    write(sequence);
  }
}

let transport: InlineImageTransport | undefined;

export function getInlineImageTransport(): InlineImageTransport {
  transport ??= new InlineImageTransport();
  return transport;
}
