import { Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { makeUrlHyperlink } from '@/utils/hyperlinks';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

interface DeviceCodePromptProps {
  /** The page to finish signing in on, as the identity provider gave it. */
  url: string;
  userCode: string;
}

/** Where to finish a device-code sign-in in the browser, and the code to confirm there. */
export function DeviceCodePrompt({ url, userCode }: DeviceCodePromptProps) {
  const { t } = useTranslation();
  return (
    <Text>
      {t('common:login.browserPrompt')}{' '}
      <Text color={COLORS.primary} bold>
        {makeUrlHyperlink(url)}
      </Text>{' '}
      {t('common:login.enterCode')}{' '}
      <Text color={COLORS.primary} bold>
        {sanitizeTerminalDisplayText(userCode, { stripSgr: true })}
      </Text>{' '}
      {t('common:login.toComplete')}
    </Text>
  );
}
