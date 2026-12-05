import { z } from 'zod';

import {
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseFailureSchema,
  JsonRpcBaseResponseSuccessSchema,
} from '../../shared';
import {
  filterInvalidArrayEntries,
  isForwardCompatibleEnumFailure,
} from '../../shared/schemas';
import {
  DAEMON_CONFIG_SYNC_MAX_BATCH_BYTES,
  DAEMON_CONFIG_PULL_STARTUP_WAIT_MS,
} from '../constants';
import { DaemonConfigImportBlockedReason } from '../enums';
import { ConfigItemCategory, DaemonSettingsMethod } from './enums';

/** Join the daemon-owned startup job; never start a second per-session Pull. */
export const DaemonWaitForConfigPullRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSettingsMethod.WAIT_FOR_CONFIG_PULL),
    params: z.object({
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(DAEMON_CONFIG_PULL_STARTUP_WAIT_MS),
    }),
  });
export const DaemonWaitForConfigPullResultSchema = z.object({
  ready: z.boolean(),
});
export const DaemonWaitForConfigPullResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonWaitForConfigPullResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

const itemId = z.string();
const revision = z.string();
const hash = z.string();
const requestItemId = itemId.uuid();
const requestRevision = revision.regex(/^[1-9][0-9]{0,18}$/);
const requestHash = hash.regex(/^[a-f0-9]{64}$/);
const category = z.nativeEnum(ConfigItemCategory);
const sourceTarget = z.object({
  kind: z.literal('source'),
  sourceId: hash,
  supportingFiles: z.array(z.string()),
});
const target = z.discriminatedUnion('kind', [
  sourceTarget,
  z.object({ kind: z.literal('followed'), itemId }),
]);
const follow = z.object({
  itemId,
  category,
  pin: revision.optional(),
  source: sourceTarget.optional(),
});
const previewPurpose = z.enum(['publish', 'resolve']);

const payloadFile = z.object({
  path: z.string(),
  contentBase64: z.string(),
  contentHash: hash,
  byteLength: z.number(),
  isExecutable: z.boolean(),
});

/** Shape-only peer data; request validation and the runtime enforce size and integrity. */
const snapshot = z.object({
  metadata: z.record(z.unknown()),
  files: z.array(payloadFile),
});
const state = z.discriminatedUnion('isDeleted', [
  z.object({ isDeleted: z.literal(true) }),
  z.object({ isDeleted: z.literal(false), snapshot }),
]);
const remote = z.object({ revision, state });
const conflicts = z.array(
  z.object({
    reason: z.string(),
    path: z.string().optional(),
  })
);
const approval = z.object({
  // Legacy requests still parse, but the runtime rejects unscoped publication.
  scopeHash: hash.optional(),
  target,
  itemId,
  expectedRevision: revision.optional(),
  localHash: hash,
  candidateHash: hash,
});
const batchApproval = approval.extend({
  candidate: state,
  baseRevision: revision.optional(),
  remoteHash: hash.optional(),
});
const source = z.object({
  sourceId: hash,
  name: z.string(),
  category,
  filePath: z.string(),
  itemId: itemId.optional(),
  issue: z.literal('duplicate-id').optional().catch(undefined),
  supportingFiles: z.array(z.string()).optional(),
  skipReason: z.string().optional(),
});
const resolutionApproval = z.object({
  // Older reviews still parse, but cannot authorize a scoped local write.
  scopeHash: hash.optional(),
  itemId,
  pin: revision.optional(),
  expectedRevision: revision,
  localHash: hash,
});
/** Older daemons omit the review; clients must refresh rather than assemble an approval. */
const review = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    approval: z.discriminatedUnion('purpose', [
      approval.extend({ purpose: z.literal('publish'), scopeHash: hash }),
      resolutionApproval.extend({ purpose: z.literal('resolve') }),
    ]),
  }),
  z.object({ status: z.literal('blocked') }),
]);
const preview = z.object({
  kind: z.literal('preview'),
  review: review.optional(),
  scopeHash: z.string().optional(),
  purpose: previewPurpose.optional().catch(undefined),
  pin: revision.optional(),
  target,
  itemId,
  category,
  baseRevision: revision.optional(),
  remote: remote.optional(),
  local: state,
  candidate: state.optional(),
  localHash: hash,
  candidateHash: hash.optional(),
  conflicts,
});

const requestSourceTarget = sourceTarget.extend({
  sourceId: requestHash,
  supportingFiles: z.array(z.string().min(1).max(512)).max(256),
});
const requestTarget = z.discriminatedUnion('kind', [
  requestSourceTarget,
  target.options[1].extend({ itemId: requestItemId }),
]);
const requestFollow = follow.extend({
  itemId: requestItemId,
  pin: requestRevision.optional(),
  source: requestSourceTarget.optional(),
});
const requestSnapshot = snapshot
  .extend({
    files: z
      .array(
        payloadFile.extend({
          path: z.string().min(1).max(512),
          contentBase64: z.string().max(1_398_104),
          contentHash: requestHash,
          byteLength: z.number().int().min(0).max(1_048_576),
        })
      )
      .max(256),
  })
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).length <= 3 * 1024 * 1024
  );
const requestState = z.discriminatedUnion('isDeleted', [
  state.options[0],
  state.options[1].extend({ snapshot: requestSnapshot }),
]);
const requestApproval = approval.extend({
  scopeHash: requestHash.optional(),
  target: requestTarget,
  itemId: requestItemId,
  expectedRevision: requestRevision.optional(),
  localHash: requestHash,
  candidateHash: requestHash,
});
const requestBatchApproval = batchApproval.extend({
  ...requestApproval.shape,
  candidate: requestState,
  baseRevision: requestRevision.optional(),
  remoteHash: requestHash.optional(),
});

/**
 * Cloud writes require explicit Publish, Remove, or Restore approval. Follow and resolution
 * change only local state; previews never publish or activate configuration.
 * Omitted preview purpose reviews the head.
 */
export const DaemonConfigItemsActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('availability') }),
  z.object({ action: z.literal('catalog'), cursor: requestItemId.optional() }),
  z.object({
    action: z.literal('preview'),
    target: requestTarget,
    purpose: previewPurpose.optional(),
  }),
  z.object({ action: z.literal('publish'), approval: requestApproval }),
  z.object({
    action: z.literal('publication-preview'),
    cursor: requestHash.optional(),
  }),
  z.object({
    action: z.literal('publish-batch'),
    approvals: z
      .array(requestBatchApproval)
      .min(1)
      .max(100)
      .refine(
        (value) =>
          new TextEncoder().encode(JSON.stringify(value)).length <=
          DAEMON_CONFIG_SYNC_MAX_BATCH_BYTES
      ),
  }),
  z.object({
    action: z.literal('follow'),
    item: requestFollow,
    enabled: z.boolean(),
  }),
  z.object({ action: z.literal('pull') }),
  z.object({
    action: z.literal('history'),
    itemId: requestItemId,
    beforeRevision: requestRevision.optional(),
  }),
  z.object({
    action: z.literal('revision'),
    itemId: requestItemId,
    revision: requestRevision,
  }),
  z.object({
    action: z.literal('restore'),
    scopeHash: requestHash.optional(),
    itemId: requestItemId,
    expectedRevision: requestRevision,
    sourceRevision: requestRevision,
    snapshotHash: requestHash,
  }),
  z.object({
    action: z.literal('remove'),
    scopeHash: requestHash.optional(),
    itemId: requestItemId,
    expectedRevision: requestRevision,
    snapshotHash: requestHash,
  }),
  z.object({
    action: z.literal('resolve'),
    scopeHash: requestHash.optional(),
    itemId: requestItemId,
    pin: requestRevision.optional(),
    expectedRevision: requestRevision,
    localHash: requestHash,
    resolution: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('local') }),
      z.object({ kind: z.literal('remote') }),
      z.object({ kind: z.literal('edited'), snapshot: requestState }),
    ]),
  }),
  z.object({
    action: z.literal('identity'),
    sourceId: requestHash,
    expectedItemId: requestItemId.optional(),
    itemId: requestItemId.optional(),
    previousPath: z.string().min(1).max(512).optional(),
  }),
]);

/** User-only sync. Retain the project wire value so handlers can reject old requests explicitly. */
export const DaemonConfigItemsRequestParamsSchema = z.object({
  cwd: z.string().min(1).max(4096),
  level: z.enum(['user', 'project']),
  operation: DaemonConfigItemsActionSchema,
});

export const DaemonConfigItemsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonSettingsMethod.CONFIG_ITEMS),
  params: DaemonConfigItemsRequestParamsSchema,
});

const item = z.object({
  itemId,
  category,
  revision,
  metadata: z.record(z.unknown()),
  isDeleted: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const historyEntry = z.object({
  revision,
  metadata: z.record(z.unknown()),
  isDeleted: z.boolean(),
  createdAt: z.string(),
  createdBy: z.string(),
  createdByPrincipalKind: z.string(),
});
const syncInput = z.object({
  itemId,
  category,
  base: remote.optional(),
  local: state,
});
const legacyPublishResult = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('synchronized'),
    revision,
    state,
    needsLocalUpdate: z.boolean(),
  }),
  z.object({
    kind: z.literal('conflict'),
    conflicts,
    input: syncInput,
    remote: remote.optional(),
  }),
  z.object({
    kind: z.literal('retry'),
    input: syncInput,
    remote: remote.optional(),
  }),
]);

/** Read legacy outcomes without retaining engine inputs in the public SDK type. Never resend an uncertain write. */
const publishResult = z.preprocess(
  (value, ctx) => {
    const legacy = legacyPublishResult.safeParse(value);
    if (!legacy.success) {
      if (!isForwardCompatibleEnumFailure(legacy.error))
        for (const issue of legacy.error.issues) ctx.addIssue(issue);
      return value;
    }
    switch (legacy.data.kind) {
      case 'synchronized':
        return {
          kind: 'published',
          revision: legacy.data.revision,
          localUpdateAvailable: legacy.data.needsLocalUpdate,
        };
      case 'conflict':
        return { kind: 'review-required', conflicts: legacy.data.conflicts };
      case 'retry':
        return { kind: 'unconfirmed', recovery: 'refresh-history' };
      default: {
        const exhaustive: never = legacy.data;
        return exhaustive;
      }
    }
  },
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('published'),
      revision,
      localUpdateAvailable: z.boolean(),
      localRecovery: z.enum(['refresh-review']).optional().catch(undefined),
    }),
    z.object({ kind: z.literal('review-required'), conflicts }),
    z.object({
      kind: z.literal('unconfirmed'),
      recovery: z.literal('refresh-history'),
    }),
  ])
);

/** Content for local review plus bounded operation outcomes, not an upload or activation capability. */
const configItemsResult = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('unsupported') }),
  z.object({ kind: z.literal('availability'), available: z.boolean() }),
  z.object({
    kind: z.literal('catalog'),
    items: filterInvalidArrayEntries(item),
    nextCursor: itemId.optional(),
    follows: filterInvalidArrayEntries(follow),
    local: filterInvalidArrayEntries(source),
    working: z
      .array(z.object({ itemId, directory: z.string(), revision }))
      .optional(),
  }),
  preview,
  z.object({
    kind: z.literal('publication-preview'),
    entries: filterInvalidArrayEntries(
      z.object({
        source,
        status: z.enum(['new', 'changed', 'unchanged', 'conflict', 'skipped']),
        preview: z.preprocess((value) => {
          const parsed = preview.safeParse(value);
          return !parsed.success && isForwardCompatibleEnumFailure(parsed.error)
            ? undefined
            : value;
        }, preview.optional()),
        approval: batchApproval.optional(),
        message: z.string().optional(),
      })
    ),
    nextCursor: hash.optional(),
  }),
  z.object({
    kind: z.literal('publication-results'),
    results: filterInvalidArrayEntries(
      z.object({
        itemId,
        status: z.enum(['published', 'unchanged', 'conflict', 'failed']),
        message: z.string(),
      })
    ),
  }),
  z.object({ kind: z.literal('published'), result: publishResult }),
  z.object({
    kind: z.literal('pulled'),
    items: filterInvalidArrayEntries(
      z.object({
        itemId,
        status: z.enum([
          'updated',
          'unchanged',
          'unpublished',
          'conflict',
          'unavailable',
          'blocked',
        ]),
        conflicts: conflicts.optional(),
        message: z.string().optional(),
        reason: z
          .nativeEnum(DaemonConfigImportBlockedReason)
          .optional()
          .catch(undefined),
        destinationPath: z.string().optional(),
      })
    ),
  }),
  z.object({
    kind: z.literal('history'),
    revisions: z.array(historyEntry),
    nextCursor: revision.optional(),
  }),
  z.object({
    kind: z.literal('revision'),
    item,
    remote,
    snapshotHash: hash,
    scopeHash: hash.optional(),
  }),
  z.object({
    kind: z.literal('changed'),
    revision: revision.optional(),
    itemId: itemId.optional(),
  }),
]);

/** Unknown peer variants are unavailable, never a successful mutation or reviewed preview. */
export const DaemonConfigItemsResultSchema = z.preprocess((value) => {
  const result = configItemsResult.safeParse(value);
  if (result.success) return value;
  const issue = result.error.issues[0];
  // Only a future recovery string is unavailable; other literal/type failures stay invalid.
  const unknownRecovery =
    result.error.issues.length === 1 &&
    issue !== undefined &&
    issue.code === 'invalid_literal' &&
    issue.path.length === 2 &&
    issue.path[0] === 'result' &&
    issue.path[1] === 'recovery' &&
    issue.expected === 'refresh-history' &&
    typeof issue.received === 'string';
  return isForwardCompatibleEnumFailure(result.error) || unknownRecovery
    ? { kind: 'unsupported' }
    : value;
}, configItemsResult);

/** Enroll the complete response, including reviewed bytes, in protocol compatibility checks. */
export const DaemonConfigItemsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonConfigItemsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);
