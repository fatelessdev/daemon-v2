import { useTranslation } from 'react-i18next';

import { SkillDefinitionIssue } from '@factory/common/settings';
import { SkillFrontmatterIssueCode } from '@factory/droid-sdk-core/protocol/settings';
import { assertNever } from '@factory/utils/errors';

import { COLORS } from '@/components/chat/themedColors';
import { wrapText } from '@/components/chat/wrapText';
import { MenuContainer } from '@/components/common/MenuContainer';
import { ScrollableDetailView } from '@/components/common/ScrollableDetailView';
import type { DetailLine } from '@/components/common/types';
import { SKILLS_CONTENT_HEIGHT } from '@/components/skills/constants';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { getLedgerSourceLabel } from '@/skills/builtin';
import { SkillStatus } from '@/skills/enums';
import type { ResolvedSkillRecord, SkillLedgerSource } from '@/skills/types';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { SkillFrontmatterIssue } from '@factory/common/settings';
import type { TFunction } from 'i18next';

const DETAIL_WIDTH_PADDING = 4;
// Rows the MenuContainer frame consumes around the scrollable body (margin +
// border, title header, help line) so the viewport stays within the budget.
const SKILL_DETAIL_CHROME_ROWS = 6;
const MIN_SKILL_DETAIL_VIEWPORT_ROWS = 3;

export function ledgerSourcesLabel(sources: SkillLedgerSource[]): string {
  return sources
    .map((source) => getLedgerSourceLabel(source.level, source.folderPath))
    .join(', ');
}

export function disabledByLabel(
  record: ResolvedSkillRecord,
  frontmatterLabel: string
): string {
  if (record.disabledBy?.kind === 'ledger') {
    return ledgerSourcesLabel(record.disabledBy.sources);
  }
  return frontmatterLabel;
}

/**
 * A field, type or path from a skill's diagnostics as one line of plain text.
 * A remote droid's daemon reports these, so they are untrusted terminal text.
 */
export function skillDiagnosticText(value: string): string {
  return sanitizeTerminalDisplayText(value, { stripSgr: true }).replace(
    /\s*[\n\u2028\u2029]+\s*/g,
    ' '
  );
}

/** A YAML type the frontmatter schema expects; unknown names pass through. */
function frontmatterTypeLabel(expected: string, t: TFunction): string {
  switch (expected) {
    case 'string':
      return t('common:skills.frontmatterType.string');
    case 'boolean':
      return t('common:skills.frontmatterType.boolean');
    case 'number':
      return t('common:skills.frontmatterType.number');
    case 'array':
      return t('common:skills.frontmatterType.array');
    case 'object':
      return t('common:skills.frontmatterType.object');
    default:
      return skillDiagnosticText(expected);
  }
}

function frontmatterIssueLabel(
  issue: SkillFrontmatterIssue,
  t: TFunction
): string {
  const field = skillDiagnosticText(issue.path);
  switch (issue.code) {
    case SkillFrontmatterIssueCode.Missing:
      return t('common:skills.frontmatterIssue.missing', { field });
    case SkillFrontmatterIssueCode.InvalidType:
      return issue.expected
        ? t('common:skills.frontmatterIssue.invalidType', {
            field,
            expected: frontmatterTypeLabel(issue.expected, t),
          })
        : t('common:skills.frontmatterIssue.wrongType', { field });
    case SkillFrontmatterIssueCode.Invalid:
      return t('common:skills.frontmatterIssue.invalid', { field });
    default:
      return assertNever(issue.code);
  }
}

function definitionIssueLabel(
  issue: SkillDefinitionIssue,
  t: TFunction
): string {
  switch (issue) {
    case SkillDefinitionIssue.MissingName:
      return t('common:skills.definitionIssue.missingName');
    case SkillDefinitionIssue.InvalidNameCharacters:
      return t('common:skills.definitionIssue.invalidNameCharacters');
    case SkillDefinitionIssue.NameWithoutLetterOrNumber:
      return t('common:skills.definitionIssue.nameWithoutLetterOrNumber');
    case SkillDefinitionIssue.MissingSystemPrompt:
      return t('common:skills.definitionIssue.missingSystemPrompt');
    default:
      return assertNever(issue);
  }
}

/** Why the record failed validation, or undefined when no rule says. */
export function invalidReasonLabel(
  record: ResolvedSkillRecord,
  t: TFunction
): string | undefined {
  const { frontmatterIssues = [], definitionIssues = [] } =
    record.skill.validationResult;
  const reasons = [
    ...frontmatterIssues.map((issue) => frontmatterIssueLabel(issue, t)),
    ...definitionIssues.map((issue) => definitionIssueLabel(issue, t)),
  ];
  return reasons.length > 0
    ? reasons.join(t('common:skills.reasonSeparator'))
    : undefined;
}

function statusText(record: ResolvedSkillRecord, t: TFunction): string {
  switch (record.status) {
    case SkillStatus.Enabled:
      return t('common:skills.status.enabled');
    case SkillStatus.Disabled:
      return t('common:skills.status.disabled', {
        source: disabledByLabel(record, t('common:skills.frontmatterSource')),
      });
    case SkillStatus.Shadowed:
      return t('common:skills.status.shadowed', {
        source: record.shadowedBy?.sourceLabel ?? '',
      });
    case SkillStatus.Invalid: {
      const reason = invalidReasonLabel(record, t);
      if (!reason) return t('common:skills.status.invalid');
      const { frontmatterIssues, definitionIssues } =
        record.skill.validationResult;
      return frontmatterIssues?.length && !definitionIssues?.length
        ? t('common:skills.status.invalidFrontmatter', { reason })
        : t('common:skills.status.invalidWithReason', { reason });
    }
    default:
      return record.status;
  }
}

function buildSkillDetailLines(
  record: ResolvedSkillRecord,
  wrapWidth: number,
  t: TFunction
): DetailLine[] {
  const { skill } = record;
  const lines: DetailLine[] = [];
  const safeWidth = Math.max(10, wrapWidth);

  const pushWrapped = (
    value: string,
    options?: { color?: string; bold?: boolean }
  ) => {
    // Normalize CRLF/CR to LF so a stray carriage return in the source
    // (e.g. a SKILL.md checked out with CRLF endings on Windows) does not
    // get written to stdout as a literal \r and overwrite the previous
    // column with the next line of content.
    const normalized = value.replace(/\r\n?/g, '\n');
    const segments = normalized.length === 0 ? [''] : normalized.split('\n');
    for (const segment of segments) {
      const wrapped = wrapText(segment, safeWidth);
      const rendered = wrapped.length === 0 ? [''] : wrapped;
      for (const piece of rendered) {
        lines.push({ text: piece, color: options?.color, bold: options?.bold });
      }
    }
  };

  lines.push({ text: skill.metadata.name, color: COLORS.primary, bold: true });
  lines.push({ text: '' });

  const statusColor =
    record.status === SkillStatus.Enabled ? COLORS.text.muted : COLORS.warning;
  pushWrapped(`${t('common:skills.statusLabel')} ${statusText(record, t)}`, {
    color: statusColor,
  });
  pushWrapped(`${t('common:skills.sourceLabel')} ${record.sourceLabel}`, {
    color: COLORS.text.muted,
  });
  lines.push({ text: '' });

  lines.push({ text: t('common:skills.descriptionLabel') });
  pushWrapped(skill.metadata.description || t('common:skills.noDescription'), {
    color: COLORS.text.muted,
  });
  lines.push({ text: '' });

  lines.push({ text: t('common:skills.toolsLabel') });
  const tools = skill.metadata.tools;
  if (!tools || tools === 'all') {
    lines.push({ text: t('common:skills.allTools'), color: COLORS.text.muted });
  } else if (Array.isArray(tools)) {
    for (const toolName of tools) {
      lines.push({ text: `• ${toolName}`, color: COLORS.text.muted });
    }
  } else {
    lines.push({ text: String(tools), color: COLORS.text.muted });
  }
  lines.push({ text: '' });

  lines.push({ text: t('common:skills.systemPromptLabel') });
  pushWrapped(skill.systemPrompt, { color: COLORS.text.muted });
  lines.push({ text: '' });

  pushWrapped(t('common:skills.fileLabel', { path: skill.filePath }), {
    color: COLORS.text.muted,
  });

  return lines;
}

/**
 * Full-screen, status-aware detail pane for a single resolved skill record.
 */
export function SkillDetailView({
  record,
  paneHeight,
}: {
  record: ResolvedSkillRecord;
  paneHeight?: number;
}) {
  const { t } = useTranslation();
  const { width: terminalWidth } = useTerminalDimensions();

  const detailLines = buildSkillDetailLines(
    record,
    terminalWidth - DETAIL_WIDTH_PADDING,
    t
  );

  const viewportHeight =
    paneHeight !== undefined
      ? Math.max(
          MIN_SKILL_DETAIL_VIEWPORT_ROWS,
          paneHeight - SKILL_DETAIL_CHROME_ROWS
        )
      : SKILLS_CONTENT_HEIGHT;

  return (
    <MenuContainer
      title={t('common:skills.title')}
      titleBold={false}
      width={terminalWidth}
      helpText={t('common:skills.helpDetail')}
      showDefaultHelp={false}
    >
      <ScrollableDetailView
        lines={detailLines}
        viewportHeight={viewportHeight}
      />
    </MenuContainer>
  );
}
