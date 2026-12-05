import path from 'path';

import { Box, Text } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { peekDestination } from '@/agent/file-edit/utils';
import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { plainChar } from '@/keyboard/keyEventMatcher';
import type {
  FileCreation,
  FileRestoreSelection,
  FileSnapshot,
} from '@/services/snapshots/types';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface FileRestoreMenuProps {
  /** Files available for restoration (edited files with previous content) */
  availableFiles: FileSnapshot[];
  /** Files the rewind plan withholds, each with the reason it gives */
  evictedFiles: Array<{ filePath: string; reason: string }>;
  /** Files that were created and can be deleted on rewind */
  createdFiles: FileCreation[];
  /** Called when user confirms restoration/deletion */
  onConfirm: (selection: FileRestoreSelection) => void;
  /** Called when user cancels */
  onCancel: () => void;
  /** Called to skip restoration but continue with rewind */
  onSkip: () => void;
  /** The working directory paths are shown relative to (see resolveRewindRoot) */
  cwd: string;
}

/**
 * The working directory as the entries rewind offers spell it: each entry is
 * resolved the way a write decides its destination, so the directory is too.
 * Its own path when it cannot be resolved, as it only shapes how paths show.
 */
export function resolveRewindRoot(cwd: string): Promise<string> {
  return peekDestination(cwd).then(
    ({ target }) => target,
    () => cwd
  );
}

interface FileItem {
  type: 'available' | 'withheld' | 'created';
  filePath: string;
  displayPath: string;
  snapshot?: FileSnapshot;
  creation?: FileCreation;
  reason?: string;
  selected: boolean;
}

const VISIBLE_COUNT = 12;

export function FileRestoreMenu({
  availableFiles,
  evictedFiles,
  createdFiles,
  onConfirm,
  onCancel,
  onSkip,
  cwd,
}: FileRestoreMenuProps) {
  const { t } = useTranslation();
  const [windowStart, setWindowStart] = useState(0);
  // Track selected files for restoration (edited files)
  const [selectedRestoreFiles, setSelectedRestoreFiles] = useState<Set<string>>(
    new Set(availableFiles.map((f) => f.filePath))
  );
  // Track selected files for deletion (created files)
  const [selectedDeleteFiles, setSelectedDeleteFiles] = useState<Set<string>>(
    new Set(createdFiles.map((f) => f.filePath))
  );

  // Build file items list
  const fileItems = useMemo((): FileItem[] => {
    const items: FileItem[] = [];
    const displayPath = (filePath: string) => {
      const relativePath = path.relative(cwd, filePath);
      return relativePath.startsWith('..') ? filePath : relativePath;
    };

    // Add available files first (to restore)
    for (const file of availableFiles) {
      items.push({
        type: 'available',
        filePath: file.filePath,
        displayPath: displayPath(file.filePath),
        snapshot: file,
        selected: selectedRestoreFiles.has(file.filePath),
      });
    }

    // Add created files (to delete)
    for (const file of createdFiles) {
      items.push({
        type: 'created',
        filePath: file.filePath,
        displayPath: displayPath(file.filePath),
        creation: file,
        selected: selectedDeleteFiles.has(file.filePath),
      });
    }

    for (const file of evictedFiles) {
      items.push({
        type: 'withheld',
        filePath: file.filePath,
        displayPath: displayPath(file.filePath),
        reason: file.reason,
        selected: false,
      });
    }

    return items;
  }, [
    availableFiles,
    evictedFiles,
    createdFiles,
    cwd,
    selectedRestoreFiles,
    selectedDeleteFiles,
  ]);

  // Use ref to track selected index for callbacks
  const selectedIndexRef = useRef(0);

  // Helper to toggle file at current selection
  const toggleCurrentFile = useCallback(() => {
    const item = fileItems[selectedIndexRef.current];
    if (item?.type === 'available') {
      setSelectedRestoreFiles((prev) => {
        const next = new Set(prev);
        if (next.has(item.filePath)) {
          next.delete(item.filePath);
        } else {
          next.add(item.filePath);
        }
        return next;
      });
    } else if (item?.type === 'created') {
      setSelectedDeleteFiles((prev) => {
        const next = new Set(prev);
        if (next.has(item.filePath)) {
          next.delete(item.filePath);
        } else {
          next.add(item.filePath);
        }
        return next;
      });
    }
  }, [fileItems]);

  // Helper to confirm restore/delete
  const confirmRestore = useCallback(() => {
    const toRestore = availableFiles.filter((f) =>
      selectedRestoreFiles.has(f.filePath)
    );
    const toDelete = createdFiles.filter((f) =>
      selectedDeleteFiles.has(f.filePath)
    );
    if (toRestore.length > 0 || toDelete.length > 0) {
      onConfirm({ filesToRestore: toRestore, filesToDelete: toDelete });
    }
  }, [
    availableFiles,
    createdFiles,
    selectedRestoreFiles,
    selectedDeleteFiles,
    onConfirm,
  ]);

  // Select all helper
  const selectAll = useCallback(() => {
    setSelectedRestoreFiles(new Set(availableFiles.map((f) => f.filePath)));
    setSelectedDeleteFiles(new Set(createdFiles.map((f) => f.filePath)));
  }, [availableFiles, createdFiles]);

  // Select none helper
  const selectNone = useCallback(() => {
    setSelectedRestoreFiles(new Set());
    setSelectedDeleteFiles(new Set());
  }, []);

  const { selectedIndex } = useMenuListSelection({
    rows: fileItems,
    rowKey: (item) => item.filePath,
    anchorKey: fileItems[0]?.filePath ?? null,
    wrapAround: true,
    onSelect: toggleCurrentFile, // Enter key toggles selection
    onCancel,
    onAdditionalKey: (event) => {
      const char = plainChar(event);
      switch (char) {
        case ' ':
          toggleCurrentFile();
          return true;
        case 'a':
        case 'A':
          selectAll();
          return true;
        case 'n':
        case 'N':
          selectNone();
          return true;
        case 'r':
        case 'R':
          confirmRestore();
          return true;
        case 's':
        case 'S':
          onSkip();
          return true;
        default:
          return false;
      }
    },
  });

  // Keep ref in sync with selected index
  selectedIndexRef.current = selectedIndex;

  // Handle window scrolling
  useEffect(() => {
    if (selectedIndex < windowStart) {
      setWindowStart(selectedIndex);
    } else if (selectedIndex >= windowStart + VISIBLE_COUNT) {
      setWindowStart(selectedIndex - VISIBLE_COUNT + 1);
    }
  }, [selectedIndex, windowStart]);

  const visibleSlice = useMemo(() => {
    const end = Math.min(windowStart + VISIBLE_COUNT, fileItems.length);
    return fileItems.slice(windowStart, end);
  }, [fileItems, windowStart]);

  const selectedRestoreCount = selectedRestoreFiles.size;
  const selectedDeleteCount = selectedDeleteFiles.size;
  const totalAvailable = availableFiles.length;
  const totalCreated = createdFiles.length;
  const totalWithheld = evictedFiles.length;

  // No files to show
  if (fileItems.length === 0) {
    return (
      <MenuContainer title={t('common:fileRestoreMenu.title')}>
        <Text color={COLORS.warning}>
          {t('common:fileRestoreMenu.noFileChanges')}
        </Text>
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:fileRestoreMenu.pressEscContinue')}
          </Text>
        </Box>
      </MenuContainer>
    );
  }

  const startDisplay = fileItems.length === 0 ? 0 : windowStart + 1;
  const endDisplay = Math.min(windowStart + VISIBLE_COUNT, fileItems.length);

  return (
    <MenuContainer
      title={t('common:fileRestoreMenu.restoreTitle')}
      helpText={t('common:fileRestoreMenu.helpText', {
        start: startDisplay,
        end: endDisplay,
        total: fileItems.length,
      })}
      showDefaultHelp={false}
    >
      <Box marginBottom={1} flexDirection="column">
        {totalAvailable > 0 && (
          <Text>
            <Text color={COLORS.primary}>{selectedRestoreCount}</Text>{' '}
            {t('common:fileRestoreMenu.editedFilesStatus', {
              total: totalAvailable,
            })}{' '}
            <Text color={COLORS.success}>
              {t('common:fileRestoreMenu.restoration')}
            </Text>
            .
          </Text>
        )}
        {totalCreated > 0 && (
          <Text>
            <Text color={COLORS.primary}>{selectedDeleteCount}</Text>{' '}
            {t('common:fileRestoreMenu.createdFilesStatus', {
              total: totalCreated,
            })}{' '}
            <Text color={COLORS.error}>
              {t('common:fileRestoreMenu.deletion')}
            </Text>
            .
          </Text>
        )}
        {totalWithheld > 0 && (
          <Text color={COLORS.warning}>
            {t('common:fileRestoreMenu.evictedFiles', { count: totalWithheld })}
          </Text>
        )}
      </Box>

      <Box flexDirection="column">
        {visibleSlice.map((item, index) => {
          const globalIndex = windowStart + index;
          const isCursor = globalIndex === selectedIndex;

          if (item.type === 'available') {
            const checkMark = item.selected ? '[x]' : '[ ]';
            const cursorColor = isCursor ? COLORS.primary : undefined;

            return (
              <Box key={item.filePath} flexDirection="row">
                <Text color={cursorColor}>{isCursor ? '> ' : '  '}</Text>
                <Text color={cursorColor}>{checkMark} </Text>
                <Text color={cursorColor}>{item.displayPath}</Text>
                <Text color={COLORS.text.muted}>
                  {' '}
                  ({formatBytes(item.snapshot!.size)})
                </Text>
                <Text color={COLORS.success}>
                  {' '}
                  {t('common:fileRestoreMenu.restoreLabel')}
                </Text>
              </Box>
            );
          }

          if (item.type === 'created') {
            const checkMark = item.selected ? '[x]' : '[ ]';
            const cursorColor = isCursor ? COLORS.primary : undefined;

            return (
              <Box key={item.filePath} flexDirection="row">
                <Text color={cursorColor}>{isCursor ? '> ' : '  '}</Text>
                <Text color={cursorColor}>{checkMark} </Text>
                <Text color={cursorColor}>{item.displayPath}</Text>
                <Text color={COLORS.error}>
                  {' '}
                  {t('common:fileRestoreMenu.deleteLabel')}
                </Text>
              </Box>
            );
          }

          return (
            <Box key={item.filePath} flexDirection="row">
              <Text color={COLORS.text.muted}>{isCursor ? '> ' : '  '}</Text>
              <Text color={COLORS.text.muted} strikethrough>
                {item.displayPath}
              </Text>
              <Text color={COLORS.warning}> ({item.reason})</Text>
            </Box>
          );
        })}
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text color={COLORS.text.muted}>
          {t('common:fileRestoreMenu.pressApplyOrSkip')}
        </Text>
      </Box>
    </MenuContainer>
  );
}
