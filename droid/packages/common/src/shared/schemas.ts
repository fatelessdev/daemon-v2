import { z } from 'zod';

import { MainThreadPhase } from '@factory/droid-sdk-core/main-thread-phases';

import { LOWERCASE_UUID_PATTERN } from './constants.ts';
import { AppErrorAction, FactoryTelemetryConsent } from './enums.ts';

/**
 * Error Desktop main sends on `APP_ERROR_CHANNEL`. The preload validates it
 * before buffering it for the renderer's toast listener.
 */
export const AppErrorPayloadSchema = z.object({
  error: z.string(),
  action: z.nativeEnum(AppErrorAction).optional(),
});

/** Telemetry consent Desktop main sends on `telemetry:consentChanged`. */
export const FactoryTelemetryConsentSchema = z.nativeEnum(
  FactoryTelemetryConsent
);

/**
 * A UUID in its canonical lowercase form, for IDs that are compared or
 * turned into storage keys as exact strings.
 */
export const LowercaseUuidSchema = z.string().regex(LOWERCASE_UUID_PATTERN);

/** A lowercase hex SHA-256 digest. */
export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** A JWT NumericDate (RFC 7519): whole seconds since the Unix epoch. */
export const NumericDateSchema = z.number().int().nonnegative().safe();

/** A phone number in international E.164 form, such as +14155550100. */
export const PhoneNumberSchema = z.string().regex(/^\+[1-9]\d{1,14}$/);

/**
 * One Firestore document ID: `/` would split it into a path, and Firestore
 * rejects `.` and `..` as document IDs.
 */
export const SingleDocumentIdSchema = z
  .string()
  .min(1)
  .refine(
    (id) => !id.includes('/') && id !== '.' && id !== '..',
    'Must be a single document identifier'
  );

/**
 * Canonical HTTP deployment origin with an optional path prefix.
 * Trailing slashes are stripped so route paths can be appended without
 * producing double slashes.
 */
export const HttpBaseHostSchema = z
  .string()
  .trim()
  .transform((value, context) => {
    if (!URL.canParse(value)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Must be a valid URL',
      });
      return z.NEVER;
    }

    const url = new URL(value);
    const isValid =
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !value.includes('?') &&
      !value.includes('#');
    if (!isValid) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Must be an HTTP(S) host without credentials, a query, or a fragment',
      });
      return z.NEVER;
    }

    return value.replace(/\/+$/, '');
  });

const nonNegativeMs = z.number().finite().nonnegative();
const countSchema = z.number().int().nonnegative();

const MainThreadPhaseTotalsSchema = z.object({
  count: countSchema,
  totalMs: nonNegativeMs,
});

/**
 * A renderer main thread as the page itself accounts for it, read at one
 * instant: exclusive time per `MainThreadPhase`, the long animation frames
 * the browser reported, and the recorder's own cost, every one a running
 * total since the document loaded; plus the session load at the reading.
 * The desktop preload attaches it to main's process sample request, and main
 * differences the readings it accepted, so the discarded ones in between
 * cannot shorten an interval; see `initProcessMemoryTelemetry`.
 */
export const RendererMainThreadReadingSchema = z.object({
  /** When the page read its totals, on its `performance.now()` clock. */
  atMs: nonNegativeMs,
  phases: z.object({
    [MainThreadPhase.DaemonFrameDecode]: MainThreadPhaseTotalsSchema,
    [MainThreadPhase.DaemonFrameApply]: MainThreadPhaseTotalsSchema,
    [MainThreadPhase.SessionCatalogSync]: MainThreadPhaseTotalsSchema,
    [MainThreadPhase.FrameFollowup]: MainThreadPhaseTotalsSchema,
    [MainThreadPhase.SchedulerTask]: MainThreadPhaseTotalsSchema,
    [MainThreadPhase.TimerTask]: MainThreadPhaseTotalsSchema,
    [MainThreadPhase.AnimationFrame]: MainThreadPhaseTotalsSchema,
  } satisfies Record<MainThreadPhase, typeof MainThreadPhaseTotalsSchema>),
  recorderCalls: countSchema,
  recorderOverheadMs: nonNegativeMs,
  mismatchedEnds: countSchema,
  /** Phases open at the reading. */
  openDepth: countSchema,
  /** Long Animation Frames API entries (frames of 50 ms or more) so far. */
  longAnimationFrames: z.object({
    count: countSchema,
    totalDurationMs: nonNegativeMs,
    totalBlockingMs: nonNegativeMs,
  }),
  load: z.object({
    openedSessions: countSchema,
    workingSessions: countSchema,
    subagentSessions: countSchema,
    catalogSessions: countSchema,
    /** The session tiles on screen, in reading order; one for a single routed session. */
    visibleSessionIds: z.array(z.string()),
  }),
});
