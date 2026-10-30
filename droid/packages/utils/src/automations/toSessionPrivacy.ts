import { SlackAutomationSessionPrivacy } from '@factory/common/api/v0/automations';

/**
 * Coerce a loose `sessionPrivacy` string (from HEARTBEAT.md frontmatter,
 * daemon wire protocol, or a backend doc) into the canonical enum. Unknown
 * or absent values return `undefined` (= private run sessions) so a
 * hand-edited key never invalidates the automation.
 */
export function toSessionPrivacy(
  value: string | undefined
): SlackAutomationSessionPrivacy | undefined {
  if (value === SlackAutomationSessionPrivacy.Private) {
    return SlackAutomationSessionPrivacy.Private;
  }
  if (value === SlackAutomationSessionPrivacy.Team) {
    return SlackAutomationSessionPrivacy.Team;
  }
  return undefined;
}
