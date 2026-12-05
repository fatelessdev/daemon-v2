import { getI18n } from '@/i18n';
import {
  getOverflowHintKey,
  useTranscriptViewLevel,
} from '@/utils/transcriptView';

type OverflowHintKey = Parameters<typeof getOverflowHintKey>[0];

/**
 * An overflow hint's text, drawn inside a `Text`. Inside the Expanded level
 * of the Ctrl+O view it names Tab, because Ctrl+O closes the view there.
 */
export function OverflowHintText({
  hintKey,
  count,
}: {
  hintKey: OverflowHintKey;
  count?: number;
}) {
  const level = useTranscriptViewLevel();
  return <>{getI18n().t(getOverflowHintKey(hintKey, level), { count })}</>;
}
