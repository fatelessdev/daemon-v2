import { z } from 'zod';

import { OrgKeyRolePermission } from '../../../factoryApiKeys/enums';
import { AgentHubCommandOutcome, OrgKeyCommandOperation } from './enums';

/** Global validates the public headers; this bounds what reaches the audit row. */
const AgentHubCommandAuditFieldsSchema = z.object({
  operation: z.nativeEnum(OrgKeyCommandOperation),
  permission: z.nativeEnum(OrgKeyRolePermission),
  /** SHA-256 of the Idempotency-Key; the key itself never reaches Prem. */
  idempotencyKeyHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** The pending prompt an answer targets. */
  requestId: z.string().min(1).max(256).optional(),
  /** The ID a send delivers its message under. */
  messageId: z.string().uuid().optional(),
  /** A caller-asserted label, never an authenticated identity. */
  hubUserId: z.string().min(1).max(256).optional(),
});

function requireOperationTarget(
  value: z.infer<typeof AgentHubCommandAuditFieldsSchema>,
  context: z.RefinementCtx
): void {
  const missing =
    value.operation === OrgKeyCommandOperation.MessageSend
      ? value.messageId === undefined && 'messageId'
      : value.requestId === undefined && 'requestId';
  if (missing)
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [missing],
      message: `${value.operation} commands require ${missing}.`,
    });
}

export const AgentHubCommandStartRequestSchema =
  AgentHubCommandAuditFieldsSchema.superRefine(requireOperationTarget);

export const AgentHubCommandOutcomeRequestSchema =
  AgentHubCommandAuditFieldsSchema.extend({
    /** The `attempted` audit row this outcome follows. */
    attemptEventId: z.string().uuid(),
    state: z.enum([
      AgentHubCommandOutcome.Applied,
      AgentHubCommandOutcome.Rejected,
      AgentHubCommandOutcome.Failed,
      AgentHubCommandOutcome.OutcomeUnknown,
    ]),
    /** Content-free: no message text, answers or tool inputs. */
    result: z.object({
      status: z.number().int().min(100).max(599),
      errorCode: z.string().min(1).max(128).optional(),
      selectedOption: z.string().min(1).max(128).optional(),
      /** The answered permission prompt's distinct confirmation types, comma-separated. */
      confirmationType: z
        .string()
        .min(1)
        .max(512)
        .regex(/^[a-z0-9_-]+(,[a-z0-9_-]+)*$/)
        .optional(),
    }),
  }).superRefine(requireOperationTarget);
