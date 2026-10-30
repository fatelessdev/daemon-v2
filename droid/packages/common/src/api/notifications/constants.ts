import { NotificationSurface } from './enums';

export const NOTIFICATION_PREFERENCES_SCHEMA_VERSION = 1;

/**
 * Surfaces with a delivery adapter; a write naming any other surface is
 * rejected. Desktop's adapter is the desktop app itself, which reads these
 * preferences to decide which polled inbox items become native notifications.
 */
export const ACTIVE_NOTIFICATION_SURFACES: readonly NotificationSurface[] = [
  NotificationSurface.Inbox,
  NotificationSurface.Email,
  NotificationSurface.Desktop,
];

/**
 * How long an item may still need the user before it is emailed. A fixed
 * list rather than free input: it fits a select, keeps the test matrix
 * bounded, and every value is meaningful against per-minute dispatch.
 * `EmailDelayMinutesSchema` is the one check against this list; the
 * preference resolver and the settings select go through it too.
 */
export const EMAIL_DELAY_MINUTES = [0, 2, 5, 15, 30, 60] as const;

export const NOTIFICATION_PREFERENCES_PATH =
  '/api/user/notification-preferences';
