import { COLORS } from '@/components/chat/themedColors';
import { wrapText } from '@/components/chat/wrapText';
import type { DetailLine } from '@/components/common/types';
import { DroidConfig } from '@/services/droids/types';

import type { TFunction } from 'i18next';

/**
 * Build the pre-wrapped detail lines for a single droid. Kept in a non-component
 * module so the pane height resolver (`usePaneContentRows`) can size the
 * `/droids` detail sub-view to its exact line count instead of the droid LIST
 * count, keeping the whole detail visible, without a hook
 * importing from a `.tsx`. Takes `t` directly (like `buildSkillDetailLines`) so
 * the count and the rendered lines share one source.
 */
export function buildDroidDetailLines(
  droid: DroidConfig,
  wrapWidth: number,
  t: TFunction
): DetailLine[] {
  const lines: DetailLine[] = [];
  const safeWidth = Math.max(10, wrapWidth);

  const pushWrapped = (
    value: string,
    options?: { color?: string; bold?: boolean }
  ) => {
    // Normalize CRLF/CR to LF so a stray carriage return in the source
    // (e.g. a droid markdown checked out with CRLF endings on Windows)
    // does not get written to stdout as a literal \r and overwrite the
    // previous column with the next line of content.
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

  lines.push({ text: droid.metadata.name, color: COLORS.primary, bold: true });
  lines.push({ text: '' });

  lines.push({ text: t('common:droids.descriptionLabel') });
  pushWrapped(droid.metadata.description || '—', {
    color: COLORS.text.muted,
  });
  lines.push({ text: '' });

  lines.push({ text: t('common:droids.modelLabel') });
  lines.push({
    text: droid.metadata.model || 'inherit',
    color: COLORS.text.muted,
  });
  lines.push({ text: '' });

  lines.push({ text: t('common:droids.toolsLabel') });
  const { tools } = droid.metadata;
  if (tools === undefined) {
    lines.push({
      text: t('common:droids.allTools'),
      color: COLORS.text.muted,
    });
  } else if (tools.length === 0) {
    lines.push({ text: '—', color: COLORS.text.muted });
  } else if (Array.isArray(tools)) {
    for (const toolName of tools) {
      lines.push({ text: `• ${toolName}`, color: COLORS.text.muted });
    }
  } else {
    lines.push({ text: tools, color: COLORS.text.muted });
  }
  lines.push({ text: '' });

  if (droid.metadata.mcpServers?.length) {
    lines.push({ text: t('common:droids.mcpServersLabel') });
    for (const serverName of droid.metadata.mcpServers) {
      lines.push({ text: `• ${serverName}`, color: COLORS.text.muted });
    }
    lines.push({ text: '' });
  }

  lines.push({ text: t('common:droids.systemPromptLabel') });
  pushWrapped(droid.systemPrompt, { color: COLORS.text.muted });
  lines.push({ text: '' });

  pushWrapped(t('common:droids.fileLabel', { path: droid.filePath }), {
    color: COLORS.text.muted,
  });

  return lines;
}
