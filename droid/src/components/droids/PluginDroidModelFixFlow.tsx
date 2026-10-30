import { useState } from 'react';

import { logException } from '@factory/logging';

import { DroidModelFallbackPicker } from '@/components/droids/DroidModelFallbackPicker';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getAllowedModelIds } from '@/models/availability';
import { getDroidLoaderSingleton } from '@/services/droids/CustomDroidRegistry';
import { DroidValidator } from '@/services/droids/DroidValidator';
import { getSettingsService } from '@/services/SettingsService';

import type { DroidLocation } from '@factory/droid-sdk-core/protocol/settings';

interface PluginDroidModelFixFlowProps {
  pluginId: string;
  /** Called once every plugin droid with an unavailable model is resolved. */
  onComplete: () => void;
}

/**
 * After a plugin is installed/updated, sequentially prompts the user to pick a
 * replacement model for each of the plugin's droids tied to a model the org
 * blocks. Completes immediately when there is nothing to fix.
 */
export function PluginDroidModelFixFlow({
  pluginId,
  onComplete,
}: PluginDroidModelFixFlowProps) {
  // Maps "${location}:${originalModel}" → droid names sharing that blocked model.
  const [droids, setDroids] = useState<Map<string, string[]> | null>(null);
  const [index, setIndex] = useState(0);

  useMountEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const settings = getSettingsService();
        const allDroids = await getDroidLoaderSingleton().loadAllDroids();
        const allowedModels = [...getAllowedModelIds()];
        // Deduplicate by (location, originalModelId): collect all affected droid
        // names per key so the picker can show the full list in one prompt.
        const needsFix = new Map<string, string[]>();
        for (const droid of allDroids) {
          if (droid.pluginId !== pluginId) continue;
          const original = droid.metadata.model;
          const resolved = settings.resolveModelWithFallback(
            original,
            (modelId) =>
              DroidValidator.validateModel(modelId, allowedModels).valid
          );
          if (DroidValidator.validateModel(resolved, allowedModels).valid)
            continue;
          const key = `${droid.location}:${original ?? ''}`;
          const existing = needsFix.get(key);
          if (existing) {
            existing.push(droid.metadata.name);
          } else {
            needsFix.set(key, [droid.metadata.name]);
          }
        }
        if (cancelled) return;
        if (needsFix.size === 0) {
          onComplete();
          return;
        }
        setDroids(needsFix);
      } catch (err) {
        logException(err, 'Failed to load plugin droids for model fix');
        if (!cancelled) onComplete();
      }
    })();
    return () => {
      cancelled = true;
    };
  });

  if (!droids) {
    return null;
  }

  const entries = Array.from(droids.entries());
  const [currentKey, currentNames] = entries[index];
  // Key format is "${location}:${originalModel}"; DroidLocation values
  // ("project" / "personal") contain no colons so the first segment is safe.
  const colonIdx = currentKey.indexOf(':');
  const location = currentKey.slice(0, colonIdx) as DroidLocation;
  const originalModel = currentKey.slice(colonIdx + 1);

  // Completion is event-driven: advancing past the last entry calls onComplete
  // rather than tracking an out-of-range index in an effect.
  const advance = () => {
    if (index >= droids.size - 1) {
      onComplete();
    } else {
      setIndex((prev) => prev + 1);
    }
  };

  return (
    <DroidModelFallbackPicker
      key={currentKey}
      droidNames={currentNames}
      originalModelId={originalModel}
      droidLocation={location}
      onComplete={advance}
      onCancel={advance}
    />
  );
}
