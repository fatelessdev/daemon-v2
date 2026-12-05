import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { RequestAttentionInputSchema } from '@factory/droid-core/tools/definitions';
import { CONTEXT_BODY_MAX_BYTES } from '@factory/droid-sdk-core/protocol/context';
import { SandboxOperationType } from '@factory/droid-sdk-core/protocol/droid';
import { TOOL_LLM_ID_REQUEST_ATTENTION } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { isMissingPathError } from '@factory/utils/errors';
import {
  isMissionV2ToolMessagingOn,
  readToolThreadIdInput,
} from '@factory/utils/session';
import { listHeadings, parseDocumentUri } from '@factory/utils/text';

import { enforceSandboxFileAccess } from '@/sandbox/sandboxGuard';
import { setAttentionRequest } from '@/services/attentionRequests';
import { isWorkstreamDocCollabM2Enabled } from '@/services/mission/missionV2Access';
import { MissionToolInputError } from '@/services/mission-v2/errors';
import { resolveChatThreadOf } from '@/services/mission-v2/messages';
import { isNotFound } from '@/services/space-sync/api';
import { SharedFolderStateKind } from '@/services/space-sync/enums';
import { isReadableSharedFolder } from '@/services/space-sync/guidance';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import type { ReadableSharedFolder } from '@/services/space-sync/types';
import {
  readMissionIdentity,
  readMissionSessionTags,
  runMissionTool,
} from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { readBoundedRegularFile } from '@/utils/boundedFileRead';

import type {
  RequestAttentionInput,
  RequestAttentionResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import type { Stats } from 'node:fs';

async function isFileAt(
  filePath: string,
  realFile: string,
  opened: Stats
): Promise<boolean> {
  try {
    const [nowReal, now] = await Promise.all([
      realpath(filePath),
      stat(realFile),
    ]);

    return (
      nowReal === realFile && now.dev === opened.dev && now.ino === opened.ino
    );
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

async function readSharedFolderFile(
  folder: ReadableSharedFolder,
  filePath: string,
  dependencies: CliClientToolDependencies,
  input: RequestAttentionInput
): Promise<string> {
  if (folder.kind === SharedFolderStateKind.Local) {
    // parseDocumentUri refuses absolute paths and `..`, so the joined path
    // names a file under the folder; the realpath check below handles symlinks.
    const absolutePath = path.join(folder.path, filePath);
    const denial = await enforceSandboxFileAccess(
      absolutePath,
      SandboxOperationType.Read,
      {
        toolCallId: dependencies.toolCallId ?? TOOL_LLM_ID_REQUEST_ATTENTION,
        toolName: TOOL_LLM_ID_REQUEST_ATTENTION,
        toolInput: input,
        requestPermissionFn: dependencies.requestPermissionFn,
        abortSignal: dependencies.abortSignal,
      }
    );

    if (denial) throw new MetaError(denial, { reason: 'sandbox_denied' });

    let read: Awaited<ReturnType<typeof readBoundedRegularFile>> | undefined;

    try {
      const [realFile, realFolder] = await Promise.all([
        realpath(absolutePath),
        realpath(folder.path),
      ]);

      // A symlink can lead out of the folder, so only a file at its own path
      // inside it is read. The bounded read refuses a FIFO or a directory,
      // which would block or never end.
      if (realFile === path.join(realFolder, filePath)) {
        read = await readBoundedRegularFile(realFile, CONTEXT_BODY_MAX_BYTES);

        // A directory on the path can be swapped for a symlink between the
        // check and the open, so the opened file must still be the one there.
        if (!(await isFileAt(absolutePath, realFile, read.stats))) {
          throw MissionToolInputError.attentionDocumentChanged(filePath);
        }
      }
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }

    if (read?.content !== undefined) return read.content;

    if (read?.stats.isFile()) {
      if (read.stats.size > CONTEXT_BODY_MAX_BYTES) {
        throw MissionToolInputError.attentionDocumentTooLarge(
          filePath,
          CONTEXT_BODY_MAX_BYTES
        );
      }

      // An in-cap regular file without content changed size mid-read.
      throw MissionToolInputError.attentionDocumentChanged(filePath);
    }

    throw MissionToolInputError.attentionDocumentNotFound(filePath);
  }

  const { api } = await getSpaceSyncService().openSpaceDocuments(
    folder.spaceId
  );

  try {
    const document = await api.getDocumentByPath(filePath);

    if (!document.retiredAt) return document.body;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }

  throw MissionToolInputError.attentionDocumentNotFound(filePath);
}

function findAttentionHeading({
  filePath,
  slug,
  body,
}: {
  filePath: string;
  slug: string | undefined;
  body: string;
}): RequestAttentionResult {
  if (slug === undefined) return { path: filePath, heading: null };

  const headings = listHeadings(body);
  const heading = headings.find((candidate) => candidate.slug === slug);

  if (heading) {
    return {
      path: filePath,
      heading: { slug: heading.slug, text: heading.text },
    };
  }

  return {
    path: filePath,
    heading: null,
    headings: headings.map((candidate) => candidate.slug),
  };
}

/**
 * Checks that the target names a file in the shared folder and finds its
 * heading. The app opens the file when it sees the call, and the request
 * waits for the human in every window until they open or dismiss it, or the
 * agent asks for another.
 */
export class RequestAttentionExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  RequestAttentionResult,
  never,
  RequestAttentionInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: RequestAttentionInput
  ): AsyncGenerator<DraftToolFeedback<RequestAttentionResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_REQUEST_ATTENTION,
      action: async () => {
        if (!isWorkstreamDocCollabM2Enabled()) {
          throw new MetaError(
            'RequestAttention is not enabled for this workstream.',
            { reason: 'workstream_doc_collab_m2_disabled' }
          );
        }

        // The executor gets the parameters as sent, so only this parse trims
        // them.
        const input = RequestAttentionInputSchema.parse(parameters);
        const target = parseDocumentUri(input.target);

        if (!target) throw MissionToolInputError.unsupportedAttentionTarget();

        // Only an orchestrator that reaches the human through MessageUser
        // posts in threads and is offered threadId. Any other session's is
        // dropped, as AskUser drops it, so the message log is not read and
        // the request shows outside any thread.
        const named = isMissionV2ToolMessagingOn(
          readMissionIdentity(dependencies)
        )
          ? readToolThreadIdInput(input)
          : undefined;
        const threadId =
          named === undefined
            ? undefined
            : await resolveChatThreadOf(dependencies.sessionId, named);

        if (named !== undefined && threadId === undefined) {
          throw MissionToolInputError.unknownAttentionThread(named);
        }

        const folder = getSpaceSyncService().describeSharedFolder(
          dependencies.sessionId,
          readMissionSessionTags(dependencies)
        );

        if (!isReadableSharedFolder(folder)) {
          throw new MetaError(
            "This workstream has no shared folder, so there's no file to ask for attention on. Mention the file in your reply instead.",
            { reason: 'no_shared_folder' }
          );
        }

        const body = await readSharedFolderFile(
          folder,
          target.path,
          dependencies,
          input
        );
        if (dependencies.abortSignal?.aborted) {
          throw new ToolAbortError();
        }
        const result = findAttentionHeading({
          filePath: target.path,
          slug: target.heading,
          body,
        });
        const { sessionId, toolCallId } = dependencies;

        // Kept before the tool returns, so an app that opens the file on
        // seeing the result finds the request to clear.
        if (sessionId && toolCallId) {
          setAttentionRequest(sessionId, {
            requestId: toolCallId,
            path: result.path,
            heading: result.heading,
            note: input.note,
            requestedAt: Date.now(),
          });
        }

        return threadId === undefined ? result : { ...result, threadId };
      },
    });
  }
}
