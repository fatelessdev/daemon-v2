import { formatTokenCount } from '../usage';

import type { TokenUsage } from '@factory/common/session/settings';

type MissionFactoryStandardCreditsInput =
  | Partial<TokenUsage>
  | null
  | undefined;

function getMissionFactoryStandardCredits(
  tokenUsage: MissionFactoryStandardCreditsInput
): number {
  return tokenUsage?.factoryCredits ?? 0;
}

export function formatMissionFactoryStandardCredits(
  tokenUsage: MissionFactoryStandardCreditsInput
): string {
  return formatTokenCount(getMissionFactoryStandardCredits(tokenUsage));
}
