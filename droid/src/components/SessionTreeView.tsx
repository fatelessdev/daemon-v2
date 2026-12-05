import { Box, Text } from 'ink';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import {
  getMenuContentWidth,
  MenuContainer,
} from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { TextInput } from '@/components/common/TextInput';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import {
  isNodeVisible,
  normalizeLabel,
  projectVisibleTree,
  resolveNodeSelection,
} from '@/services/session-tree/buildSessionTree';
import { SESSION_TREE_FILTER_MODE_CYCLE } from '@/services/session-tree/constants';
import {
  SessionTreeFilterMode,
  SessionTreeNodeKind,
} from '@/services/session-tree/enums';
import { childGutters, treeRowPrefix } from '@/services/session-tree/treeRows';
import type {
  SessionTree,
  SessionTreeNode,
  SessionTreeSelection,
  SessionTreeVisibleNode,
  TreeRowBranch,
} from '@/services/session-tree/types';
import { displayWidth, truncateEndByDisplayWidth } from '@/utils/displayWidth';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

const MAX_VISIBLE_ROW_COUNT = 14;
/** Top and bottom borders; rendered at every height that has room for them. */
const SESSION_TREE_BORDER_ROWS = 2;
/** MenuContainer's outer top margin; dropped on the shortest panes. */
const SESSION_TREE_MARGIN_ROWS = 1;
/** The one-row help legend under the frame. */
const SESSION_TREE_HELP_ROWS = 1;
/** Title row plus its bottom margin. */
const SESSION_TREE_TITLE_ROWS = 2;
/** Fork-family summary: top margin, one line, bottom margin. */
const SESSION_TREE_SUMMARY_ROWS = 3;
/** Label editor: top margin plus one input row; flush drops the margin. */
const SESSION_TREE_LABEL_EDITOR_ROWS = 2;

interface ChromeTier {
  showTitle: boolean;
  showSummary: boolean;
  showHelp: boolean;
  showMargin: boolean;
}

interface SessionTreeChrome extends ChromeTier {
  /** Rows the label editor occupies below the data rows; 0 when it has no room. */
  editorRows: number;
  /** Data rows to render. 0 is a valid frame: the borders plus chrome only. */
  visibleRowCount: number;
}

const FULL_CHROME: ChromeTier = {
  showTitle: true,
  showSummary: true,
  showHelp: true,
  showMargin: true,
};

const BARE_CHROME: ChromeTier = {
  showTitle: false,
  showSummary: false,
  showHelp: false,
  showMargin: false,
};

/**
 * Decoration tiers in drop order: the fork-family summary is secondary data
 * the tree already implies, the title names a surface the user just opened,
 * the legend lists the keys in use, and the outer margin is the last pure
 * spacer outside the box.
 */
const SESSION_TREE_CHROME_TIERS: readonly ChromeTier[] = [
  FULL_CHROME,
  { ...FULL_CHROME, showSummary: false },
  { ...BARE_CHROME, showHelp: true, showMargin: true },
  { ...BARE_CHROME, showMargin: true },
  BARE_CHROME,
];

function tierChromeRows(tier: ChromeTier, editorRows: number): number {
  return (
    SESSION_TREE_BORDER_ROWS +
    (tier.showMargin ? SESSION_TREE_MARGIN_ROWS : 0) +
    (tier.showHelp ? SESSION_TREE_HELP_ROWS : 0) +
    (tier.showTitle ? SESSION_TREE_TITLE_ROWS : 0) +
    (tier.showSummary ? SESSION_TREE_SUMMARY_ROWS : 0) +
    editorRows
  );
}

/**
 * Fit the tree's chrome to the pane instead of assuming it fits: the pane's
 * height is fixed, so a content box taller than the pane makes Ink paint rows
 * over the bottom border. Each tier is the previous one with its least useful
 * remaining block dropped; the editor's blank line goes before the input row
 * it spaces, because the input the user just opened outranks a spacer above it.
 */
function getSessionTreeChrome({
  paneHeight,
  editorOpen,
}: {
  paneHeight: number | undefined;
  editorOpen: boolean;
}): SessionTreeChrome {
  if (paneHeight === undefined) {
    return {
      ...FULL_CHROME,
      editorRows: editorOpen ? SESSION_TREE_LABEL_EDITOR_ROWS : 0,
      visibleRowCount: MAX_VISIBLE_ROW_COUNT,
    };
  }
  for (const editorRows of editorOpen
    ? [SESSION_TREE_LABEL_EDITOR_ROWS, SESSION_TREE_LABEL_EDITOR_ROWS - 1]
    : [0]) {
    for (const tier of SESSION_TREE_CHROME_TIERS) {
      const visibleRowCount = Math.min(
        MAX_VISIBLE_ROW_COUNT,
        paneHeight - tierChromeRows(tier, editorRows)
      );
      if (visibleRowCount >= 1) {
        return { ...tier, editorRows, visibleRowCount };
      }
    }
  }
  // Too short for even the bare frame plus one row: give what is left after
  // the borders to the editor. A pane shorter than the two borders cannot draw
  // a frame at all, so Ink clips what does not fit (the top rule survives) —
  // dropping a border to make room would only trade one broken frame for
  // another, and the tree has no content to show at that size anyway.
  const editorRows = Math.max(
    0,
    Math.min(editorOpen ? 1 : 0, paneHeight - SESSION_TREE_BORDER_ROWS)
  );
  return {
    ...BARE_CHROME,
    editorRows,
    visibleRowCount: Math.max(
      0,
      paneHeight - SESSION_TREE_BORDER_ROWS - editorRows
    ),
  };
}

interface SessionTreeViewProps {
  tree: SessionTree;
  currentSessionId: string;
  paneWidth: number;
  paneHeight?: number;
  /** Labels by node id when the view opens; edits are reported in full. */
  defaultLabels: ReadonlyMap<string, string>;
  onLabelsChange: (labels: ReadonlyMap<string, string>) => void;
  onSelect: (selection: SessionTreeSelection) => void;
  onCancel: () => void;
}

/** `indent` is pi-style: single-child chains stay flat, +1 at branches. */
interface TreeRow extends TreeRowBranch {
  node: SessionTreeNode;
  hasChildren: boolean;
  isCollapsed: boolean;
  hiddenDescendantCount: number;
  parentRowIndex: number | null;
}

/** Iterative: tree depth equals the event count on long sessions. */
function countDescendants(visibleNode: SessionTreeVisibleNode): number {
  let count = 0;
  const stack = [...visibleNode.children];
  while (stack.length > 0) {
    const current = stack.pop()!;
    count += 1;
    stack.push(...current.children);
  }
  return count;
}

/**
 * Flattens the visible tree into rows using pi's indentation rules: a
 * single-child chain stays at its parent's indent (a linear conversation
 * renders completely flat), indent increases by one at branch points and for
 * the first generation after a branch, and │ gutters mark ancestor branches
 * that continue below. Iterative because tree depth equals the event count.
 */
function flattenVisibleTree(
  roots: SessionTreeVisibleNode[],
  collapsedIds: ReadonlySet<string>
): TreeRow[] {
  const rows: TreeRow[] = [];

  interface StackItem extends TreeRowBranch {
    visibleNode: SessionTreeVisibleNode;
    /** True when the parent branched (this row is a branch child). */
    justBranched: boolean;
    parentRowIndex: number | null;
  }

  const stack: StackItem[] = [];
  for (let index = roots.length - 1; index >= 0; index--) {
    stack.push({
      visibleNode: roots[index],
      indent: 0,
      justBranched: false,
      showConnector: false,
      isLastSibling: index === roots.length - 1,
      gutters: [],
      parentRowIndex: null,
    });
  }

  while (stack.length > 0) {
    const item = stack.pop()!;
    const { visibleNode } = item;
    const isCollapsed = collapsedIds.has(visibleNode.node.id);
    const rowIndex = rows.length;
    rows.push({
      node: visibleNode.node,
      indent: item.indent,
      showConnector: item.showConnector,
      isLastSibling: item.isLastSibling,
      gutters: item.gutters,
      hasChildren: visibleNode.children.length > 0,
      isCollapsed,
      hiddenDescendantCount: isCollapsed ? countDescendants(visibleNode) : 0,
      parentRowIndex: item.parentRowIndex,
    });
    if (isCollapsed) {
      continue;
    }

    const { children } = visibleNode;
    const multipleChildren = children.length > 1;
    let childIndent: number;
    if (multipleChildren) {
      // Branch point: children shift right to make room for connectors.
      childIndent = item.indent + 1;
    } else if (item.justBranched && item.indent > 0) {
      // First generation after a branch: one more shift for visual grouping.
      childIndent = item.indent + 1;
    } else {
      // Single-child chain: stay flat.
      childIndent = item.indent;
    }

    const gutters = childGutters(item);
    for (let index = children.length - 1; index >= 0; index--) {
      stack.push({
        visibleNode: children[index],
        indent: childIndent,
        justBranched: multipleChildren,
        showConnector: multipleChildren,
        isLastSibling: index === children.length - 1,
        gutters,
        parentRowIndex: rowIndex,
      });
    }
  }
  return rows;
}

function buildNodeLabel(
  node: SessionTreeNode,
  t: ReturnType<typeof useTranslation>['t']
): { role: string; text: string; bracketed?: boolean } {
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
        return { role: '', text: calls, bracketed: true };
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

/**
 * One display line for text this component does not own (a session title):
 * strip control sequences and collapse whitespace runs, newlines included, so
 * a pasted `\n` cannot wrap a one-line cell.
 */
function sanitizeRowText(text: string): string {
  return sanitizeTerminalDisplayText(text, { stripSgr: true })
    .replace(/\s+/gu, ' ')
    .trim();
}

function SessionTreeRow({
  row,
  tree,
  currentSessionId,
  isSelected,
  label,
  contentWidth,
}: {
  row: TreeRow;
  tree: SessionTree;
  currentSessionId: string;
  isSelected: boolean;
  /** User-assigned label (Shift+L), rendered pi-style as `[label]`. */
  label: string | undefined;
  /** Inner width of the frame: a row is exactly one line of this width. */
  contentWidth: number;
}) {
  const { t } = useTranslation();
  const { node } = row;
  const { role, text, bracketed } = buildNodeLabel(node, t);

  const prefix = treeRowPrefix(row);
  const foldGlyph = row.isCollapsed
    ? `▸ ${t('common:sessionTree.hiddenCount', { count: row.hiddenDescendantCount })} `
    : '';

  const tipSessionId = node.leafOfSessionIds.find(
    (sessionId) => sessionId !== currentSessionId
  );
  // A session title is user-controlled and may carry a pasted newline or a
  // control sequence; `truncate-end` clips columns, not line breaks, so an
  // unsanitized title would wrap the row onto a line nobody budgeted.
  const tipTitle = sanitizeRowText(
    tipSessionId ? (tree.sessions.get(tipSessionId)?.title ?? '') : ''
  );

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

  // The row window counts rows, so a wrapped row spends a line nobody
  // budgeted and pushes whatever is below it (the label editor included) over
  // the bottom border. The markers outrank the label, the role, the fold glyph,
  // and the preview: each is measured against what the markers leave, and the
  // one that does not fit is dropped whole. The tree indent is charged first
  // because it is the row's own position, which a reader needs to place it.
  // `truncate-end` on the single row text is the backstop for the cell
  // arithmetic (wide glyphs, a locale's longer marker).
  const selectionMarker = isSelected ? '> ' : '  ';
  const currentMarkerText = node.isCurrentPosition
    ? ` ${t('common:sessionTree.currentMarker')}`
    : '';
  const tipMarkerText = tipTitle
    ? ` ${t('common:sessionTree.sessionTipMarker', { title: tipTitle })}`
    : '';
  const markerWidth =
    displayWidth(currentMarkerText) + displayWidth(tipMarkerText);
  const fixedRowWidth = (withRole: string, withFoldGlyph: string): number =>
    displayWidth(`${selectionMarker}${prefix}${withFoldGlyph}${withRole}`);
  // The fold glyph is a decoration of the same rank as the role, so it yields
  // on the narrow rows where keeping it would clip a marker.
  const foldGlyphText =
    row.isCollapsed &&
    fixedRowWidth('', foldGlyph) + markerWidth <= contentWidth
      ? foldGlyph
      : '';
  const roleText =
    role &&
    fixedRowWidth(`${role}: `, foldGlyphText) + markerWidth <= contentWidth
      ? `${role}: `
      : '';
  const rowPrefixWidth = fixedRowWidth(roleText, foldGlyphText);
  // The label is measured last, against what the markers still leave, so it is
  // what gives way; a label wider than those cells is dropped whole, because
  // `[a…` glued to the role reads as a rendering fault. The preview reaches
  // zero so the markers keep their cells: they are the part a reader needs.
  const labelWidth = Math.max(0, contentWidth - rowPrefixWidth - markerWidth);
  const labelText =
    label && labelWidth >= displayWidth(`[${label}] `) ? `[${label}] ` : '';
  const previewBudget = Math.max(
    0,
    contentWidth - rowPrefixWidth - markerWidth - displayWidth(labelText)
  );
  // A tool row's preview is bracketed: the bracket frames the text rather than
  // belonging to it, so truncating it like prose would leave `[` unclosed. The
  // body is cut inside the brackets and the close is always rendered; under
  // three cells there is no room for a frame around anything, so it is dropped.
  const previewText = !bracketed
    ? truncateEndByDisplayWidth(text, previewBudget)
    : previewBudget >= 3
      ? `[${truncateEndByDisplayWidth(text, previewBudget - 2)}]`
      : '';

  return (
    <Box flexDirection="row">
      <Text wrap="truncate-end">
        <Text color={isSelected ? COLORS.primary : undefined}>
          {selectionMarker}
        </Text>
        {prefix ? <Text color={COLORS.text.muted}>{prefix}</Text> : null}
        {foldGlyphText ? (
          <Text color={COLORS.text.muted}>{foldGlyphText}</Text>
        ) : null}
        {labelText ? <Text color={COLORS.warning}>{labelText}</Text> : null}
        {roleText ? (
          <Text color={isSelected ? COLORS.primary : roleColor}>
            {roleText}
          </Text>
        ) : null}
        <Text color={textColor}>{previewText}</Text>
        {currentMarkerText ? (
          <Text color={COLORS.warning}>{currentMarkerText}</Text>
        ) : null}
        {tipMarkerText ? (
          <Text color={COLORS.text.secondary}>{tipMarkerText}</Text>
        ) : null}
      </Text>
    </Box>
  );
}

/**
 * Filter mode a plain shortcut switches to: `f` cycles the kind-based modes
 * (from labeled-only it restarts the cycle), `l` toggles labeled-only,
 * `t`/`u`/`a` jump directly. `plainChar` already excludes Ctrl (Ctrl+O/L
 * are global toggles) and the Alt family (Kitty-protocol Alt+letter).
 */
function filterModeForShortcut(
  char: string | undefined,
  current: SessionTreeFilterMode
): SessionTreeFilterMode | undefined {
  switch (char) {
    case 'f': {
      const cycleIndex = SESSION_TREE_FILTER_MODE_CYCLE.indexOf(current);
      return SESSION_TREE_FILTER_MODE_CYCLE[
        (cycleIndex + 1) % SESSION_TREE_FILTER_MODE_CYCLE.length
      ];
    }
    case 'l':
      return current === SessionTreeFilterMode.LabeledOnly
        ? SessionTreeFilterMode.NoTools
        : SessionTreeFilterMode.LabeledOnly;
    case 't':
      return SessionTreeFilterMode.NoTools;
    case 'u':
      return SessionTreeFilterMode.UserOnly;
    case 'a':
      return SessionTreeFilterMode.All;
    default:
      return undefined;
  }
}

export function SessionTreeView({
  tree,
  currentSessionId,
  paneWidth,
  paneHeight,
  defaultLabels,
  onLabelsChange,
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
  // Labels (nodeId -> text) outlive this view: seeded from the app-held map
  // when the pane opens and reported back on every commit, so a label survives
  // closing /tree and, because fork copies keep event ids, marks the same
  // entry in every member of the family.
  const [labels, setLabels] = useState(defaultLabels);
  const [editingLabelNodeId, setEditingLabelNodeId] = useState<string>();
  const [labelDraft, setLabelDraft] = useState('');
  const labelIds = useMemo(() => new Set(labels.keys()), [labels]);
  const chrome = getSessionTreeChrome({
    paneHeight,
    editorOpen: editingLabelNodeId !== undefined,
  });
  const { visibleRowCount } = chrome;

  const rows = useMemo(() => {
    const visibleRoots = projectVisibleTree(tree.roots, (node) =>
      isNodeVisible(node, filterMode, labelIds)
    );
    return flattenVisibleTree(visibleRoots, collapsedIds);
  }, [tree.roots, filterMode, collapsedIds, labelIds]);

  // Canonical menu-list selection over the flattened visible rows, keyed by
  // node id so collapse/expand and filter cycles never jump the highlight:
  // the selection follows the node while it stays visible and falls back to
  // the first row when it leaves. Anchored on the current-position node,
  // falling back to the last row.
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
      isActive: editingLabelNodeId === undefined,
    });

  const [windowStart, setWindowStart] = useState(() =>
    Math.max(0, selectedIndex - visibleRowCount + 1)
  );
  const effectiveWindowStart = Math.min(
    Math.max(windowStart, selectedIndex - visibleRowCount + 1),
    selectedIndex
  );

  // Switch filter modes without losing the user's place: same node when it
  // stays visible, else the current-position row, else the top. The target is
  // always pinned because a selection still following the anchor would
  // otherwise re-resolve against the next mode's anchor and jump.
  const switchFilterMode = (nextMode: SessionTreeFilterMode): void => {
    if (nextMode === filterMode) {
      return;
    }
    const nextRows = flattenVisibleTree(
      projectVisibleTree(tree.roots, (node) =>
        isNodeVisible(node, nextMode, labelIds)
      ),
      collapsedIds
    );
    const selectedId = selectedRow?.node.id;
    let nextIndex = selectedId
      ? nextRows.findIndex((nextRow) => nextRow.node.id === selectedId)
      : -1;
    if (nextIndex === -1) {
      nextIndex = nextRows.findIndex(
        (nextRow) => nextRow.node.isCurrentPosition
      );
    }
    if (nextIndex === -1) {
      nextIndex = 0;
    }
    setFilterMode(nextMode);
    selectKey(nextRows[nextIndex]?.node.id ?? null);
    setWindowStart(Math.max(0, nextIndex - visibleRowCount + 1));
  };

  const commitLabel = (text: string): void => {
    const nodeId = editingLabelNodeId;
    setEditingLabelNodeId(undefined);
    if (!nodeId) {
      return;
    }
    const label = normalizeLabel(text);
    const next = new Map(labels);
    if (label) {
      next.set(nodeId, label);
    } else {
      next.delete(nodeId);
    }
    setLabels(next);
    onLabelsChange(next);
  };

  // Left/right collapse-expand, parent jump, filter shortcuts, and labels are
  // tree-specific keys the menu hook doesn't own. Arrows (and j/k), Enter,
  // and Escape/q belong to the hook, which is paused while the label editor
  // is open.
  useKeypressHandler((event) => {
    // This handler subscribes before the TextInput on the same layer, so it
    // sees Escape first (TextInput passes it) and leaves every other key to
    // the editor.
    if (editingLabelNodeId !== undefined) {
      if (isKey(event, NamedKey.Escape)) {
        setEditingLabelNodeId(undefined);
        return 'handled';
      }
      return false;
    }
    const char = plainChar(event);
    // Filter keys work even when the current mode renders zero rows (e.g.
    // labeled-only with no labels yet), so they sit above the row guard.
    const nextFilterMode = filterModeForShortcut(char, filterMode);
    if (nextFilterMode !== undefined) {
      switchFilterMode(nextFilterMode);
      return 'handled';
    }
    const row = selectedRow;
    if (!row) {
      return false;
    }
    if (char === 'L') {
      setLabelDraft(labels.get(row.node.id) ?? '');
      setEditingLabelNodeId(row.node.id);
      return 'handled';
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
      return 'handled';
    }
    if (isKey(event, NamedKey.RightArrow)) {
      if (row.isCollapsed) {
        setCollapsedIds((ids) => {
          const next = new Set(ids);
          next.delete(row.node.id);
          return next;
        });
      }
      return 'handled';
    }
    return false;
  });

  const filterModeLabel = t(`common:sessionTree.filterMode.${filterMode}`);
  const labelPrompt = `${t('common:sessionTree.labelPrompt')} `;
  // Every menu passes its title straight to MenuContainer, which lets a title
  // wider than the box wrap. A pane budgets that title as exactly one row, so
  // the clamp belongs here, at the one surface that counts the row.
  const treeTitle = truncateEndByDisplayWidth(
    t('common:sessionTree.title'),
    getMenuContentWidth(paneWidth)
  );

  if (rows.length === 0) {
    return (
      <MenuContainer
        title={chrome.showTitle ? treeTitle : ''}
        helpText={
          chrome.showHelp
            ? t('common:sessionTree.helpText', {
                filterMode: filterModeLabel,
                start: 0,
                end: 0,
                total: 0,
              })
            : undefined
        }
        showDefaultHelp={false}
        width={paneWidth}
        marginTop={chrome.showMargin ? 1 : 0}
      >
        {chrome.visibleRowCount >= 1 ? (
          <Text color={COLORS.warning} wrap="truncate-end">
            {filterMode === SessionTreeFilterMode.LabeledOnly
              ? t('common:sessionTree.emptyLabeled')
              : t('common:sessionTree.empty')}
          </Text>
        ) : null}
      </MenuContainer>
    );
  }

  const visibleRows = rows.slice(
    effectiveWindowStart,
    effectiveWindowStart + visibleRowCount
  );

  const forkCount = tree.sessions.size;

  return (
    <MenuContainer
      title={chrome.showTitle ? treeTitle : ''}
      helpText={
        chrome.showHelp
          ? t('common:sessionTree.helpText', {
              filterMode: filterModeLabel,
              start: effectiveWindowStart + 1,
              end: Math.min(
                effectiveWindowStart + visibleRowCount,
                rows.length
              ),
              total: rows.length,
            })
          : undefined
      }
      showDefaultHelp={false}
      width={paneWidth}
      marginTop={chrome.showMargin ? 1 : 0}
    >
      {chrome.showSummary ? (
        <Box marginTop={1} marginBottom={1}>
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {t('common:sessionTree.summary', { count: forkCount })}
          </Text>
        </Box>
      ) : null}
      {visibleRows.map((row, index) => (
        <SessionTreeRow
          key={row.node.id}
          row={row}
          tree={tree}
          currentSessionId={currentSessionId}
          isSelected={effectiveWindowStart + index === selectedIndex}
          label={labels.get(row.node.id)}
          contentWidth={getMenuContentWidth(paneWidth)}
        />
      ))}
      {editingLabelNodeId !== undefined && chrome.editorRows > 0 ? (
        <Box marginTop={chrome.editorRows > 1 ? 1 : 0} flexDirection="row">
          <Text color={COLORS.warning}>{labelPrompt}</Text>
          <TextInput
            width={Math.max(
              1,
              getMenuContentWidth(paneWidth) - displayWidth(labelPrompt)
            )}
            maxVisibleRows={1}
            value={labelDraft}
            // TextInput renders its value with SGR intact, and a paste can
            // carry C1 controls, so the draft is display-sanitized as typed.
            onChange={(draft) =>
              setLabelDraft(
                sanitizeTerminalDisplayText(draft, { stripSgr: true })
              )
            }
            onSubmit={commitLabel}
            placeholder={t('common:sessionTree.labelPlaceholder')}
          />
        </Box>
      ) : null}
    </MenuContainer>
  );
}
