import { Box, Text } from 'ink';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { QueuePlacement } from '@factory/droid-sdk-core/protocol/droid';

import { COLORS } from '@/components/chat/themedColors';
import { TextInput } from '@/components/common/TextInput';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';

/** The round border and `paddingX={2}`, on both sides. */
const FRAME_COLUMNS = 2 * (1 + 2);

interface Props {
  width: number;
  onSubmit: (instructions: string, queuePlacement?: QueuePlacement) => void;
}

export function CustomInstructionsScreen({ width, onSubmit }: Props) {
  const { t } = useTranslation();
  const [instructions, setInstructions] = useState('');

  // An undefined placement steers (EndOfTurn downstream).
  const submit = (queuePlacement?: QueuePlacement) => {
    const trimmed = instructions.trim();
    if (trimmed) onSubmit(trimmed, queuePlacement);
  };

  // Ctrl+Enter queues the generated review prompt at end-of-loop. It is taken
  // here, above the Input layer, because the instructions field submits every
  // other Enter that does not insert a newline.
  useKeypressHandler(
    (event) => {
      if (!matchKeyboardChord(event, 'ctrl-enter')) return false;
      submit(QueuePlacement.EndOfLoop);
      return true;
    },
    { layer: KeypressLayer.Overlay }
  );

  return (
    <Box
      width={width}
      flexDirection="column"
      paddingX={2}
      paddingY={1}
      borderStyle="round"
      borderColor={COLORS.border}
    >
      <Text bold>{t('common:review.customTitle')}</Text>

      <Box marginTop={1}>
        <Text color={COLORS.text.muted}>
          {t('common:review.customSubtitle')}
        </Text>
      </Box>

      {/* Instructions input */}
      <Box marginTop={1} flexDirection="column">
        <TextInput
          multiline
          width={Math.max(1, width - FRAME_COLUMNS)}
          focus
          value={instructions}
          onChange={setInstructions}
          onSubmit={() => submit()}
          placeholder={t('common:review.customPlaceholder')}
        />
      </Box>

      {/* Example suggestions */}
      <Box marginTop={1} flexDirection="column">
        <Text color={COLORS.text.muted}>
          {t('common:review.customExamples')}
        </Text>
        <Text color={COLORS.text.muted}>
          • {t('common:review.customExample1')}
        </Text>
        <Text color={COLORS.text.muted}>
          • {t('common:review.customExample2')}
        </Text>
        <Text color={COLORS.text.muted}>
          • {t('common:review.customExample3')}
        </Text>
        <Text color={COLORS.text.muted}>
          • {t('common:review.customExample4')}
        </Text>
      </Box>

      {/* Help text */}
      <Box marginTop={1}>
        <Text color={COLORS.text.muted}>
          {instructions.trim()
            ? t('common:review.customSubmitHelp')
            : t('common:review.customTypeHelp')}
        </Text>
      </Box>
    </Box>
  );
}
