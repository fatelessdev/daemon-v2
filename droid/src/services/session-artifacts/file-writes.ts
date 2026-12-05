import { z } from 'zod';

import {
  applyPatchCliTool,
  createCliTool,
  editCliTool,
  exitSpecModeTool,
  generateImageTool,
} from '@factory/droid-core/tools/definitions';
import {
  SessionArtifactAction,
  SessionArtifactFileRole,
  SessionArtifactSource,
} from '@factory/droid-sdk-core/protocol/session';
import {
  ApplyPatchToolResultSchema,
  CreateToolResultSchema,
  EditToolResultSchema,
  getApplyPatchFileOutcomes,
  getGenerateImageSavedPath,
} from '@factory/droid-sdk-core/protocol/tools';
import {
  createSessionArtifact,
  getSessionFileType,
  getSessionFileUrl,
} from '@factory/utils/sessionArtifacts';

import { parseJson, strongestPerId } from '@/services/session-artifacts/utils';

import type { SessionArtifact } from '@factory/droid-sdk-core/protocol/session';
import type { ApplyPatchFileOutcome } from '@factory/droid-sdk-core/protocol/tools';

/** A file a file-writing tool call wrote or removed, and what the call did to it. */
interface FileWrite {
  filePath: string;
  action: SessionArtifactAction;
  /** What the file is, when its type alone does not say. */
  fileRole?: SessionArtifactFileRole;
}

const APPLY_PATCH_FILE_ACTIONS: Readonly<
  Record<ApplyPatchFileOutcome['operation'], SessionArtifactAction>
> = {
  create: SessionArtifactAction.Create,
  update: SessionArtifactAction.Update,
  delete: SessionArtifactAction.Delete,
};

/** An ExitSpecMode result that saved the approved spec; a failed save leaves `filePath` empty. */
const SavedSpecResultSchema = z.object({ filePath: z.string().min(1) });

/** A tool result as the JSON value it was persisted as, when it is one. */
function resultJson(result: unknown): unknown {
  return typeof result === 'string' ? parseJson(result) : result;
}

/**
 * Whether a tool's input names a document or image by its extension, which a
 * relative path already carries. Most writes are source files, so this check
 * runs before a result is parsed.
 */
function namesSessionFile(input: Record<string, unknown>): boolean {
  return (
    typeof input.file_path === 'string' &&
    getSessionFileType(input.file_path) !== undefined
  );
}

/**
 * The files a successful Create, Edit, ApplyPatch, or GenerateImage call
 * wrote, the spec an approved ExitSpecMode call saved, and those an
 * ApplyPatch call deleted or moved away.
 */
export function getFileWrites(
  toolId: string,
  input: Record<string, unknown>,
  result: unknown,
  text: string
): FileWrite[] {
  switch (toolId) {
    // The result names the file by the absolute path a relative input path
    // resolved to, and carries a diff when the Create replaced a file.
    case createCliTool.id: {
      if (!namesSessionFile(input)) return [];
      const parsed = CreateToolResultSchema.safeParse(resultJson(result));
      const filePath = parsed.success ? parsed.data.file_path : input.file_path;
      if (typeof filePath !== 'string') return [];
      const replaced = parsed.success && parsed.data.diffLines !== undefined;
      return [
        {
          filePath,
          action: replaced
            ? SessionArtifactAction.Update
            : SessionArtifactAction.Create,
        },
      ];
    }
    case editCliTool.id: {
      if (!namesSessionFile(input)) return [];
      const parsed = EditToolResultSchema.safeParse(resultJson(result));
      const filePath = parsed.success ? parsed.data.file_path : input.file_path;
      if (typeof filePath !== 'string') return [];
      return [{ filePath, action: SessionArtifactAction.Update }];
    }
    case applyPatchCliTool.id: {
      const parsed = ApplyPatchToolResultSchema.safeParse(resultJson(result));
      if (!parsed.success) return [];
      return getApplyPatchFileOutcomes(parsed.data.files).map(
        ({ filePath, operation }) => ({
          filePath,
          action: APPLY_PATCH_FILE_ACTIONS[operation],
        })
      );
    }
    case generateImageTool.id: {
      const filePath = getGenerateImageSavedPath(text);
      return filePath
        ? [{ filePath, action: SessionArtifactAction.Create }]
        : [];
    }
    // Each approval saves the spec under a new name, so it is always a create.
    case exitSpecModeTool.id: {
      const parsed = SavedSpecResultSchema.safeParse(resultJson(result));
      return parsed.success
        ? [
            {
              filePath: parsed.data.filePath,
              action: SessionArtifactAction.Create,
              fileRole: SessionArtifactFileRole.Spec,
            },
          ]
        : [];
    }
    default:
      return [];
  }
}

/**
 * Whether a recorded file is one the session's files list shows. A Markdown
 * file counts only as a spec, saved by ExitSpecMode or already recorded as
 * one, since sessions edit READMEs and docs as ordinary work.
 */
function isListedFile(
  artifact: SessionArtifact,
  filePath: string,
  known: readonly SessionArtifact[]
): boolean {
  if (getSessionFileType(filePath) !== 'markdown') return true;
  if (artifact.fileRole === SessionArtifactFileRole.Spec) return true;
  return known.some(
    (record) =>
      record.id === artifact.id &&
      record.fileRole === SessionArtifactFileRole.Spec
  );
}

/** The documents and images a file-writing tool call wrote or removed, as file artifacts. */
export function detectFileArtifacts(
  writes: readonly FileWrite[],
  toolCallId: string | undefined,
  known: readonly SessionArtifact[]
): SessionArtifact[] {
  const createdAt = new Date().toISOString();
  return strongestPerId(
    writes.flatMap(({ filePath, action, fileRole }) => {
      const url = getSessionFileUrl(filePath);
      const artifact =
        url &&
        createSessionArtifact({
          url,
          action,
          fileRole,
          source: SessionArtifactSource.Tool,
          toolCallId,
          createdAt,
          includeFiles: true,
        });
      return artifact && isListedFile(artifact, filePath, known)
        ? [artifact]
        : [];
    })
  );
}
