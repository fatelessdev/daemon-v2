import * as fs from 'fs';
import * as path from 'path';

import { MetaError } from '@factory/logging/errors';
import { mutateJsonFileAtomic } from '@factory/runtime/json-store';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  ensurePrivateDirectory,
  readJsonFile,
  readJsonFileSync,
} from '@/services/space-sync/files';
import {
  assertContextId,
  getSpaceLayout,
  isContextId,
} from '@/services/space-sync/layout';
import { AttachmentSchema } from '@/services/space-sync/schema';
import type { SpaceAttachment } from '@/services/space-sync/schema';

/**
 * Attachments live on disk, one file per session, so `droid space attach`
 * run from any process is picked up by the process hosting the session.
 */
function attachmentPath(
  spaceId: string,
  sessionId: string,
  root?: string
): string {
  return path.join(
    getSpaceLayout(spaceId, root).attachmentsDir,
    `${assertContextId(sessionId, 'Session ID must be a UUID')}.json`
  );
}

export async function readAttachment(
  spaceId: string,
  sessionId: string,
  root?: string
): Promise<SpaceAttachment | undefined> {
  return await readJsonFile(
    attachmentPath(spaceId, sessionId, root),
    AttachmentSchema
  );
}

export function readAttachmentSync(
  spaceId: string,
  sessionId: string,
  root?: string
): SpaceAttachment | undefined {
  return readJsonFileSync(
    attachmentPath(spaceId, sessionId, root),
    AttachmentSchema
  );
}

function backupPath(filePath: string): string {
  return `${filePath}.bak`;
}

// The store starts empty for a new attachment, so the stored shape is partial.
type StoredAttachment = Partial<SpaceAttachment>;

function isStoredAttachment(data: unknown): data is StoredAttachment {
  return AttachmentSchema.partial().safeParse(data).success;
}

/**
 * Attaches the session, keeping the original attach time. The read and the
 * write happen under one file lock, so two processes that attach the same
 * session at once cannot lose the first attach time.
 */
export async function writeAttachment(
  params: Pick<
    SpaceAttachment,
    'spaceId' | 'agentSessionId' | 'baseUrl' | 'transcript' | 'mission'
  >,
  root?: string
): Promise<SpaceAttachment> {
  const filePath = attachmentPath(params.spaceId, params.agentSessionId, root);
  await ensurePrivateDirectory(getSpaceLayout(params.spaceId, root).spaceDir);
  let attachment: SpaceAttachment | undefined;
  await mutateJsonFileAtomic<StoredAttachment>(
    filePath,
    backupPath(filePath),
    isStoredAttachment,
    () => ({}),
    (stored) => {
      const next: SpaceAttachment = {
        spaceId: params.spaceId,
        agentSessionId: params.agentSessionId,
        attachedAt: stored.attachedAt ?? new Date().toISOString(),
        ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
        ...(params.transcript ? { transcript: params.transcript } : {}),
        ...(params.mission ? { mission: params.mission } : {}),
      };
      attachment = next;
      if (JSON.stringify(stored) === JSON.stringify(next)) return false;
      for (const key of Object.keys(stored)) {
        delete stored[key as keyof StoredAttachment];
      }
      Object.assign(stored, next);
      return true;
    },
    { throwOnError: true }
  );
  if (!attachment) {
    throw new MetaError('Attachment write did not run');
  }
  return attachment;
}

/** Returns false when the session was not attached. */
export async function removeAttachment(
  spaceId: string,
  sessionId: string,
  root?: string
): Promise<boolean> {
  const filePath = attachmentPath(spaceId, sessionId, root);
  // A backup left behind would restore the old attach time on the next attach.
  await fs.promises.rm(backupPath(filePath), { force: true });
  try {
    await fs.promises.rm(filePath);
    return true;
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

export async function listAttachments(
  spaceId: string,
  root?: string
): Promise<SpaceAttachment[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(
      getSpaceLayout(spaceId, root).attachmentsDir
    );
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return [];
    throw error;
  }
  const attachments: SpaceAttachment[] = [];
  for (const name of names.sort()) {
    const sessionId = name.replace(/\.json$/, '');
    if (sessionId === name || !isContextId(sessionId)) continue;
    const attachment = await readAttachment(spaceId, sessionId, root);
    if (attachment) attachments.push(attachment);
  }
  return attachments;
}
