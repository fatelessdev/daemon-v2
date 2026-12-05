import { z } from 'zod';

import { DaemonSessionNotFoundReason } from '@factory/droid-sdk-core/protocol/daemon';
import { InvalidCwdReason } from '@factory/droid-sdk-core/protocol/shared';

/**
 * The error data of a shared-session connection's refusal of a method
 * missing from its allowlist.
 */
export const SharedSessionMethodRefusalDataSchema = z.object({
  method: z.string(),
});

/**
 * `data` of a daemon INVALID_PARAMS error for a session folder that no longer
 * exists.
 */
export const MissingSessionCwdDataSchema = z.object({
  cwd: z.string().min(1),
  reason: z.literal(InvalidCwdReason.NotFound),
});

/** `data` of a daemon ENTITY_NOT_FOUND error that says why it lacks the session. */
export const SessionNotFoundDataSchema = z.object({
  reason: z.nativeEnum(DaemonSessionNotFoundReason),
});
