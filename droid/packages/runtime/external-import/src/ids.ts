import { createHash } from 'node:crypto';

import {
  IMPORTED_MESSAGE_ID_HASH_CHARS,
  IMPORTED_MESSAGE_ID_PREFIX,
} from '@factory/common/session';
import { ExternalImportSource } from '@factory/droid-sdk-core/protocol/daemon';

import type { SessionKey } from './types';

/** The namespace of every imported session id; fixed for good. */
const SESSION_ID_NAMESPACE = '29477db0-a4fd-4955-92d8-bacda6d29d48';

/** Bumped only together with a new rule; ids already written keep the old one. */
const SESSION_ID_FORMAT = 1;

const RECORD_ID_PREFIX = `${IMPORTED_MESSAGE_ID_PREFIX}rec-`;
const TOOL_CALL_ID_PREFIX = 'call_';
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const ROW_ID_HASH_CHARS = IMPORTED_MESSAGE_ID_HASH_CHARS;
const TOOL_CALL_ID_HEX_CHARS = 24;
const SOURCES: ReadonlySet<string> = new Set(
  Object.values(ExternalImportSource)
);

/** Hex SHA-256: strings hashed as UTF-8, buffers as their bytes. */
export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Lower-case RFC 4648 base32, no padding. */
function base32(bytes: Buffer): string {
  const bits = Array.from(bytes, (byte) =>
    byte.toString(2).padStart(8, '0')
  ).join('');
  let out = '';
  for (let start = 0; start < bits.length; start += 5) {
    out +=
      BASE32_ALPHABET[parseInt(bits.slice(start, start + 5).padEnd(5, '0'), 2)];
  }
  return out;
}

function uuidToBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}

function bytesToUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** RFC 4122 version 5 (SHA-1, name-based) UUID. */
export function uuidV5(name: string, namespace: string): string {
  const hash = createHash('sha1')
    .update(uuidToBytes(namespace))
    .update(name, 'utf8')
    .digest()
    .subarray(0, 16);
  // Version 5 in the high nibble of byte 6, the RFC 4122 variant in byte 8.
  hash[6] = (hash[6]! % 0x10) + 0x50;
  hash[8] = (hash[8]! % 0x40) + 0x80;
  return bytesToUuid(hash);
}

export function sessionKeyOf(
  source: ExternalImportSource,
  sourceSessionId: string
): SessionKey {
  return `${source}:${sourceSessionId}`;
}

function isExternalImportSource(value: string): value is ExternalImportSource {
  return SOURCES.has(value);
}

/**
 * A key as {@link sessionKeyOf} builds it, split into its known source and
 * its source session id, with the key rebuilt typed. The id may be empty.
 */
export function parseSessionKey(
  raw: string
): { key: SessionKey; source: ExternalImportSource; id: string } | undefined {
  const colon = raw.indexOf(':');
  const source = raw.slice(0, colon);
  if (colon <= 0 || !isExternalImportSource(source)) return undefined;
  const id = raw.slice(colon + 1);
  return { key: sessionKeyOf(source, id), source, id };
}

/**
 * The Factory id of an imported session: the same person importing the same
 * source session into the same organisation on the same computer always gets
 * the same id, from any root folder.
 */
export function computeImportedSessionId(input: {
  source: ExternalImportSource;
  sourceSessionId: string;
  userId: string;
  organizationId: string | undefined;
  hostId: string;
}): string {
  const name = JSON.stringify([
    SESSION_ID_FORMAT,
    input.source,
    input.sourceSessionId,
    input.userId,
    input.organizationId ?? '',
    input.hostId,
  ]);
  return uuidV5(name, SESSION_ID_NAMESPACE);
}

/** `imp-` and 26 base32 characters; 30 characters in all. */
export function importedRowId(
  sessionKey: SessionKey,
  messageKey: string
): string {
  const hash = base32(
    Buffer.from(sha256Hex(JSON.stringify([sessionKey, messageKey])), 'hex')
  );
  return `${IMPORTED_MESSAGE_ID_PREFIX}${hash.slice(0, ROW_ID_HASH_CHARS)}`;
}

/** `call_` and 24 hex characters; valid on every provider unchanged. */
export function importedToolCallId(
  sessionKey: SessionKey,
  messageKey: string,
  blockIndex: number
): string {
  const hex = sha256Hex(JSON.stringify([sessionKey, messageKey, blockIndex]));
  return `${TOOL_CALL_ID_PREFIX}${hex.slice(0, TOOL_CALL_ID_HEX_CHARS)}`;
}

/** Whether `id` has the shape of an imported session's record id. */
export function isImportedRecordId(id: string): boolean {
  return id.startsWith(RECORD_ID_PREFIX);
}

/** The id of the serialization record of an imported session. */
export function importedRecordId(sessionKey: SessionKey): string {
  const hash = base32(
    Buffer.from(sha256Hex(JSON.stringify([sessionKey, 'record'])), 'hex')
  );
  return `${RECORD_ID_PREFIX}${hash.slice(0, ROW_ID_HASH_CHARS)}`;
}
