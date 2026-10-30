import { Box, Text } from 'ink';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT } from '@/components/common/constants';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { TextInput } from '@/components/common/TextInput';
import { sanitizeHookDisplayText } from '@/components/hooks/sanitizeHookDisplayText';
import { HookEventName } from '@/hooks/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { HOOK_MANAGER_EVENTS } from '@/services/constants';
import { matchesHookMatcher } from '@/services/hook-matching';
import { getHooksManagerService } from '@/services/HooksManagerService';
import type { EditableHooksScope, HookCommandRecord } from '@/services/types';

interface HookEditorFlowProps {
  scope: EditableHooksScope;
  existingRecord: HookCommandRecord | null;
  onComplete: () => void;
  onCancel: () => void;
}

type EditField = 'matcher' | 'commandRegex' | 'command' | 'timeout';
type View = 'form' | 'event' | EditField;
type Row =
  | { id: 'event'; label: string }
  | { id: EditField; label: string }
  | { id: 'save'; label: string };

const MATCHER_EVENTS = new Set([
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.PreCompact,
  HookEventName.SessionStart,
]);
const COMMAND_FILTER_EVENTS = new Set([
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
]);

export function HookEditorFlow({
  scope,
  existingRecord,
  onComplete,
  onCancel,
}: HookEditorFlowProps) {
  const { t } = useTranslation();
  const [view, setView] = useState<View>('form');
  const [eventName, setEventName] = useState(
    existingRecord?.eventName ?? HookEventName.PreToolUse
  );
  const [matcher, setMatcher] = useState(existingRecord?.matcher ?? '');
  const [commandRegex, setCommandRegex] = useState(
    existingRecord?.commandRegex ?? ''
  );
  const [command, setCommand] = useState(existingRecord?.command ?? '');
  const [timeout, setTimeoutValue] = useState(
    existingRecord?.timeout?.toString() ?? ''
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const preservesExistingMatcher =
    eventName === existingRecord?.eventName &&
    existingRecord.matcher !== undefined;
  const showMatcher = MATCHER_EVENTS.has(eventName) || preservesExistingMatcher;
  const preservesExistingFilter =
    eventName === existingRecord?.eventName &&
    matcher === (existingRecord.matcher ?? '') &&
    existingRecord.commandRegex !== undefined;
  const showCommandRegex =
    preservesExistingFilter ||
    (COMMAND_FILTER_EVENTS.has(eventName) &&
      matchesHookMatcher(matcher.trim() || undefined, 'Execute', {
        logInvalidRegex: false,
      }));
  const rows = useMemo<Row[]>(() => {
    const result: Row[] = [
      { id: 'event', label: t('common:hooksManager.eventLabel') },
    ];
    if (showMatcher) {
      result.push({
        id: 'matcher',
        label: t('common:hooksManager.matcherLabel'),
      });
    }
    if (showCommandRegex) {
      result.push({
        id: 'commandRegex',
        label: t('common:hooksManager.commandFilterLabel'),
      });
    }
    result.push(
      { id: 'command', label: t('common:hooksManager.commandLabel') },
      { id: 'timeout', label: t('common:hooksManager.timeoutLabel') },
      { id: 'save', label: t('common:hooksManager.save') }
    );
    return result;
  }, [showCommandRegex, showMatcher, t]);

  const save = async () => {
    if (!command.trim()) {
      setError(t('common:hooksManager.commandRequired'));
      return;
    }
    const trimmedTimeout = timeout.trim();
    const parsedTimeout =
      trimmedTimeout.length > 0 ? Number(trimmedTimeout) : undefined;
    if (
      parsedTimeout !== undefined &&
      (!/^[1-9]\d*$/.test(trimmedTimeout) ||
        !Number.isSafeInteger(parsedTimeout))
    ) {
      setError(t('common:hooksManager.invalidTimeout'));
      return;
    }
    try {
      setSaving(true);
      setError(null);
      const input = {
        eventName,
        matcher: showMatcher && matcher.trim() ? matcher.trim() : undefined,
        commandRegex:
          showCommandRegex && commandRegex.trim()
            ? commandRegex.trim()
            : undefined,
        command: command.trim(),
        timeout: parsedTimeout,
      };
      if (existingRecord) {
        await getHooksManagerService().updateHook(scope, existingRecord, input);
      } else {
        await getHooksManagerService().addHook(scope, input);
      }
      onComplete();
    } catch (saveError) {
      logException(saveError, 'Failed to save hook command');
      setError(t('common:hooksManager.failedToSave'));
    } finally {
      setSaving(false);
    }
  };

  const { selectedIndex } = useMenuListSelection<Row>({
    rows,
    rowKey: (row) => row.id,
    anchorKey: rows[0]?.id ?? null,
    onSelect: (row) => {
      if (row.id === 'event') setView('event');
      else if (row.id === 'save') void save();
      else setView(row.id);
    },
    onCancel,
    isActive: view === 'form' && !saving,
  });

  const { selectedIndex: eventIndex } = useMenuListSelection<HookEventName>({
    rows: [...HOOK_MANAGER_EVENTS],
    rowKey: (event) => event,
    // Anchor on the currently chosen event so the picker opens on it.
    anchorKey:
      HOOK_MANAGER_EVENTS[
        Math.max(0, HOOK_MANAGER_EVENTS.indexOf(eventName))
      ] ?? null,
    onSelect: (event) => {
      setEventName(event);
      if (!MATCHER_EVENTS.has(event)) {
        setMatcher('');
        setCommandRegex('');
      }
      setView('form');
    },
    onCancel: () => setView('form'),
    isActive: view === 'event',
  });

  useKeypressHandler(
    (event) => {
      if (isKey(event, NamedKey.Escape)) setView('form');
    },
    { isActive: view !== 'form' && view !== 'event' }
  );

  const fieldValue = (field: EditField): string => {
    if (field === 'matcher') return sanitizeHookDisplayText(matcher || '*');
    if (field === 'commandRegex')
      return sanitizeHookDisplayText(
        commandRegex || t('common:hooksManager.none')
      );
    if (field === 'command')
      return sanitizeHookDisplayText(command || t('common:hooksManager.empty'));
    return timeout || t('common:hooksManager.defaultTimeout');
  };

  const activeValue =
    view === 'matcher'
      ? matcher
      : view === 'commandRegex'
        ? commandRegex
        : view === 'command'
          ? command
          : timeout;
  const activeSetter =
    view === 'matcher'
      ? setMatcher
      : view === 'commandRegex'
        ? setCommandRegex
        : view === 'command'
          ? setCommand
          : setTimeoutValue;

  return (
    <MenuContainer
      title={
        existingRecord
          ? t('common:hooksManager.editTitle')
          : t('common:hooksManager.addTitle')
      }
      helpText={
        view === 'form'
          ? t('common:hooksManager.helpEditor')
          : t('common:hooksManager.helpInput')
      }
      showDefaultHelp={false}
      minContentHeight={STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT}
    >
      <Text color={COLORS.text.muted}>
        {t('common:hooksManager.editingScope', { scope })}
      </Text>
      {view === 'event' ? (
        <Box marginTop={1} flexDirection="column">
          {HOOK_MANAGER_EVENTS.map((event, index) => (
            <Text
              key={event}
              color={index === eventIndex ? COLORS.primary : undefined}
            >
              {index === eventIndex ? '> ' : '  '}
              {event}
            </Text>
          ))}
        </Box>
      ) : view === 'form' ? (
        <Box marginTop={1} flexDirection="column">
          {rows.map((row, index) => (
            <Text
              key={row.id}
              color={index === selectedIndex ? COLORS.primary : undefined}
            >
              {index === selectedIndex ? '> ' : '  '}
              {row.label}
              {row.id === 'event'
                ? `: ${eventName}`
                : row.id === 'save'
                  ? ''
                  : `: ${fieldValue(row.id)}`}
            </Text>
          ))}
          <Box marginTop={1}>
            <Text color={COLORS.text.muted}>
              {t('common:hooksManager.commandSafetyHint')}
            </Text>
          </Box>
        </Box>
      ) : (
        <Box marginTop={1} flexDirection="column">
          <Text>
            {t(
              view === 'commandRegex'
                ? 'common:hooksManager.commandFilterLabel'
                : `common:hooksManager.${view}Label`
            )}
            :{' '}
            <TextInput
              value={sanitizeHookDisplayText(activeValue)}
              onChange={activeSetter}
              onSubmit={() => setView('form')}
              focus
            />
          </Text>
        </Box>
      )}
      {error && (
        <Box marginTop={1}>
          <Text color={COLORS.error}>{error}</Text>
        </Box>
      )}
    </MenuContainer>
  );
}
