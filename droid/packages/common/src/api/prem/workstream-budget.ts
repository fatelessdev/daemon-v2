import { z } from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import { WORKSTREAM_ID_PATTERN } from '../../llm/constants';
import {
  WORKSTREAM_BUDGET_MAX_FSC,
  WORKSTREAM_BUDGET_MIN_FSC,
} from './constants';
import { WorkstreamBudgetState, WorkstreamLimitPeriod } from './enums';

/** A workstream is named by its orchestrator's session id. */
export const WorkstreamIdSchema = z.string().regex(WORKSTREAM_ID_PATTERN);

export const WorkstreamBudgetParamsSchema = z.object({
  workstreamId: WorkstreamIdSchema,
});

const BELOW_MINIMUM_MESSAGE = `A workstream limit must be at least ${WORKSTREAM_BUDGET_MIN_FSC.toLocaleString('en-US')} FSC.`;

/** `null` removes the limit. */
export const SetWorkstreamBudgetRequestSchema = z.object({
  limitFsc: z
    .number()
    .finite()
    .int()
    .min(WORKSTREAM_BUDGET_MIN_FSC, { message: BELOW_MINIMUM_MESSAGE })
    .max(WORKSTREAM_BUDGET_MAX_FSC)
    .nullable(),
  /** The usage the limit bounds; the current one when absent, monthly for a new limit. */
  period: z.nativeEnum(WorkstreamLimitPeriod).optional(),
});

/**
 * A workstream's FSC limit and its usage in the limit's period (all time
 * without a limit). Usage counts every managed call attributed to the
 * workstream except BYOK, and trails admission by a few seconds plus calls
 * still in flight.
 */
export const WorkstreamBudgetSchema = wireRole(
  z.object({
    workstreamId: z.string(),
    /** `null` means the workstream has no limit. */
    limitFsc: z.number().nullable(),
    /**
     * What the limit bounds: the organization's billing month, the week
     * from Monday 00:00 UTC, or all time. Absent without a limit or for a
     * period this client doesn't know; the limit then reads without one.
     */
    period: z.nativeEnum(WorkstreamLimitPeriod).optional().catch(undefined),
    /** When the period's usage starts over, in epoch ms; absent when it never does. */
    periodResetsAt: z.number().optional(),
    /**
     * An Owner or Manager set the limit, so only Owners and Managers may
     * change it, whatever the organization's restriction. Absent without a
     * limit.
     */
    setByManager: z.boolean().optional(),
    usedFsc: z.number(),
    /** `reached` exactly when `limitFsc` is set and `usedFsc >= limitFsc`. */
    state: z
      .nativeEnum(WorkstreamBudgetState)
      .catch(WorkstreamBudgetState.Active),
    /**
     * Whether the caller may change the limit: false for anyone but an Owner
     * or Manager while the organization restricts changes to them, or when
     * one of them set the limit.
     */
    canEdit: z.boolean(),
    /**
     * Whether the organization has workstream limits, which are part of
     * Enterprise Controls: an Enterprise organization, customer-hosted Prem,
     * or one with stored Enterprise Controls settings. Without them the
     * workstream has no limit, `canEdit` is false, and clients show none.
     */
    limitsAvailable: z.boolean(),
  }),
  'read'
);
