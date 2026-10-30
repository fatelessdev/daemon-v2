import { z } from 'zod';

import { ACTIVE_NOTIFICATION_SURFACES, EMAIL_DELAY_MINUTES } from './constants';
import { NotificationCategory, NotificationSurface } from './enums';

// ---------------------------------------------------------------------------
// Stored shape, read by every version that loads a preferences document
// (`docs/api-compatibility.md`). Unknown object keys pass through, record
// keys stay open strings, and value sets stay open (`delayMinutes` is any
// number here), because the save path merges into the parsed document and
// writes the whole thing back: anything stripped or rejected here would be
// erased from a document a newer version wrote. Closed enums and other write
// policy live on the request schemas below.
// ---------------------------------------------------------------------------

/** Sparse: a key is present only when the user changed it from the default. */
export const NotificationCategoryPreferenceSchema = z
  .object({
    enabled: z.boolean().optional(),
    delayMinutes: z.number().optional(),
  })
  .passthrough();

export const NotificationSurfacePreferencesSchema = z
  .object({
    enabled: z.boolean().optional(),
    categories: z
      .record(z.string(), NotificationCategoryPreferenceSchema)
      .optional(),
  })
  .passthrough();

/** Stored shape; defaults are not written, so an untouched user has `{ surfaces: {} }`. */
export const NotificationPreferencesSchema = z
  .object({
    surfaces: z.record(z.string(), NotificationSurfacePreferencesSchema),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Request shape, read by the server. Unknown keys are stripped rather than
// rejected so a newer client's extra optional field does not turn into a
// 400; the closed enum keys and value sets are write policy, rejecting a
// patch that names a surface, category, or delay this server could store but
// never interpret.
// ---------------------------------------------------------------------------

/** A listed delay; the type-guard refinement narrows the output to the option set. */
export const EmailDelayMinutesSchema = z
  .number()
  .refine(
    (minutes): minutes is (typeof EMAIL_DELAY_MINUTES)[number] =>
      EMAIL_DELAY_MINUTES.some((option) => option === minutes),
    { message: 'Delay is not one of the offered options' }
  );

const NotificationCategoryPreferencePatchSchema = z.object({
  enabled: z.boolean().nullable().optional(),
  delayMinutes: EmailDelayMinutesSchema.nullable().optional(),
});

const NotificationSurfacePreferencesPatchSchema = z.object({
  enabled: z.boolean().nullable().optional(),
  categories: z
    .record(
      z.nativeEnum(NotificationCategory),
      NotificationCategoryPreferencePatchSchema
    )
    .optional(),
});

/**
 * A merge: only the keys present change, and `null` resets a key to its
 * default. Reserved surfaces parse as valid enum members but have no adapter,
 * so they are rejected here rather than stored and silently ignored. Delay
 * is an email concept (when to send after the item occurred), so a delay
 * under any other surface is rejected rather than stored as dead data. The
 * desktop surface is one switch: its notifications follow the inbox
 * categories, so a per-category desktop patch is rejected the same way.
 */
export const UpdateNotificationPreferencesRequestSchema = z.object({
  surfaces: z
    .record(
      z.nativeEnum(NotificationSurface),
      NotificationSurfacePreferencesPatchSchema
    )
    .superRefine((surfaces, ctx) => {
      for (const [surface, patch] of Object.entries(surfaces)) {
        if (!ACTIVE_NOTIFICATION_SURFACES.some((s) => s === surface)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [surface],
            message: `Notification surface "${surface}" is not available yet`,
          });
          continue;
        }
        if (surface === NotificationSurface.Email) {
          continue;
        }
        for (const [category, categoryPatch] of Object.entries(
          patch.categories ?? {}
        )) {
          if (surface === NotificationSurface.Desktop) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [surface, 'categories', category],
              message: 'Desktop notifications follow the inbox categories',
            });
            continue;
          }
          if (categoryPatch.delayMinutes !== undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [surface, 'categories', category, 'delayMinutes'],
              message: 'Delay applies to the email surface only',
            });
          }
        }
      }
    }),
});

/** Outcome of one inbox email dispatch pass; the cron route's response body. */
export const InboxEmailDispatchSummarySchema = z
  .object({
    liveRun: z.boolean(),
    scanned: z.number().int().min(0),
    sent: z.number().int().min(0),
    suppressed: z.number().int().min(0),
    failed: z.number().int().min(0),
    deferred: z.number().int().min(0),
    skipped: z.number().int().min(0),
    dryRun: z.number().int().min(0),
    /** True when the pass stopped on its time budget with recipients unscanned. */
    truncated: z.boolean(),
  })
  .strict();
