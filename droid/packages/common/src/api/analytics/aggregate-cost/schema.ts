import { z } from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

const AggregateCostProjectTicketSchema = z.object({
  key: z.string(),
  title: z.string().nullable(),
  url: z.string().nullable(),
  status: z.string().nullable(),
  status_category: z.string().nullable(),
  sessions: z.number(),
  fsc: z.number(),
});

export const AggregateCostAttributionProjectsRowSchema = wireRole(
  z.object({
    project_id: z.string(),
    Project: z.string().nullable(),
    project_url: z.string().nullable(),
    Tickets: z.number(),
    PRs: z.number().nullable(),
    Sessions: z.number(),
    FSC: z.number(),
    status_group: z.string(),
    /** Distinct canonical non-null user IDs, before the avatar cap or lookup. */
    contributor_count: z.number().int().nonnegative(),
    ticket_breakdown: z.array(AggregateCostProjectTicketSchema),
  }),
  'read'
);

const AggregateCostPrDetailSchema = z.object({
  key: z.string(),
  title: z.string().nullable(),
  state: z.string().nullable(),
  url: z.string().nullable(),
});

export const AggregateCostAttributionTicketsRowSchema = wireRole(
  z.object({
    Ticket: z.string(),
    Title: z.string().nullable(),
    Project: z.string().nullable(),
    Sessions: z.number(),
    PRs: z.number().nullable(),
    FSC: z.number(),
    ticket_url: z.string().nullable(),
    status: z.string().nullable(),
    status_group: z.string().nullable(),
    pr_details: z.array(AggregateCostPrDetailSchema),
  }),
  'read'
);
