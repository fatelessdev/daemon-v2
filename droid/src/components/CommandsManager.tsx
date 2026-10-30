import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Box, Text } from 'ink';
import yaml from 'js-yaml';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { findGitRoot } from '@factory/runtime/shell';

import { customCommandsLoader } from '@/commands/custom/CustomCommandsLoader';
import { COLORS } from '@/components/chat/themedColors';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { TextInput } from '@/components/common/TextInput';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import { cleanPastedText } from '@/utils/pasteHandler';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { CustomCommand } from '@factory/common/settings';

interface CommandsManagerProps {
  onClose: () => void;
  /** Effective pane height budget from PaneHost; sizes the list viewport. */
  paneHeight?: number;
}

// Rows the frame consumes around the list: round border (2), title (1), the
// title/list spacer (1), the search box with its bottom margin (2), and the
// help line with its top margin (2), plus one row of headroom so the frame
// never reaches the exact budget.
const COMMANDS_MANAGER_CHROME_ROWS = 9;
// Max rows one command entry occupies (name, description, metadata, and the
// trailing margin); converts the row budget into a whole-item count.
const COMMANDS_MANAGER_ROWS_PER_ITEM = 4;
// List rows used when no pane height is threaded in (isolation/no-pane render),
// large enough to show a full command list.
const COMMANDS_MANAGER_FALLBACK_ROWS = 200;

interface ImportCandidate {
  id: string;
  file: string;
  dir: string;
  source: 'Agents' | 'Claude';
  scope: 'W' | 'G';
  selected: boolean;
  name?: string;
  description?: string;
  argumentHint?: string;
}

function abbreviateDisplayPath(
  absPath: string,
  gitRoot: string | null
): string {
  try {
    if (gitRoot && absPath.startsWith(gitRoot + path.sep)) {
      return path.relative(gitRoot, absPath);
    }
    const home = os.homedir();
    if (absPath.startsWith(home + path.sep)) {
      return `~/${path.relative(home, absPath)}`;
    }
  } catch {
    /* ignore */
  }
  return absPath;
}

export function CommandsManager({ onClose, paneHeight }: CommandsManagerProps) {
  const { t } = useTranslation();
  const [items, setItems] = useState<CustomCommand[]>([]);
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<'list' | 'import'>('list');
  const [importItems, setImportItems] = useState<ImportCandidate[]>([]);
  const [searchQuery, setSearchQuery] = useState('');

  const gitRoot = useMemo(() => findGitRoot(), []);

  const filteredItems = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return items;
    return items.filter(
      (c) =>
        c.name.toLowerCase().includes(query) ||
        (c.description?.toLowerCase().includes(query) ?? false)
    );
  }, [items, searchQuery]);

  // Canonical menu-list selection (CLI-2129), one instance per mode's list:
  // keyed by command file path / candidate id and wrapping at both ends, so
  // the cursor follows the row across reloads and live filtering; a vanished
  // row falls back to the first row.
  const {
    selectedIndex: selected,
    handleArrow: handleListArrow,
    selectKey: selectListKey,
  } = useMenuListSelection<CustomCommand>({
    rows: filteredItems,
    rowKey: (command) => `command:${command.filePath}`,
    wrapAround: true,
  });
  const {
    selectedIndex: importIndex,
    handleArrow: handleImportArrow,
    selectKey: selectImportKey,
  } = useMenuListSelection<ImportCandidate>({
    rows: importItems,
    rowKey: (item) => item.id,
    wrapAround: true,
  });

  const reload = async () => {
    setLoading(true);
    const commands = await customCommandsLoader.getCommands();
    setItems(commands);
    selectListKey(null);
    setLoading(false);
  };

  const discoverImportItems = async (): Promise<ImportCandidate[]> => {
    const out: ImportCandidate[] = [];
    const candidates: Array<{
      dir: string;
      source: 'Agents' | 'Claude';
      scope: 'W' | 'G';
    }> = [];

    if (gitRoot) {
      const agentsProj = path.join(gitRoot, '.agents', 'commands');
      const claudeProj = path.join(gitRoot, '.claude', 'commands');
      if (fs.existsSync(agentsProj))
        candidates.push({ dir: agentsProj, source: 'Agents', scope: 'W' });
      if (fs.existsSync(claudeProj))
        candidates.push({ dir: claudeProj, source: 'Claude', scope: 'W' });
    }
    const agentsHome = path.join(os.homedir(), '.agents', 'commands');
    const claudeHome = path.join(os.homedir(), '.claude', 'commands');
    if (fs.existsSync(agentsHome))
      candidates.push({ dir: agentsHome, source: 'Agents', scope: 'G' });
    if (fs.existsSync(claudeHome))
      candidates.push({ dir: claudeHome, source: 'Claude', scope: 'G' });

    // Helpers to align UI with Factory representation
    const normalizeName = (fileName: string): string =>
      fileName
        .replace(/\.[^.]+$/, '')
        .toLowerCase()
        .replace(/[^a-z0-9-_]/g, '-')
        .replace(/--+/g, '-');
    type ImportFM = { description?: string; 'argument-hint'?: string };
    const parseFrontmatter = (
      text: string
    ): { meta: ImportFM; body: string } => {
      if (!text.startsWith('---\n')) return { meta: {}, body: text };
      const end = text.indexOf('\n---\n', 4);
      if (end === -1) return { meta: {}, body: text };
      const fm = text.substring(4, end);
      let meta: ImportFM = {};
      try {
        const parsed = yaml.load(fm);
        meta = (
          parsed && typeof parsed === 'object' ? (parsed as ImportFM) : {}
        ) as ImportFM;
      } catch {
        meta = {};
      }
      const body = text.substring(end + 5);
      return { meta, body };
    };
    const readFirstNonEmptyLine = (text: string): string | null => {
      for (const l of text.split(/\r?\n/)) {
        const s = l.trim();
        if (s) return s;
      }
      return null;
    };

    await Promise.all(
      candidates.map(async (c) => {
        try {
          const files = await fs.promises.readdir(c.dir);
          const entries = await Promise.all(
            files
              .filter((f) => f.toLowerCase().endsWith('.md'))
              .map(async (f) => {
                const name = normalizeName(f);
                let description: string | undefined;
                let argumentHint: string | undefined;
                try {
                  const full = path.join(c.dir, f);
                  const raw = await fs.promises.readFile(full, 'utf8');
                  const { meta, body } = parseFrontmatter(raw);
                  description =
                    meta.description || readFirstNonEmptyLine(body) || name;
                  argumentHint = meta['argument-hint'];
                } catch {
                  /* ignore per-file parsing failures */
                }
                return {
                  id: `${c.dir}:${f}`,
                  file: f,
                  dir: c.dir,
                  source: c.source,
                  scope: c.scope,
                  selected: false,
                  name,
                  description,
                  argumentHint,
                };
              })
          );
          entries.forEach((e) => out.push(e));
        } catch {
          /* ignore */
        }
      })
    );
    return out;
  };

  const importSelected = async (): Promise<number> => {
    let dest: string;
    if (gitRoot && fs.existsSync(path.join(gitRoot, '.factory'))) {
      dest = path.join(gitRoot, '.factory', 'commands');
    } else {
      dest = path.join(os.homedir(), '.factory', 'commands');
    }
    await fs.promises.mkdir(dest, { recursive: true });
    let copied = 0;
    const selectedItems = importItems.filter((i) => i.selected);
    await Promise.all(
      selectedItems.map(async (item) => {
        const src = path.join(item.dir, item.file);
        const dst = path.join(dest, item.file);
        try {
          try {
            await fs.promises.access(dst, fs.constants.F_OK);
            return; // skip existing
          } catch {
            /* not exists */
          }
          const data = await fs.promises.readFile(src);
          await fs.promises.writeFile(dst, data);
          const st = await fs.promises.stat(src);
          await fs.promises.chmod(dst, st.mode);
          copied++;
        } catch {
          /* ignore per-file */
        }
      })
    );
    return copied;
  };

  useEffect(() => {
    void reload();
  }, []);

  const handleSearchChange = (value: string) => {
    setSearchQuery(cleanPastedText(value));
  };

  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (mode === 'list') {
        if (isKey(event, NamedKey.Escape)) {
          onClose();
          return true;
        }
        if (isKey(event, NamedKey.UpArrow)) {
          handleListArrow(-1);
          return true;
        }
        if (isKey(event, NamedKey.DownArrow)) {
          handleListArrow(1);
          return true;
        }
        if (isKey(event, NamedKey.Tab)) {
          setLoading(true);
          void (async () => {
            const candidates = await discoverImportItems();
            setImportItems(candidates);
            selectImportKey(null);
            setLoading(false);
            setMode('import');
          })();
          return true;
        }
        if (isKey(event, NamedKey.Return)) {
          return true;
        }
        // Printable keys fall through to the search box on the Input layer so
        // the typed query never leaks to the chat input.
        return false;
      }

      if (isKey(event, NamedKey.Escape) || char === 'b' || char === 'B') {
        setMode('list');
        return true;
      }
      if (isKey(event, NamedKey.UpArrow)) {
        handleImportArrow(-1);
        return true;
      }
      if (isKey(event, NamedKey.DownArrow)) {
        handleImportArrow(1);
        return true;
      }
      if (isKey(event, NamedKey.Return)) {
        const anySelected = importItems.some((i) => i.selected);
        if (!anySelected) return true;
        setLoading(true);
        void (async () => {
          await importSelected();
          await reload();
          setMode('list');
          setLoading(false);
        })();
        return true;
      }
      if (char === ' ' && importItems.length > 0) {
        setImportItems((arr) =>
          arr.map((it, i) =>
            i === importIndex ? { ...it, selected: !it.selected } : it
          )
        );
        return true;
      }
      if (char === 'a' || char === 'A') {
        const allSelected = importItems.every((i) => i.selected);
        setImportItems((arr) =>
          arr.map((it) => ({ ...it, selected: !allSelected }))
        );
        return true;
      }
      return false;
    },
    { layer: KeypressLayer.Navigation }
  );

  const listRowBudget = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows: COMMANDS_MANAGER_CHROME_ROWS,
    fallbackRows: COMMANDS_MANAGER_FALLBACK_ROWS,
    minRows: COMMANDS_MANAGER_ROWS_PER_ITEM,
  });
  const visibleItemCount = Math.max(
    1,
    Math.floor(listRowBudget / COMMANDS_MANAGER_ROWS_PER_ITEM)
  );
  const listViewportHeight =
    paneHeight !== undefined ? listRowBudget : undefined;
  const listWindow = getWindowedListSlice({
    items: filteredItems,
    selectedIndex: selected,
    visibleCount: visibleItemCount,
    anchorRow:
      selected < visibleItemCount ? selected : Math.floor(visibleItemCount / 2),
  });
  const importWindow = getWindowedListSlice({
    items: importItems,
    selectedIndex: importIndex,
    visibleCount: visibleItemCount,
    anchorRow:
      importIndex < visibleItemCount
        ? importIndex
        : Math.floor(visibleItemCount / 2),
  });

  return (
    <Box
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={1}
      flexDirection="column"
      width={90}
    >
      <Text bold>
        {mode === 'list'
          ? t('common:commandsManager.titleList')
          : t('common:commandsManager.titleImport')}
      </Text>
      <Box marginTop={1} />
      {loading ? (
        <Text color={COLORS.text.muted}>
          {t('common:commandsManager.working')}
        </Text>
      ) : mode === 'list' ? (
        items.length === 0 ? (
          <Text color={COLORS.text.muted}>
            {t('common:commandsManager.noCommandsFound')}
          </Text>
        ) : (
          <Box flexDirection="column">
            <Box marginBottom={1}>
              <TextInput
                value={searchQuery}
                onChange={handleSearchChange}
                placeholder={t('common:commandsManager.searchPlaceholder')}
              />
            </Box>
            {filteredItems.length === 0 ? (
              <Text color={COLORS.text.muted}>
                {t('common:commandsManager.noMatchSearch', {
                  query: searchQuery.trim(),
                })}
              </Text>
            ) : (
              <Box
                flexDirection="column"
                height={listViewportHeight}
                overflow="hidden"
              >
                {listWindow.visibleItems.map((c, i) => {
                  const idx = listWindow.windowStart + i;
                  const isSel = idx === selected;
                  const nameColor = isSel ? COLORS.primary : undefined;
                  const metaKind = c.isExecutable
                    ? t('common:commandsManager.kindExecutable')
                    : t('common:commandsManager.kindMarkdown');
                  const metaScope =
                    c.source === 'workspace'
                      ? t('common:commandsManager.locationWorkspace')
                      : t('common:commandsManager.locationPersonal');
                  // Abbreviate long absolute paths for readability
                  const displayPath = abbreviateDisplayPath(
                    c.filePath,
                    gitRoot
                  );
                  // Avoid showing a duplicated description when it equals the normalized name
                  const norm = (s: string) =>
                    s
                      .toLowerCase()
                      .replace(/[^a-z0-9-_]/g, '-')
                      .replace(/--+/g, '-');
                  const showDescription =
                    !!c.description && norm(c.description) !== norm(c.name);
                  const safeName = sanitizeTerminalDisplayText(c.name, {
                    stripSgr: true,
                  });
                  return (
                    <Box
                      key={`${c.source}:${c.name}`}
                      flexDirection="column"
                      marginBottom={1}
                    >
                      <Text color={nameColor} bold={isSel}>
                        {isSel ? '> ' : '  '}/{safeName}
                        {c.argumentHint ? (
                          <Text color={COLORS.text.muted}>
                            {' '}
                            {sanitizeTerminalDisplayText(c.argumentHint, {
                              stripSgr: true,
                            })}
                          </Text>
                        ) : null}
                      </Text>
                      {showDescription ? (
                        <Text color={COLORS.text.muted}>
                          {' '}
                          {sanitizeTerminalDisplayText(c.description!, {
                            stripSgr: true,
                          })}
                        </Text>
                      ) : null}
                      <Text>
                        <Text color={COLORS.text.muted}>
                          {' '}
                          {t('common:commandsManager.kindLabel')}
                        </Text>{' '}
                        <Text
                          color={
                            c.isExecutable
                              ? COLORS.success
                              : COLORS.text.secondary
                          }
                        >
                          {metaKind}
                        </Text>
                        <Text color={COLORS.text.muted}>
                          {'  •  '}
                          {t('common:commandsManager.locationLabel')}
                        </Text>{' '}
                        <Text color={COLORS.text.secondary}>{metaScope}</Text>
                        <Text color={COLORS.text.muted}>
                          {'  •  '}
                          {t('common:commandsManager.fileLabel')}
                        </Text>{' '}
                        <Text color={COLORS.text.secondary}>{displayPath}</Text>
                      </Text>
                    </Box>
                  );
                })}
              </Box>
            )}
          </Box>
        )
      ) : importItems.length === 0 ? (
        <Text color={COLORS.text.muted}>
          {t('common:commandsManager.noImportCandidates')}
        </Text>
      ) : (
        <Box
          flexDirection="column"
          height={listViewportHeight}
          overflow="hidden"
        >
          {importWindow.visibleItems.map((it, i) => {
            const idx = importWindow.windowStart + i;
            const isSel = idx === importIndex;
            const color = isSel ? COLORS.primary : undefined;
            const mark = it.selected ? '[x]' : '[ ]';
            // Shorten display path
            const displayPath = abbreviateDisplayPath(
              path.join(it.dir, it.file),
              gitRoot
            );
            const scope =
              it.scope === 'W'
                ? t('common:commandsManager.locationWorkspace')
                : t('common:commandsManager.locationPersonal');
            const name = it.name || it.file.replace(/\.[^.]+$/, '');
            const desc = it.description;
            return (
              <Box key={it.id} flexDirection="column" marginBottom={1}>
                <Text color={color} bold={isSel}>
                  {isSel ? '> ' : '  '}
                  {mark} /{name}
                  {it.argumentHint ? (
                    <Text color={COLORS.text.muted}> {it.argumentHint}</Text>
                  ) : null}
                </Text>
                {desc ? <Text color={COLORS.text.muted}> {desc}</Text> : null}
                <Text>
                  <Text color={COLORS.text.muted}>
                    {' '}
                    {t('common:commandsManager.kindLabel')}
                  </Text>{' '}
                  <Text color={COLORS.text.secondary}>
                    {t('common:commandsManager.kindMarkdown')}
                  </Text>
                  <Text color={COLORS.text.muted}>
                    {'  •  '}
                    {t('common:commandsManager.sourceLabel')}
                  </Text>{' '}
                  <Text color={COLORS.text.secondary}>{it.source}</Text>
                  <Text color={COLORS.text.muted}>
                    {'  •  '}
                    {t('common:commandsManager.locationLabel')}
                  </Text>{' '}
                  <Text color={COLORS.text.secondary}>{scope}</Text>
                  <Text color={COLORS.text.muted}>
                    {'  •  '}
                    {t('common:commandsManager.fileLabel')}
                  </Text>{' '}
                  <Text color={COLORS.text.secondary}>{displayPath}</Text>
                </Text>
              </Box>
            );
          })}
        </Box>
      )}
      <Box marginTop={1}>
        {mode === 'list' ? (
          <Text color={COLORS.text.muted}>
            {t('common:commandsManager.helpList')}
          </Text>
        ) : (
          <Text color={COLORS.text.muted}>
            {t('common:commandsManager.helpImport')}
          </Text>
        )}
      </Box>
    </Box>
  );
}
