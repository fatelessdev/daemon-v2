import { z } from 'zod';

import { ComputerIdSchema } from '../schemas';
import {
  MAX_FILE_TRANSFER_BYTES,
  MAX_FILE_TRANSFER_CONTENT_TYPE_LENGTH,
  MAX_FILE_TRANSFER_FILE_NAME_LENGTH,
} from './constants';

const FILE_TRANSFER_FILE_NAME_PATTERN =
  '^(?=.*\\S)(?!.*[\\\\/])(?!.*\\.\\.)(?!.*[\\x00-\\x1F\\x7F]).+$';
const FILE_TRANSFER_DEST_PATH_PATTERN =
  '^(?=.*\\S)(?![\\\\/])(?!.*\\\\)(?!.*//)(?!.*(?:^|/)\\.\\.?($|/))(?!.*\\.\\.)(?!.*[\\x00-\\x1F\\x7F]).+$';
const FILE_TRANSFER_FILE_PATH_PATTERN =
  '^(?=.*\\S)(?!.*\\\\)(?!.*//)(?!.*(?:^|/)\\.\\.?($|/))(?!.*\\.\\.)(?!.*[\\x00-\\x1F\\x7F]).+$';
const FileTransferFileNameRegex = new RegExp(
  FILE_TRANSFER_FILE_NAME_PATTERN,
  'u'
);
const FileTransferDestPathRegex = new RegExp(
  FILE_TRANSFER_DEST_PATH_PATTERN,
  'u'
);
const FileTransferFilePathRegex = new RegExp(
  FILE_TRANSFER_FILE_PATH_PATTERN,
  'u'
);
const HTTP_TOKEN_PATTERN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const FILE_TRANSFER_CONTENT_TYPE_PATTERN = `^${HTTP_TOKEN_PATTERN}/${HTTP_TOKEN_PATTERN}(?: *; *${HTTP_TOKEN_PATTERN}=(?:${HTTP_TOKEN_PATTERN}|"[\\x20-\\x7E]*"))*$`;
const FileTransferContentTypeRegex = new RegExp(
  FILE_TRANSFER_CONTENT_TYPE_PATTERN,
  'u'
);

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export const ComputerFileTransferFileNameSchema = z
  .string()
  .min(1, 'fileName is required')
  .max(
    MAX_FILE_TRANSFER_FILE_NAME_LENGTH,
    `fileName must not exceed ${MAX_FILE_TRANSFER_FILE_NAME_LENGTH} characters`
  )
  .regex(
    FileTransferFileNameRegex,
    'fileName must be a non-empty basename without path separators, traversal segments, or control characters'
  )
  .refine((value) => !hasUnpairedSurrogate(value), {
    message: 'fileName must not include malformed Unicode',
  });

const ComputerFileTransferDestPathSchema = z
  .string()
  .min(1, 'destPath is required')
  .max(
    MAX_FILE_TRANSFER_FILE_NAME_LENGTH * 2,
    `destPath must not exceed ${MAX_FILE_TRANSFER_FILE_NAME_LENGTH * 2} characters`
  )
  .regex(
    FileTransferDestPathRegex,
    'destPath must be a non-empty relative path without backslashes, traversal segments, duplicate separators, or control characters'
  )
  .refine((value) => value.split('/').every((segment) => segment.trim()), {
    message: 'destPath must not include empty or whitespace-only segments',
  })
  .refine((value) => !hasUnpairedSurrogate(value), {
    message: 'destPath must not include malformed Unicode',
  });

const ComputerFileTransferWorkspaceFilePathSchema = z
  .string()
  .min(1, 'filePath is required')
  .max(
    MAX_FILE_TRANSFER_FILE_NAME_LENGTH * 4,
    `filePath must not exceed ${MAX_FILE_TRANSFER_FILE_NAME_LENGTH * 4} characters`
  )
  .regex(
    FileTransferFilePathRegex,
    'filePath must be a non-empty workspace path without backslashes, traversal segments, duplicate separators, or control characters'
  )
  .refine(
    (value) =>
      value
        .split('/')
        .slice(value.startsWith('/') ? 1 : 0)
        .every((segment) => segment.trim()),
    {
      message: 'filePath must not include empty or whitespace-only segments',
    }
  )
  .refine((value) => !hasUnpairedSurrogate(value), {
    message: 'filePath must not include malformed Unicode',
  });

const FileTransferSizeBytesSchema = z
  .number()
  .int('sizeBytes must be an integer')
  .nonnegative('sizeBytes must be non-negative')
  .max(
    MAX_FILE_TRANSFER_BYTES,
    `sizeBytes must not exceed ${MAX_FILE_TRANSFER_BYTES} bytes`
  );

const FileTransferContentTypeSchema = z
  .string()
  .min(1, 'contentType is required')
  .max(
    MAX_FILE_TRANSFER_CONTENT_TYPE_LENGTH,
    `contentType must not exceed ${MAX_FILE_TRANSFER_CONTENT_TYPE_LENGTH} characters`
  )
  .regex(
    FileTransferContentTypeRegex,
    'contentType must be a valid MIME type without control characters'
  );

const FileTransferIdSchema = z.string().uuid('transferId must be a UUID');

const FileTransferSessionIdSchema = z.string().min(1, 'sessionId is required');

export const ComputerFileTransferParamsSchema = ComputerIdSchema.extend({
  fileName: ComputerFileTransferFileNameSchema.describe('Workspace file name'),
}).strict();

export const CreateComputerFileUploadRequestSchema = z
  .object({
    sizeBytes: FileTransferSizeBytesSchema,
    contentType: FileTransferContentTypeSchema,
  })
  .strict();

export const CompleteComputerFileUploadRequestSchema = z
  .object({
    transferId: FileTransferIdSchema,
    sessionId: FileTransferSessionIdSchema,
    destPath: ComputerFileTransferDestPathSchema.optional(),
  })
  .strict();

export const CreateComputerFileDownloadRequestSchema = z
  .object({
    sessionId: FileTransferSessionIdSchema,
    /** Request-local directory; omitted for session-scoped downloads. */
    cwd: z.string().optional(),
    filePath: ComputerFileTransferWorkspaceFilePathSchema.optional(),
    contentType: FileTransferContentTypeSchema.optional(),
  })
  .strict();

const BaseComputerFileTransferResponseSchema = z
  .object({
    transferId: FileTransferIdSchema,
    expiresAt: z
      .number()
      .describe('Unix timestamp, in seconds, when the transfer URL expires.'),
  })
  .strict();

export const CreateComputerFileUploadResponseSchema =
  BaseComputerFileTransferResponseSchema.extend({
    uploadUrl: z.string().min(1, 'uploadUrl is required'),
    uploadFormFields: z.record(z.string().min(1)),
  }).strict();

export const CompleteComputerFileUploadResponseSchema = z
  .object({
    transferId: FileTransferIdSchema,
    fileName: ComputerFileTransferFileNameSchema,
    byteLength: z.number().int().nonnegative(),
  })
  .strict();

export const CreateComputerFileDownloadResponseSchema =
  BaseComputerFileTransferResponseSchema.extend({
    downloadUrl: z.string().min(1, 'downloadUrl is required'),
    byteLength: z.number().int().nonnegative(),
  }).strict();
