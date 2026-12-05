import { CONTEXT_BODY_MAX_BYTES } from '@factory/droid-sdk-core/protocol/context';
import { MetaError } from '@factory/logging/errors';

import {
  printErrorJson,
  printJson,
  readDocumentInput,
  readTextInput,
  refuseDocCommentPath,
  runAndExit,
} from '@/entrypoints/space/run';
import type {
  AttachSpaceCommandOptions,
  EditDocumentCommandOptions,
  SpaceGlobalOptions,
  SpaceSyncCommandOptions,
  SyncSpaceCommandOptions,
  WriteDocumentCommandOptions,
} from '@/entrypoints/space/types';
import { getSessionService } from '@/services/SessionService';
import {
  createSpaceSyncApi,
  resolveContextApiOptions,
} from '@/services/space-sync/api';
import {
  readAttachment,
  removeAttachment,
  writeAttachment,
} from '@/services/space-sync/attachments';
import {
  editSharedDocument,
  writeSharedBinaryDocument,
  writeSharedDocument,
} from '@/services/space-sync/edits';
import { TranscriptPublishResult } from '@/services/space-sync/enums';
import { getSpaceLayout, isContextId } from '@/services/space-sync/layout';
import { SpaceDocCopy } from '@/services/space-sync/SpaceDocCopy';
import { SpaceSyncService } from '@/services/space-sync/SpaceSyncService';

const WATCH_INTERVAL_MS = 15_000;

function resolveSyncSessionId(options: SpaceSyncCommandOptions): string {
  const sessionId = options.session ?? process.env.FACTORY_SESSION_ID;
  if (!sessionId || !isContextId(sessionId)) {
    throw new MetaError(
      'Run this from a Droid session, or pass --session <sessionId>',
      { reason: 'session_unknown' }
    );
  }
  return sessionId;
}

function assertSpaceId(spaceId: string): void {
  if (!isContextId(spaceId)) {
    throw new MetaError('Space ID must be a UUID', {
      reason: 'invalid_space_id',
    });
  }
}

function openSpace(
  spaceId: string,
  baseUrl: string | undefined
): { api: ReturnType<typeof createSpaceSyncApi>; copy: SpaceDocCopy } {
  const apiOptions = resolveContextApiOptions(baseUrl);
  // Resolution failures surface on the first API call instead.
  apiOptions.catch(() => undefined);
  const api = createSpaceSyncApi(spaceId, () => apiOptions);
  return { api, copy: new SpaceDocCopy(spaceId, api) };
}

/**
 * The context host for a space: `--base-url`, else the one a session on this
 * machine attached it with, else the organization's default host.
 */
async function resolveBaseUrl(
  spaceId: string,
  options: SpaceGlobalOptions
): Promise<string | undefined> {
  return (
    options.baseUrl ?? (await new SpaceSyncService().attachedBaseUrl(spaceId))
  );
}

/** The same pass the daemon runs for each attached space. */
async function syncOnce(
  service: SpaceSyncService,
  spaceId: string,
  baseUrl: string | undefined
) {
  const { docsDir, sessionsDir } = getSpaceLayout(spaceId);
  return {
    docsDir,
    sessionsDir,
    ...(await service.syncSpace(spaceId, baseUrl)),
  };
}

function resolveTranscriptPath(sessionId: string): string {
  const transcriptPath =
    getSessionService().getSessionTranscriptPath(sessionId);
  if (!transcriptPath) {
    throw new MetaError('No transcript was found for this session', {
      reason: 'transcript_not_found',
    });
  }
  return transcriptPath;
}

export async function runAttachSpace(
  spaceId: string,
  options: AttachSpaceCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    assertSpaceId(spaceId);
    const sessionId = resolveSyncSessionId(options);
    const existing = await readAttachment(spaceId, sessionId);
    const baseUrl = options.baseUrl ?? existing?.baseUrl;
    const { api } = openSpace(spaceId, baseUrl);
    const space = await api.getSpace();
    const transcript = options.publishTranscript
      ? { ...existing?.transcript, path: resolveTranscriptPath(sessionId) }
      : existing?.transcript;
    await writeAttachment({
      spaceId,
      agentSessionId: sessionId,
      baseUrl,
      transcript,
      mission: existing?.mission,
    });
    // The sync publishes the attached transcript before refreshing the copy;
    // the process hosting the session keeps publishing on each poll.
    const result = await syncOnce(new SpaceSyncService(), spaceId, baseUrl);
    if (
      options.publishTranscript &&
      result.published[sessionId] === TranscriptPublishResult.Stopped
    ) {
      throw new MetaError(
        'Attached the space, but transcript publishing was rejected; check write access and that the local transcript matches the published session before retrying',
        { reason: 'transcript_publish_stopped' }
      );
    }
    if (
      options.publishTranscript &&
      result.published[sessionId] === TranscriptPublishResult.Paused
    ) {
      throw new MetaError(
        'Attached the space, but the transcript was not published: the organization stores no session contents or has turned shared folders off. Publishing resumes if that changes',
        { reason: 'transcript_publish_paused' }
      );
    }
    if (
      options.publishTranscript &&
      result.published[sessionId] === TranscriptPublishResult.LocalBehind
    ) {
      throw new MetaError(
        'Attached the space, but the local transcript has fewer records than the published session; publishing resumes once the transcript catches up',
        { reason: 'transcript_publish_behind' }
      );
    }
    if (
      options.publishTranscript &&
      result.published[sessionId] === TranscriptPublishResult.Failed
    ) {
      throw new MetaError(
        'Attached the space, but publishing the transcript failed; the next sync retries it',
        { reason: 'transcript_publish_failed' }
      );
    }
    printJson({
      spaceId,
      name: space.name,
      accessScope: space.accessScope,
      sessionId,
      ...result,
    });
  });
}

export async function runDetachSpace(
  spaceId: string,
  options: SpaceSyncCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    assertSpaceId(spaceId);
    const sessionId = resolveSyncSessionId(options);
    if (!(await removeAttachment(spaceId, sessionId))) {
      throw new MetaError('This space is not attached to the session', {
        reason: 'not_attached',
      });
    }
    printJson({ spaceId, sessionId, detached: true });
  });
}

export async function runSyncSpace(
  spaceId: string,
  options: SyncSpaceCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    assertSpaceId(spaceId);
    const baseUrl = await resolveBaseUrl(spaceId, options);
    const service = new SpaceSyncService();
    if (!options.watch) {
      printJson(await syncOnce(service, spaceId, baseUrl));
      return;
    }
    // A failed pass is reported and retried on the next interval; only the
    // one-shot sync exits nonzero.
    for (;;) {
      try {
        const result = await syncOnce(service, spaceId, baseUrl);
        process.stdout.write(`${JSON.stringify(result)}\n`);
      } catch (error) {
        printErrorJson(error);
      }
      await new Promise((resolve) => {
        setTimeout(resolve, WATCH_INTERVAL_MS);
      });
    }
  });
}

export async function runSpaceStatus(
  options: SpaceSyncCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    const sessionId = resolveSyncSessionId(options);
    const attached = await new SpaceSyncService().findAttachments(sessionId, {
      ownOnly: true,
    });
    printJson({
      sessionId,
      spaces: attached.map((attachment) => {
        const layout = getSpaceLayout(attachment.spaceId);
        return {
          spaceId: attachment.spaceId,
          attachedAt: attachment.attachedAt,
          docsDir: layout.docsDir,
          sessionsDir: layout.sessionsDir,
          ...(attachment.mission ? { mission: attachment.mission } : {}),
          transcriptPublished: attachment.transcript !== undefined,
        };
      }),
    });
  });
}

async function readEditText(
  label: string,
  text: string | undefined,
  file: string | undefined,
  { allowEmpty }: { allowEmpty: boolean }
): Promise<string> {
  if ((text === undefined) === (file === undefined)) {
    throw new MetaError(`Pass either --${label} or --${label}-file`, {
      reason: 'invalid_edit_input',
    });
  }
  const value =
    text ??
    (await readTextInput(file, {
      allowEmpty,
      maxBytes: CONTEXT_BODY_MAX_BYTES,
    }));
  if (value.length === 0 && !allowEmpty) {
    throw new MetaError(`--${label} must not be empty`, {
      reason: 'invalid_edit_input',
    });
  }
  return value;
}

export async function runEditDocument(
  spaceId: string,
  docPath: string,
  options: EditDocumentCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    assertSpaceId(spaceId);
    const oldText = await readEditText('old', options.old, options.oldFile, {
      allowEmpty: false,
    });
    const newText = await readEditText('new', options.new, options.newFile, {
      allowEmpty: true,
    });
    printJson(
      await editSharedDocument(
        openSpace(spaceId, await resolveBaseUrl(spaceId, options)),
        {
          path: docPath,
          oldText,
          newText,
          replaceAll: options.replaceAll,
        }
      )
    );
  });
}

export async function runWriteDocument(
  spaceId: string,
  docPath: string,
  options: WriteDocumentCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    assertSpaceId(spaceId);
    refuseDocCommentPath(docPath);

    if (
      (options.documentId === undefined) !==
      (options.expectedVersion === undefined)
    ) {
      throw new MetaError(
        'Pass --document-id and --expected-version together, both from one doc get --path read, or neither to create a document',
        { reason: 'invalid_write_precondition' }
      );
    }
    const input = await readDocumentInput(options.file, {
      allowEmpty: options.allowEmpty,
      path: docPath,
    });
    const context = openSpace(spaceId, await resolveBaseUrl(spaceId, options));
    const target = {
      path: docPath,
      expected:
        options.documentId !== undefined &&
        options.expectedVersion !== undefined
          ? {
              documentId: options.documentId,
              version: options.expectedVersion,
            }
          : undefined,
    };
    printJson(
      'binary' in input
        ? await writeSharedBinaryDocument(context, {
            ...target,
            content: input.binary,
          })
        : await writeSharedDocument(context, { ...target, body: input.body })
    );
  });
}
