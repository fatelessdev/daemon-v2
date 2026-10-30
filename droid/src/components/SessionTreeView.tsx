import { Box, Text } from 'ink';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import {
  projectVisibleTree,
  resolveNodeSelection,
} from '@/services/session-tree/buildSessionTree';
import { SESSION_TREE_FILTER_MODE_CYCLE } from '@/services/session-tree/constants';
import {
  SessionTreeFilterMode,
  SessionTreeNodeKind,
} from '@/services/session-tree/enums';
import type {
  SessionTree,
  SessionTreeNode,
  SessionTreeSelection,
  SessionTreeVisibleNode,
} from '@/services/session-tree/types';

const MAX_VISIBLE_ROW_COUNT = 14;
const SESSION_TREE_CHROME_ROWS = 9;

interface SessionTreeViewProps {
  tree: SessionTree;
  currentSessionId: string;
  paneHeight?: number;
  onSelect: (selection: SessionTreeSelection) => void;
  onCancel: () => void;
}

interface TreeRow {
  node: SessionTreeNode;
  depth: number;
  isLastSibling: boolean;
  hasChildren: boolean;
  isCollapsed: boolean;
  hiddenDescendantCount: number;
  parentRowIndex: number | null;
}

function countDescendants(visibleNode: SessionTreeVisibleNode): number {
  return visibleNode.children.reduce(
    (total, child) => total + 1 + countDescendants(child),
    0
  );
}

function flattenVisibleTree(
  roots: SessionTreeVisibleNode[],
  collapsedIds: ReadonlySet<string>
): TreeRow[] {
  const rows: TreeRow[] = [];

  const visit = (
    visibleNode: SessionTreeVisibleNode,
    depth: number,
    isLastSibling: boolean,
    parentRowIndex: number | null
  ): void => {
    const isCollapsed = collapsedIds.has(visibleNode.node.id);
    const rowIndex = rows.length;
    rows.push({
      node: visibleNode.node,
      depth,
      isLastSibling,
      hasChildren: visibleNode.children.length > 0,
      isCollapsed,
      hiddenDescendantCount: isCollapsed ? countDescendants(visibleNode) : 0,
      parentRowIndex,
    });
    if (isCollapsed) {
      return;
    }
    visibleNode.children.forEach((child, index) => {
      visit(
        child,
        depth + 1,
        index === visibleNode.children.length - 1,
        rowIndex
      );
    });
  };

  roots.forEach((root, index) => {
    visit(root, 0, index === roots.length - 1, null);
  });
  return rows;
}

function buildNodeLabel(
  node: SessionTreeNode,
  t: ReturnType<typeof useTranslation>['t']
): { role: string; text: string } {
  switch (node.kind) {
    case SessionTreeNodeKind.UserPrompt:
      return {
        role: t('common:sessionTree.roleUser'),
        text: node.textPreview || t('common:sessionTree.emptyMessage'),
      };
    case SessionTreeNodeKind.AssistantText: {
      const toolSuffix = node.toolCalls?.length
        ? ` ${t('common:sessionTree.toolCallSuffix', { count: node.toolCalls.length })}`
        : '';
      return {
        role: t('common:sessionTree.roleAssistant'),
        text: `${node.textPreview ?? ''}${toolSuffix}`,
      };
    }
    case SessionTreeNodeKind.ToolActivity: {
      if (node.toolCalls?.length) {
        const calls = node.toolCalls
          .map((call) =>
            call.argsPreview ? `${call.name}: ${call.argsPreview}` : call.name
          )
          .join('; ');
        return { role: '', text: `[${calls}]` };
      }
      if (node.toolResultCount) {
        const resultLabel = t('common:sessionTree.toolResult', {
          count: node.toolResultCount,
        });
        // Tool-result messages can carry visible user text; show it.
        return {
          role: '',
          text: node.textPreview
            ? `${resultLabel} ${node.textPreview}`
            : resultLabel,
        };
      }
      return {
        role: '',
        text: t('common:sessionTree.injectedContext', {
          preview: node.textPreview ?? '',
        }),
      };
    }
    case SessionTreeNodeKind.Compaction:
      return {
        role: '',
        text: t('common:sessionTree.compaction', {
          count: node.compactionRemovedCount ?? 0,
        }),
      };
    default:
      return { role: '', text: node.textPreview ?? '' };
  }
}

function SessionTreeRow({
  row,
  tree,
  currentSessionId,
  isSelected,
}: {
  row: TreeRow;
  tree: SessionTree;
  currentSessionId: string;
  isSelected: boolean;
}) {
  const { t } = useTranslation();
  const { node } = row;
  const { role, text } = buildNodeLabel(node, t);

  const indent = '  '.repeat(row.depth);
  let branchGlyph = '';
  if (row.depth > 0) {
    branchGlyph = row.isLastSibling ? '└─ ' : '├─ ';
  }
  const foldGlyph = row.isCollapsed
    ? `▸ ${t('common:sessionTree.hiddenCount', { count: row.hiddenDescendantCount })} `
    : '';

  const tipSessionId = node.leafOfSessionIds.find(
    (sessionId) => sessionId !== currentSessionId
  );
  const tipTitle = tipSessionId
    ? tree.sessions.get(tipSessionId)?.title
    : undefined;

  const roleColor =
    node.kind === SessionTreeNodeKind.UserPrompt
      ? COLORS.success
      : COLORS.text.secondary;
  const isMutedKind =
    node.kind === SessionTreeNodeKind.ToolActivity ||
    node.kind === SessionTreeNodeKind.Compaction;
  let textColor: string | undefined;
  if (isSelected) {
    textColor = COLORS.primary;
  } else if (isMutedKind) {
    textColor = COLORS.text.muted;
  }

  return (
    <Box flexDirection="row">
      <Text color={isSelected ? COLORS.primary : undefined}>
        {isSelected ? '> ' : '  '}
      </Text>
      <Text color={COLORS.text.muted}>
        {indent}
        {branchGlyph}
      </Text>
      {row.isCollapsed ? (
        <Text color={COLORS.text.muted}>{foldGlyph}</Text>
      ) : null}
      {role ? (
        <Text color={isSelected ? COLORS.primary : roleColor}>{role}: </Text>
      ) : null}
      <Text color={textColor} wrap="truncate-end">
        {text}
      </Text>
      {node.isCurrentPosition ? (
        <Text color={COLORS.warning}>
          {' '}
          {t('common:sessionTree.currentMarker')}
        </Text>
      ) : null}
      {tipTitle ? (
        <Text color={COLORS.text.secondary}>
          {' '}
          {t('common:sessionTree.sessionTipMarker', { title: tipTitle })}
        </Text>
      ) : null}
    </Box>
  );
}

export function SessionTreeView({
  tree,
  currentSessionId,
  paneHeight,
  onSelect,
  onCancel,
}: SessionTreeViewProps) {
  const { t } = useTranslation();
  const [filterMode, setFilterMode] = useState<SessionTreeFilterMode>(
    SessionTreeFilterMode.NoTools
  );
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(
    new Set()
  );
  const visibleRowCount =
    paneHeight === undefined
      ? MAX_VISIBLE_ROW_COUNT
      : Math.max(
          1,
          Math.min(MAX_VISIBLE_ROW_COUNT, paneHeight - SESSION_TREE_CHROME_ROWS)
        );

  const rows = useMemo(() => {
    const visibleRoots = projectVisibleTree(tree.roots, filterMode);
    return flattenVisibleTree(visibleRoots, collapsedIds);
  }, [tree.roots, filterMode, collapsedIds]);

  // Canonical menu-list selection over the flattened visible rows, keyed by
  // node id so collapse/expand and filter cycles never jump the highlight:
  // the selection follows the node while it stays visible and falls back to
  // the first row when it leaves. Anchored on the current-position node
  // (falling back to the last row), matching the old lazy initial index.
  const { selectedIndex, selectedRow, selectKey } =
    useMenuListSelection<TreeRow>({
      rows,
      rowKey: (row) => row.node.id,
      anchorKey:
        rows.find((row) => row.node.isCurrentPosition)?.node.id ??
        rows[rows.length - 1]?.node.id ??
        null,
      onSelect: (row) => {
        const selection = resolveNodeSelection(row.node, currentSessionId);
        if (selection) {
          onSelect(selection);
        }
      },
      onCancel,
    });

  const [windowStart, setWindowStart] = useState(() =>
    Math.max(0, selectedIndex - visibleRowCount + 1)
  );
  const effectiveWindowStart = Math.min(
    Math.max(windowStart, selectedIndex - visibleRowCount + 1),
    selectedIndex
  );

  // Left/right collapse-expand, parent jump, and the filter-mode cycle are
  // tree-structural keys the menu hook doesn't own. Arrows (and j/k), Enter,
  // and Escape/q belong to the hook.
  useKeypressHandler((event) => {
    const char = plainChar(event);
    const row = selectedRow;
    if (!row) {
      return;
    }
    if (isKey(event, NamedKey.LeftArrow)) {
      if (row.hasChildren && !row.isCollapsed) {
        setCollapsedIds((ids) => new Set([...ids, row.node.id]));
      } else if (row.parentRowIndex !== null) {
        const parentRow = rows[row.parentRowIndex];
        if (parentRow) {
          selectKey(parentRow.node.id);
          setWindowStart((start) => Math.min(start, row.parentRowIndex ?? 0));
        }
      }
      return;
    }
    if (isKey(event, NamedKey.RightArrow)) {
      if (row.isCollapsed) {
        setCollapsedIds((ids) => {
          const next = new Set(ids);
          next.delete(row.node.id);
          return next;
        });
      }
      return;
    }
    // Plain 'f': Ctrl+O belongs to the global detailed-transcript toggle.
    if (char === 'f') {
      const cycleIndex = SESSION_TREE_FILTER_MODE_CYCLE.indexOf(filterMode);
      const nextMode =
        SESSION_TREE_FILTER_MODE_CYCLE[
          (cycleIndex + 1) % SESSION_TREE_FILTER_MODE_CYCLE.length
        ];
      // Keep the user's place across filter cycles: same node when it stays
      // visible (identity-follow), else the current-position row, else the
      // top.
      const nextRows = flattenVisibleTree(
        projectVisibleTree(tree.roots, nextMode),
        collapsedIds
      );
      const selectedId = row.node.id;
      let nextIndex = nextRows.findIndex(
        (nextRow) => nextRow.node.id === selectedId
      );
      const staysVisible = nextIndex !== -1;
      if (!staysVisible) {
        nextIndex = nextRows.findIndex(
          (nextRow) => nextRow.node.isCurrentPosition
        );
      }
      if (nextIndex === -1) {
        nextIndex = 0;
      }
      setFilterMode(nextMode);
      if (!staysVisible) {
        selectKey(nextRows[nextIndex]?.node.id ?? null);
      }
      setWindowStart(Math.max(0, nextIndex - visibleRowCount + 1));
    }
  });

  if (rows.length === 0) {
    return (
      <MenuContainer title={t('common:sessionTree.title')}>
        <Text color={COLORS.warning}>{t('common:sessionTree.empty')}</Text>
      </MenuContainer>
    );
  }

  const visibleRows = rows.slice(
    effectiveWindowStart,
    effectiveWindowStart + visibleRowCount
  );

  const filterModeLabel = t(`common:sessionTree.filterMode.${filterMode}`);
  const forkCount = tree.sessions.size;

  return (
    <MenuContainer
      title={t('common:sessionTree.title')}
      helpText={t('common:sessionTree.helpText', {
        filterMode: filterModeLabel,
        start: effectiveWindowStart + 1,
        end: Math.min(effectiveWindowStart + visibleRowCount, rows.length),
        total: rows.length,
      })}
      showDefaultHelp={false}
    >
      <Box marginTop={1} marginBottom={1}>
        <Text color={COLORS.text.muted}>
          {t('common:sessionTree.summary', { count: forkCount })}
        </Text>
      </Box>
      {visibleRows.map((row, index) => (
        <SessionTreeRow
          key={row.node.id}
          row={row}
          tree={tree}
          currentSessionId={currentSessionId}
          isSelected={effectiveWindowStart + index === selectedIndex}
        />
      ))}
    </MenuContainer>
  );
}
