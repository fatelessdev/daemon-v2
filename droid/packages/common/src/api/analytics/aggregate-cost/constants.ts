import { z } from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import {
  AggregateCostAttributionProjectsRowSchema,
  AggregateCostAttributionTicketsRowSchema,
} from './schema';

/** Wire contracts only; query execution remains in the existing cost registry. */
export const AggregateCostFscRowSchemas = {
  attribution_projects: AggregateCostAttributionProjectsRowSchema,
  attribution_tickets: AggregateCostAttributionTicketsRowSchema,
};

export const AggregateCostFscQueryKeySchema = wireRole(
  z.object(AggregateCostFscRowSchemas).keyof(),
  'write'
);
