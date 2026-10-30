import { Box, Text } from 'ink';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { fetch as factoryFetch } from '@factory/droid-core/api/fetch';
import { logException } from '@factory/logging';
import {
  clearUserCache,
  forceRefreshWorkOSToken,
  getRegion,
  getAuthedUser,
  getCustomerPremAuthSnapshot,
  setActiveOrganizationId,
} from '@factory/runtime/auth';

import { getFactoryApiConfig } from '@/api/config';
import { COLORS } from '@/components/chat/themedColors';
import { getWindowedListSlice } from '@/components/common/getWindowedListSlice';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import type {
  ActiveOrganizationOption,
  ActiveOrganizationOptionsResult,
} from '@/components/types';
import { getRuntimeAuthConfig } from '@/environment';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMountEffect } from '@/hooks/useMountEffect';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import { assertAuthChangesAllowed } from '@/services/auth/deployment';
import { rotateTuiDaemonAuthenticationContext } from '@/services/daemon/TuiDaemonAdapter';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

type CurrentOrganization = {
  id: string;
  name: string;
};

type CurrentUserResponse = {
  organization: CurrentOrganization | null;
  rootOrganization?: CurrentOrganization | null;
  subOrganizationMemberships?: CurrentOrganization[];
};

function sanitizeOrganizationName(name: string): string {
  return sanitizeTerminalDisplayText(name, { stripSgr: true });
}

export async function fetchActiveOrganizationOptions(): Promise<ActiveOrganizationOptionsResult> {
  const config = getRuntimeAuthConfig();
  if (config.deployment?.kind === 'customer-prem') {
    if (!config.airgapEnabled && config.apiKey?.trim()) {
      const orgId = (await getAuthedUser(config))?.orgId;
      return {
        activeOrganizationId: orgId ?? null,
        activeOrganizationName: orgId ? sanitizeOrganizationName(orgId) : null,
        options: orgId
          ? [{ id: orgId, name: sanitizeOrganizationName(orgId), kind: 'sub' }]
          : [],
      };
    }
    const snapshot = await getCustomerPremAuthSnapshot(config);
    return {
      activeOrganizationId: snapshot?.activeOrganizationId ?? null,
      activeOrganizationName: snapshot?.activeOrganizationId ?? null,
      options: (snapshot?.identity.organizationGrants ?? []).map((grant) => ({
        id: grant.organizationId,
        name: sanitizeOrganizationName(grant.organizationId),
        kind: 'sub',
      })),
    };
  }
  let response: Response;
  try {
    // Normal path: send the active-org header (X-Factory-Org-Id) so the backend
    // resolves /me against the user's currently-selected org and highlights it
    // as active in the returned list.
    response = await factoryFetch(
      '/api/app/auth/me',
      { method: 'GET' },
      getFactoryApiConfig()
    );
  } catch (err) {
    // The org list comes from /api/app/auth/me, but that endpoint does not just
    // *list* orgs — it also resolves and *validates* the active org we send in
    // the X-Factory-Org-Id header. It loads that org and checks the caller's
    // profile status for it, and throws 403 if the caller can no longer access
    // it. So if a user loses access to their currently-selected org (e.g. an
    // admin removes them from it) while their stored/token state still points at
    // that org, the entire /me call fails. That would hide the org picker
    // altogether and strand the user on a dead org with no way to switch away.
    //
    // Retry once WITHOUT the active-org header. With no header the backend falls
    // back to the first org the user *can* access (allowMissingActiveOrgId on
    // /me), so it returns the full membership list and the picker stays
    // reachable — letting the user select a different, valid org. We only do
    // this on failure so the normal path keeps highlighting the real active org.
    logException(
      err,
      'Loading organizations with the active-org header failed; retrying without it'
    );
    response = await factoryFetch(
      '/api/app/auth/me',
      { method: 'GET' },
      getFactoryApiConfig({ omitActiveOrganization: true })
    );
  }

  const currentUser = (await response.json()) as CurrentUserResponse;
  const optionsById = new Map<string, ActiveOrganizationOption>();

  for (const organization of currentUser.subOrganizationMemberships ?? []) {
    optionsById.set(organization.id, {
      id: organization.id,
      name: sanitizeOrganizationName(organization.name),
      kind: 'sub',
    });
  }

  const options = Array.from(optionsById.values());
  const activeOrganizationId = currentUser.organization?.id ?? null;
  const activeOrganizationName =
    options.find((option) => option.id === activeOrganizationId)?.name ??
    (currentUser.organization?.name
      ? sanitizeOrganizationName(currentUser.organization.name)
      : null) ??
    null;

  return { activeOrganizationId, activeOrganizationName, options };
}

type ActiveOrganizationSelectorProps = {
  onCancel: () => void;
  onSelectComplete: (option: ActiveOrganizationOption) => Promise<void> | void;
};

export function ActiveOrganizationSelector({
  onCancel,
  onSelectComplete,
}: ActiveOrganizationSelectorProps) {
  const { t } = useTranslation();
  const canRefresh =
    getRuntimeAuthConfig().deployment?.kind !== 'customer-prem';
  const [result, setResult] = useState<ActiveOrganizationOptionsResult | null>(
    null
  );
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);

  useMountEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const nextResult = await fetchActiveOrganizationOptions();
        if (!cancelled) {
          setResult(nextResult);
        }
      } catch (err) {
        logException(err, 'Failed to load active organization options');
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  });

  // The org list is derived server-side from the WorkOS JWT `roles` claim,
  // which freezes memberships at token issuance. Force-refresh the token first
  // so an org the user was just added to appears without logging out and in,
  // then reload the list.
  const handleRefresh = () => {
    if (isSaving || isRefreshing) {
      return;
    }
    setIsRefreshing(true);
    setError(null);
    void (async () => {
      try {
        // forceRefreshWorkOSToken swallows refresh failures (returns false), so
        // the reload below still runs; only a storage-level error rejects here.
        const config = getRuntimeAuthConfig();
        if (config.deployment?.kind !== 'customer-prem') {
          await forceRefreshWorkOSToken(config);
        }
        setResult(await fetchActiveOrganizationOptions());
      } catch (err) {
        logException(err, 'Failed to refresh active organization options');
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setIsRefreshing(false);
      }
    })();
  };

  const options = result?.options ?? [];
  const runtimeAuthConfig = getRuntimeAuthConfig();
  const initialIndex = Math.max(
    0,
    options.findIndex((option) => option.id === result?.activeOrganizationId)
  );

  useKeypressHandler(
    (event) => {
      if (isKey(event, NamedKey.Escape)) {
        onCancel();
      }
    },
    { isActive: !result }
  );

  const { selectedIndex } = useMenuListSelection({
    rows: options,
    rowKey: (option) => option.id,
    anchorKey: options[initialIndex]?.id ?? null,
    wrapAround: true,
    isActive: Boolean(result) && !isSaving && !isRefreshing,
    onAdditionalKey: (event) => {
      const char = plainChar(event);
      if (!canRefresh || (char !== 'r' && char !== 'R')) return false;
      handleRefresh();
      return true;
    },
    onSelect: (option) => {
      if (option.id === result?.activeOrganizationId) {
        onCancel();
        return;
      }
      setIsSaving(true);
      void Promise.resolve()
        .then(() => {
          if (runtimeAuthConfig.deployment?.kind === 'customer-prem') {
            assertAuthChangesAllowed();
          }
          return rotateTuiDaemonAuthenticationContext();
        })
        .then(() =>
          setActiveOrganizationId(option.id, runtimeAuthConfig, {
            userInitiated: true,
          })
        )
        .then(async () => {
          clearUserCache();
          await getRegion(runtimeAuthConfig);
        })
        .then(() => onSelectComplete(option))
        .catch((err) => {
          logException(err, 'Failed to save active organization');
          setError(err instanceof Error ? err.message : String(err));
          setIsSaving(false);
        });
    },
    onCancel,
  });

  const visibleRows = 10;
  const { visibleItems, padCount } = useMemo(
    () =>
      getWindowedListSlice({
        items: options,
        selectedIndex,
        visibleCount: visibleRows,
        anchorRow: 3,
      }),
    [options, selectedIndex]
  );

  return (
    <MenuContainer
      helpText={
        canRefresh
          ? '↑↓ navigate · Enter select · r refresh · Esc cancel'
          : '↑↓ navigate · Enter select · Esc cancel'
      }
      paddingY={0}
      title={t('common:activeOrganizationSelector.title')}
    >
      {result && options.length > 0 && (
        <Box marginBottom={1}>
          <Text color={COLORS.text.muted}>
            {t('common:activeOrganizationSelector.description')}
          </Text>
        </Box>
      )}
      {!result && !error && (
        <Text color={COLORS.text.muted}>
          {t('common:activeOrganizationSelector.loading')}
        </Text>
      )}
      {error && (
        <Text color={COLORS.error}>
          {sanitizeTerminalDisplayText(error, { stripSgr: true })}
        </Text>
      )}
      {result && options.length === 0 && (
        <Text color={COLORS.text.muted}>
          {t('common:activeOrganizationSelector.empty')}
        </Text>
      )}
      {visibleItems.map((option) => {
        const index = options.indexOf(option);
        const isSelected = index === selectedIndex;
        const isCurrent = option.id === result?.activeOrganizationId;

        return (
          <Box key={option.id}>
            <Box width={2}>
              <Text color={isCurrent ? COLORS.primary : undefined}>
                {isCurrent ? '●' : ' '}
              </Text>
            </Box>
            <Text
              bold={isSelected}
              color={isSelected ? COLORS.text.primary : undefined}
            >
              {option.name}
            </Text>
          </Box>
        );
      })}
      {padCount > 0 &&
        Array.from({ length: padCount }, (_, index) => (
          <Text key={`pad-${index}`}> </Text>
        ))}
      {isRefreshing && (
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:activeOrganizationSelector.refreshing')}
          </Text>
        </Box>
      )}
      {isSaving && (
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:activeOrganizationSelector.saving')}
          </Text>
        </Box>
      )}
    </MenuContainer>
  );
}
