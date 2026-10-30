import {
  READINESS_CRITERIA,
  ReadinessCriterionScope,
  ReadinessCriterion,
} from '@factory/common/agentReadiness';

export function getCriteriaByScope(
  scope: ReadinessCriterionScope
): ReadinessCriterion[] {
  return READINESS_CRITERIA.filter((c) => c.scope === scope);
}
