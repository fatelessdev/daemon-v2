export const PENDING_SETTINGS_STORE_SESSION_ID = '__pending__';

export const DEFAULT_SETTINGS_STORE_SESSION_ID = '__defaults__';

export const PROCESSED_REQUEST_ID_CACHE_LIMIT = 500;

/**
 * The request fields a queued message keeps as submitted, beside its content
 * and placement: when a load finds the worker no longer holds the message,
 * the client sends it again from its entry, with these.
 */
export const QUEUED_REQUEST_FIELD_NAMES = [
  'activeFile',
  'docCommentThread',
  'replyTo',
  'userMessageSource',
] as const;
