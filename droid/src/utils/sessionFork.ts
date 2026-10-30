import { SESSION_PLACEHOLDER_TITLE } from '@factory/common/session';

import { getI18n } from '@/i18n';
import { getSessionService } from '@/services/SessionService';

export function formatForkSessionTitle(title?: string | null): string {
  return title?.trim() || getI18n().t('common:appMessages.sessionFallback');
}

/**
 * Whether the fork requester supplied a title of their own, as opposed to one
 * derived from the source session.
 */
export function hasExplicitForkTitle(
  requestTitle?: string | null
): requestTitle is string {
  return Boolean(requestTitle?.trim());
}

export function resolveForkSessionTitle(params: {
  requestTitle?: string | null;
  currentTitle?: string | null;
  fallbackTitle?: string | null;
}): string {
  if (hasExplicitForkTitle(params.requestTitle)) {
    return params.requestTitle;
  }

  const currentTitle = params.currentTitle?.trim() ?? '';
  const localizedPlaceholder = getI18n().t('common:appMessages.newSession');
  const shouldUseFallback =
    currentTitle.length === 0 ||
    currentTitle === SESSION_PLACEHOLDER_TITLE ||
    currentTitle === localizedPlaceholder;
  const sourceTitle = shouldUseFallback
    ? (params.fallbackTitle ?? currentTitle)
    : currentTitle;

  return formatForkSessionTitle(sourceTitle);
}

export function getForkSessionTitle(sourceSessionId: string): string {
  const sessionService = getSessionService();
  const originalTitle = sessionService.getSessionTitle(sourceSessionId);
  return resolveForkSessionTitle({ currentTitle: originalTitle });
}
