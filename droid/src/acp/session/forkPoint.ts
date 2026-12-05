import { createHash } from 'crypto';

import { RequestError } from '@agentclientprotocol/sdk/unstable';

import {
  MessageContentBlockType,
  MessageRole,
  type FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { isRecord } from '@factory/utils/json';
import { isImportedMessageId } from '@factory/utils/session';

import type { AirForkPoint } from '@/acp/session/types';

import type { ForkCopyBoundary } from '@factory/runtime/session-paths/fork';

const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/;

// Older Air builds send the id of a rendered segment of the message.
const SEGMENT_SUFFIX_PATTERN = /:segment:\d+$/;

export function readAirForkPoint(
  meta: Record<string, unknown> | null | undefined
): AirForkPoint | undefined {
  const jetbrains = meta?.jetbrains;
  const air = isRecord(jetbrains) ? jetbrains.air : undefined;
  const fork = isRecord(air) ? air.fork : undefined;
  if (!isRecord(fork) || fork.version !== 1) return undefined;

  const { messageId, messageFingerprint } = fork;
  if (typeof messageId !== 'string' || !messageId.trim()) {
    throw RequestError.invalidParams(
      undefined,
      'Fork point messageId must be a non-empty string'
    );
  }
  if (
    messageFingerprint !== undefined &&
    (typeof messageFingerprint !== 'string' ||
      !FINGERPRINT_PATTERN.test(messageFingerprint))
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Fork point messageFingerprint must be a SHA-256 fingerprint'
    );
  }
  const messageOccurrence = fork.messageOccurrence ?? 1;
  if (
    typeof messageOccurrence !== 'number' ||
    !Number.isSafeInteger(messageOccurrence) ||
    messageOccurrence < 1
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Fork point messageOccurrence must be a positive integer'
    );
  }
  return {
    messageId: messageId.trim(),
    ...(typeof messageFingerprint === 'string' && { messageFingerprint }),
    messageOccurrence,
  };
}

/** The text of a message as its ACP chunks carry it. */
function messageText(message: FactoryDroidMessage): string {
  return message.content
    .map((block) =>
      block.type === MessageContentBlockType.Text ? block.text : ''
    )
    .join('');
}

export function fingerprintMessageText(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function findForkPointIndex(
  messages: FactoryDroidMessage[],
  point: AirForkPoint
): number {
  const protocolId = point.messageId.replace(SEGMENT_SUFFIX_PATTERN, '');
  for (const id of new Set([point.messageId, protocolId])) {
    const index = messages.findIndex((message) => message.id === id);
    if (index !== -1) return index;
  }
  const { messageFingerprint } = point;
  if (!messageFingerprint) return -1;
  const matches = messages.flatMap((message, index) =>
    message.role === MessageRole.Assistant &&
    fingerprintMessageText(messageText(message)) === messageFingerprint
      ? [index]
      : []
  );
  return matches[point.messageOccurrence - 1] ?? -1;
}

/**
 * The fork keeps the whole turn that holds the fork point and drops every
 * later turn. Cutting inside a turn could leave a tool call without its
 * result, which the model API rejects. The session service finds the end of
 * the turn while it copies, so a turn that the source completes later is not
 * copied.
 */
export function resolveForkCopyBoundary(
  messages: FactoryDroidMessage[],
  point: AirForkPoint | undefined
): ForkCopyBoundary {
  // An in-flight turn has no answer to keep yet.
  if (!point) return { kind: 'lastCompletedTurn' };
  const index = findForkPointIndex(messages, point);
  if (index === -1) {
    throw RequestError.invalidParams(
      { messageId: point.messageId },
      'Fork point message was not found in the session'
    );
  }
  const { id } = messages[index];
  if (isImportedMessageId(id)) {
    throw RequestError.invalidParams(
      { messageId: point.messageId },
      'Fork point message was imported from another tool'
    );
  }
  return { kind: 'throughTurn', messageId: id };
}
