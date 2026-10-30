import { parseAskUserQuestionnaire as parseSharedAskUserQuestionnaire } from '@factory/utils/askUser';

import type { AskUserParsedQuestionnaire } from '@/utils/askUser/types';

export function parseAskUserQuestionnaire(
  questionnaire: string
): AskUserParsedQuestionnaire {
  return parseSharedAskUserQuestionnaire(questionnaire);
}
