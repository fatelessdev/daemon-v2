import { Box, Text } from 'ink';
import { useState } from 'react';

import { SOUND_VOLUME_STEP } from '@factory/common/settings';

import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { getI18n } from '@/i18n';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';

interface SoundVolumeSelectorProps {
  currentVolume: number;
  onSelect: (volume: number) => void;
  onCancel: () => void;
}

export function SoundVolumeSelector({
  currentVolume,
  onSelect,
  onCancel,
}: SoundVolumeSelectorProps) {
  const { t } = getI18n();
  const [volume, setVolume] = useState(currentVolume);
  useKeypressHandler(
    (event) => {
      if (
        isKey(event, NamedKey.LeftArrow) ||
        isKey(event, NamedKey.RightArrow)
      ) {
        setVolume((current) =>
          Math.max(
            0,
            Math.min(
              100,
              current +
                (isKey(event, NamedKey.RightArrow)
                  ? SOUND_VOLUME_STEP
                  : -SOUND_VOLUME_STEP)
            )
          )
        );
      } else if (isKey(event, NamedKey.Return)) {
        onSelect(volume);
      } else if (isKey(event, NamedKey.Escape)) {
        onCancel();
      } else {
        return false;
      }
      return true;
    },
    { layer: KeypressLayer.Navigation }
  );
  const filled = Math.round(volume / SOUND_VOLUME_STEP);
  const segments = 100 / SOUND_VOLUME_STEP;

  return (
    <MenuContainer
      title={t('common:settings.soundVolume')}
      helpText={t('common:settings.soundVolumeHelp')}
      paddingY={0}
    >
      <Box marginBottom={1}>
        <Text color={COLORS.primary}>
          [{'━'.repeat(filled)}
          {'─'.repeat(segments - filled)}
          {'] '}
          {volume === 0 ? t('common:settings.soundVolumeMuted') : `${volume}%`}
        </Text>
      </Box>
      <Text color={COLORS.text.muted}>
        {t('common:settings.soundVolumeDescription')}
      </Text>
    </MenuContainer>
  );
}
