import { Box, Text } from 'ink';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { useMeasuredPaneContent } from '@/panes/PaneContentReportContext';
import { getDroidLoaderSingleton } from '@/services/droids/CustomDroidRegistry';
import { DroidStorageService } from '@/services/droids/DroidStorageService';
import { DroidConfig } from '@/services/droids/types';

interface DeleteDroidFlowProps {
  droid?: DroidConfig;
  onComplete: () => void;
  onCancel: () => void;
}

type DeleteStep = 'select' | 'confirm';

/**
 * Selection rows for the delete flow: one per droid on the select step, and
 * the Yes/No confirm options on the confirm step.
 */
type DeleteRow =
  | { kind: 'droid'; droid: DroidConfig }
  | { kind: 'confirm'; id: 'yes' | 'no' };

export function DeleteDroidFlow({
  droid,
  onComplete,
  onCancel,
}: DeleteDroidFlowProps) {
  const { t } = useTranslation('common');
  const [droids, setDroids] = useState<DroidConfig[]>([]);
  const [selectedDroid, setSelectedDroid] = useState<DroidConfig | null>(
    droid || null
  );
  const [currentStep, setCurrentStep] = useState<DeleteStep>(
    droid ? 'confirm' : 'select'
  );
  const [loading, setLoading] = useState(!droid);
  const [error, setError] = useState<string | null>(null);

  const loadDroids = async () => {
    try {
      const loader = getDroidLoaderSingleton();
      const loadedDroids = await loader.loadAllDroids();
      setDroids(loadedDroids);
      setLoading(false);
    } catch (err) {
      logException(err, 'Failed to load droids for deletion');
      onCancel();
    }
  };

  const handleDeleteDroid = async () => {
    if (!selectedDroid) return;

    try {
      const storage = new DroidStorageService();
      await storage.deleteDroid(
        selectedDroid.metadata.name,
        selectedDroid.location
      );
      onComplete();
    } catch (err) {
      logException(err, 'Failed to delete droid');
      setError(t('deleteDroid.failedToDelete'));
    }
  };

  useEffect(() => {
    if (!droid) {
      void loadDroids();
    }
  }, [droid]);

  // Canonical menu-list selection, one row set per step. `epoch` re-anchors
  // the selection to the first row on every step change (the old handler's
  // `setSelectedIndex(0)` calls). On the two-row confirm step `wrapAround`
  // reproduces the old "both arrows flip Yes/No" toggle exactly; the select
  // step keeps clamped arrows. `enableCharKeys: false` preserves the old
  // arrow-only navigation (no j/k/q).
  const { selectedIndex } = useMenuListSelection<DeleteRow>({
    rows:
      currentStep === 'select'
        ? droids.map((d): DeleteRow => ({ kind: 'droid', droid: d }))
        : [
            { kind: 'confirm', id: 'yes' },
            { kind: 'confirm', id: 'no' },
          ],
    rowKey: (row) =>
      row.kind === 'droid'
        ? `${row.droid.location}:${row.droid.metadata.name}`
        : `confirm:${row.id}`,
    epoch: currentStep,
    wrapAround: currentStep === 'confirm',
    enableCharKeys: false,
    onSelect: (row) => {
      if (row.kind === 'droid') {
        setSelectedDroid(row.droid);
        setCurrentStep('confirm');
        return;
      }
      if (row.id === 'yes') {
        void handleDeleteDroid();
      } else if (droid) {
        onCancel();
      } else {
        setCurrentStep('select');
        setSelectedDroid(null);
      }
    },
    onCancel: () => {
      if (currentStep === 'confirm' && !droid) {
        // Go back to selection
        setCurrentStep('select');
        setSelectedDroid(null);
      } else {
        onCancel();
      }
    },
  });

  const contentRef = useMeasuredPaneContent();

  if (loading) {
    return (
      <Box
        ref={contentRef}
        flexShrink={0}
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={2}
        paddingY={1}
      >
        <Text color={COLORS.text.muted}>{t('deleteDroid.loadingDroids')}</Text>
      </Box>
    );
  }

  if (currentStep === 'select' && droids.length === 0) {
    return (
      <Box
        ref={contentRef}
        flexShrink={0}
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={2}
        paddingY={1}
      >
        <Box flexDirection="column">
          <Text bold>{t('deleteDroid.title')}</Text>
          <Text color={COLORS.text.muted}>
            {t('deleteDroid.noDroidsAvailable')}
          </Text>
        </Box>
      </Box>
    );
  }

  if (currentStep === 'select') {
    return (
      <Box
        ref={contentRef}
        flexShrink={0}
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={2}
        paddingY={1}
      >
        <Box flexDirection="column">
          <Text bold>{t('deleteDroid.title')}</Text>
          <Text color={COLORS.text.muted}>
            {t('deleteDroid.selectToDelete')}
          </Text>
          <Box marginTop={1} />

          <Box flexDirection="column">
            {droids.map((d, index) => {
              const isSelected = index === selectedIndex;
              const color = isSelected ? COLORS.primary : COLORS.text.primary;
              const locationBadge =
                d.location === 'project'
                  ? t('deleteDroid.projectBadge')
                  : t('deleteDroid.personalBadge');

              return (
                <Text key={d.metadata.name} color={color}>
                  {isSelected ? '> ' : '  '}
                  {d.metadata.name} {locationBadge}
                </Text>
              );
            })}
          </Box>

          <Box marginTop={1}>
            <Text color={COLORS.text.muted}>
              {t('deleteDroid.navigationHint')}
            </Text>
          </Box>
        </Box>
      </Box>
    );
  }

  // Confirmation step
  return (
    <Box
      ref={contentRef}
      flexShrink={0}
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={2}
      paddingY={1}
    >
      <Box flexDirection="column">
        <Text bold>{t('deleteDroid.title')}</Text>
        <Text color={COLORS.text.muted}>{t('deleteDroid.confirmTitle')}</Text>
        <Box marginTop={1} />

        <Text>
          {t('deleteDroid.confirmPrompt', {
            name: selectedDroid?.metadata.name,
          })}
        </Text>
        <Text color={COLORS.text.muted}>{t('deleteDroid.cannotBeUndone')}</Text>
        <Box marginTop={1} />

        <Box flexDirection="column">
          <Text
            color={selectedIndex === 0 ? COLORS.error : COLORS.text.primary}
          >
            {selectedIndex === 0 ? '> ' : '  '}
            {t('deleteDroid.yesDelete')}
          </Text>
          <Text
            color={selectedIndex === 1 ? COLORS.primary : COLORS.text.primary}
          >
            {selectedIndex === 1 ? '> ' : '  '}
            {t('deleteDroid.cancel')}
          </Text>
        </Box>

        {error && (
          <Box marginTop={1}>
            <Text color={COLORS.error}>
              {t('deleteDroid.errorPrefix', { error })}
            </Text>
          </Box>
        )}

        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('deleteDroid.navigationHint')}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
