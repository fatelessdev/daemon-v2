import { AutomationTemplateId } from '@factory/common/automations';

const TEMPLATE_IDS: ReadonlySet<string> = new Set(
  Object.values(AutomationTemplateId)
);

function isTemplateId(value: string): value is AutomationTemplateId {
  return TEMPLATE_IDS.has(value);
}

/**
 * Coerce an arbitrary template / CI-mode identifier into a canonical
 * `AutomationTemplateId`. Derived from the enum so new SDLC-stage templates
 * and Templates-page starters parse without a matching edit here. The
 * security variant of code review (`code-review-security`) collapses into
 * `code-review` since both belong to the same template and SDLC stage.
 * Unknown / custom values return `undefined` (treated as a non-templated
 * automation).
 */
export function toAutomationTemplateId(
  value: string | null | undefined
): AutomationTemplateId | undefined {
  if (value === 'code-review-security') {
    return AutomationTemplateId.CodeReview;
  }
  if (value && isTemplateId(value)) {
    return value;
  }
  return undefined;
}
