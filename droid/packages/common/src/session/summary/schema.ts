import { z } from 'zod';

import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { HostIdSchema } from '@factory/droid-sdk-core/protocol/host';

import { SessionTitleAutoStage } from './enums';

const LEGACY_SESSION_TITLE_FIELD = 'sessionTitle';

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function getLegacySessionTitle(value: Record<string, unknown>): string | null {
  const legacyTitle = value[LEGACY_SESSION_TITLE_FIELD];
  return typeof legacyTitle === 'string' && legacyTitle.trim().length > 0
    ? legacyTitle
    : null;
}

function hasLegacySessionTitle(value: unknown): boolean {
  return (
    isObjectRecord(value) &&
    Object.prototype.hasOwnProperty.call(value, LEGACY_SESSION_TITLE_FIELD)
  );
}

function normalizeSessionSummaryEventInput(value: unknown): unknown {
  if (!isObjectRecord(value)) {
    return value;
  }

  if (!hasLegacySessionTitle(value)) {
    return value;
  }

  const legacyTitle = getLegacySessionTitle(value);
  const { [LEGACY_SESSION_TITLE_FIELD]: _legacySessionTitle, ...rest } = value;
  return legacyTitle ? { ...rest, title: legacyTitle } : rest;
}

/**
 * Schema for the first line (session_start event) of a session .jsonl file.
 * This is the canonical definition of the session summary format on disk.
 */
export const SessionSummaryEventSchema = z.preprocess(
  normalizeSessionSummaryEventInput,
  z
    .object({
      type: z.literal('session_start'),
      id: z.string(),
      title: z.string(),
      isSessionTitleManuallySet: z.boolean().optional(),
      /** When a person last set `title` (epoch ms), to order renames across surfaces. */
      sessionTitleUpdatedAt: z.number().optional(),
      sessionTitleAutoStage: z.nativeEnum(SessionTitleAutoStage).optional(),
      // Loading the session must not retry its first-message title: the one
      // load retry already started, or a non-interactive run created it.
      isSessionTitleLoadRetryDisabled: z.boolean().optional(),
      owner: z.string(),
      organizationId: z.string().min(1).optional(),
      parent: z.string().nullable().optional(),
      version: z.number().optional(),
      cwd: z.string().optional(),
      lastCwd: z.string().optional(),
      decompSessionType: z.nativeEnum(DecompSessionType).optional(),
      decompMissionId: z.string().optional(),
      callingSessionId: z.string().optional(),
      callingToolUseId: z.string().optional(),
      // Last message shared with the parent session. `null` means the fork
      // diverged before the parent's first message; absent predates this field.
      forkedAtMessageId: z.string().nullable().optional(),
      // Durable execution-store identity for this local session file.
      hostId: HostIdSchema.optional(),
    })
    .passthrough()
);

export type SessionSummaryEvent = z.infer<typeof SessionSummaryEventSchema>;
