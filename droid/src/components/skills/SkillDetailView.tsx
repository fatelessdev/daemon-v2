import { useTranslation } from 'react-i18next';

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
    case SkillStatus.Invalid:
      return t('common:skills.status.invalid');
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
