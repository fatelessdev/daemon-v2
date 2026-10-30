import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { safeErrorText } from '@/components/droids-view/utils';
import type {
  RemoteSettingsChange,
  RemoteSettingsTarget,
} from '@/components/remote-settings/types';
import { isUpdateReflected } from '@/components/remote-settings/utils';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

import type { DaemonSessionController } from '@factory/daemon-sdk';
import type { DaemonGetDefaultSettingsResult } from '@factory/droid-sdk-core/protocol/daemon';

async function readDefaults(
  controller: DaemonSessionController,
  cwd: string | undefined
): Promise<DaemonGetDefaultSettingsResult> {
  let defaults: DaemonGetDefaultSettingsResult;
  try {
    defaults = await controller.getDefaultSettings(cwd ? { cwd } : {});
  } catch (error) {
    // The folder can be gone on that machine; its user-level defaults remain.
    if (!cwd) throw error;
    logWarn(
      '[RemoteSettings] Failed to read folder settings, using user-level',
      {
        cause: error,
      }
    );
    defaults = await controller.getDefaultSettings({});
  }
  // Without a folder, the daemon answers a failed read with an empty object.
  if (!defaults.availableModels) {
    throw new MetaError('The machine returned no settings', {});
  }
  return defaults;
}

/**
 * Session defaults of a droid's machine, read from and written to that
 * machine's daemon. Nothing here touches this machine's settings.
 */
export function useRemoteSettings({
  machineId,
  machine,
  cwd,
  connect,
}: RemoteSettingsTarget) {
  const { t } = useTranslation();
  const [defaults, setDefaults] =
    useState<DaemonGetDefaultSettingsResult | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Set synchronously so a second keypress cannot start a change before render.
  const pendingRef = useRef<string | null>(null);
  const unmountedRef = useRef(false);

  useMountEffect(() => {
    void (async () => {
      try {
        const unreachable = await connect?.();
        if (unreachable) {
          if (!unmountedRef.current) setLoadError(unreachable);
          return;
        }
        const controller =
          await getTuiDaemonAdapter().controllerForRemoteMachine(machineId);
        const loaded = await readDefaults(controller, cwd);
        if (unmountedRef.current) return;
        setDefaults(loaded);
      } catch (error) {
        if (unmountedRef.current) return;
        setLoadError(
          t('common:settings.remote.loadFailed', {
            machine,
            error: safeErrorText(error),
          })
        );
      }
    })();
    return () => {
      unmountedRef.current = true;
    };
  });

  /**
   * Sends one change and repaints from what the machine reports back, so a
   * failed or ignored change shows the value that is actually in effect.
   * One change runs at a time; others are ignored until it settles.
   */
  const update = async (key: string, change: RemoteSettingsChange) => {
    if (!defaults || pendingRef.current) return;
    pendingRef.current = key;
    setPendingKey(key);
    setNotice(null);
    try {
      const controller =
        await getTuiDaemonAdapter().controllerForRemoteMachine(machineId);
      const params =
        typeof change === 'function'
          ? change(await readDefaults(controller, undefined))
          : change;
      const result = await controller.updateSessionDefaults(params);
      if (!result.success) {
        throw new MetaError('The machine did not save the change', {});
      }
      // The write answers with defaults resolved outside the droid's folder;
      // showing them would flash values the folder overrides.
      const next = cwd ? await readDefaults(controller, cwd) : result.defaults;
      if (unmountedRef.current) return;
      setDefaults(next);
      if (!isUpdateReflected(params, result.defaults)) {
        setNotice(t('common:settings.remote.notApplied', { machine }));
      }
    } catch (error) {
      logException(error, '[RemoteSettings] Failed to update settings');
      if (unmountedRef.current) return;
      setNotice(
        t('common:settings.remote.saveFailed', {
          machine,
          error: safeErrorText(error),
        })
      );
    } finally {
      pendingRef.current = null;
      if (!unmountedRef.current) setPendingKey(null);
    }
  };

  return { defaults, loadError, pendingKey, notice, update };
}
