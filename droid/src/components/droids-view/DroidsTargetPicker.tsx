import { Box, Text } from 'ink';
import { useRef } from 'react';

import { type SandboxEnvironment } from '@factory/common/api/v0/environments';
import { SandboxEnvironmentStatus } from '@factory/common/api/v0/environments/enums';
import { WorktreeLifecycle } from '@factory/droid-sdk-core/protocol/droid';
import {
  getSandboxEnvironmentLaunchSource,
  isSandboxEnvironmentLaunchable,
} from '@factory/utils/computers';
import { assertNever } from '@factory/utils/errors';

import { COLORS } from '@/components/chat/themedColors';
import { TextInput } from '@/components/common/TextInput';
import {
  DROIDS_LIST_POINTER,
  DROIDS_MACHINE_GLYPH_SLOT,
  DROIDS_VIEW_CREATE_ROWS,
  DROIDS_VIEW_PICKER_COLUMN_MAX_WIDTH,
  DROIDS_VIEW_WORKTREE_OPTIONS,
} from '@/components/droids-view/constants';
import {
  DroidsTargetChip,
  FolderPickerItemKind,
  FolderPickerStatus,
  MachinePickerRowKind,
} from '@/components/droids-view/enums';
import type {
  DroidTemplateCatalog,
  FolderPickerDialog,
  FolderPickerItem,
  MachinePickerEntry,
  MachinePickerRow,
  MachinePickerSection,
  PickerWindow,
  PickerWindowOptions,
  TargetLineWorktree,
} from '@/components/droids-view/types';
import {
  getDroidMachineName,
  getDroidTargetKey,
  getFolderPickerItems,
  getMachineDaemonVersionLabel,
  getPickerVersionColumnWidth,
  getMachineFolderKindLabel,
  getMachineKindLabel,
  getMachinePickerCreateHost,
  getMachinePickerCreateLabel,
  getMachinePickerEntryKey,
  getMachineStateLabel,
  getPickerVisibleRows,
  isMachineLive,
  isMachineStartable,
  safeDroidText,
  windowPickerRows,
} from '@/components/droids-view/utils';
import { shortenHomePath } from '@/components/plugin/pluginDisplay';
import { Spinner } from '@/components/Spinner';
import { getI18n } from '@/i18n';
import { MachineKind, MachineState } from '@/services/machines/enums';
import type { MachineEntry } from '@/services/machines/types';
import {
  displayWidth,
  padEndByDisplayWidth,
  truncateEndByDisplayWidth,
} from '@/utils/displayWidth';
import { truncateMiddle } from '@/utils/truncate';

import type { ReactNode } from 'react';

/** The frame's border and title rows around a picker's list. */
const PICKER_FRAME_ROWS = 3;

/** A bordered picker: a title over its rows. Its keys show on the footer row. */
function PickerFrame({
  title,
  children,
}: {
  title: ReactNode;
  children: ReactNode;
}) {
  return (
    <Box
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={1}
      flexDirection="column"
    >
      <Text wrap="truncate-end">{title}</Text>
      {children}
    </Box>
  );
}

export function PickerRow({
  selected,
  muted,
  children,
}: {
  selected: boolean;
  muted?: boolean;
  children: ReactNode;
}) {
  return (
    <Text
      wrap="truncate-end"
      color={
        selected
          ? COLORS.primary
          : muted
            ? COLORS.text.muted
            : COLORS.text.primary
      }
    >
      {selected ? DROIDS_LIST_POINTER : '  '}
      {children}
    </Text>
  );
}

/** Widest the folder column grows before paths are cut. */
const FOLDER_COLUMN_MAX_WIDTH = 48;

function getTemplateProviderName(template: SandboxEnvironment): string {
  return safeDroidText(
    getSandboxEnvironmentLaunchSource(template).provider.name
  );
}

function machineGlyph(machine: MachineEntry): { glyph: string; color: string } {
  return isMachineLive(machine)
    ? { glyph: '●', color: COLORS.success }
    : { glyph: '○', color: COLORS.text.muted };
}

/** A picker's window, kept where it was between renders. */
function usePickerWindow<T>(
  rows: readonly T[],
  options: Omit<PickerWindowOptions<T>, 'previousStart'>
): PickerWindow<T> {
  const startRef = useRef(0);
  const pickerWindow = windowPickerRows(rows, {
    ...options,
    previousStart: startRef.current,
  });
  startRef.current = pickerWindow.start;
  return pickerWindow;
}

/**
 * The line under a scrolled picker counting the rows out of view. It stays,
 * blank, while only headings are hidden, so the picker keeps its height.
 */
function PickerHiddenRows({
  pickerWindow,
}: {
  pickerWindow: PickerWindow<unknown>;
}) {
  const t = getI18n().t;
  if (!pickerWindow.scrolled) return null;
  const parts = [
    pickerWindow.hiddenAbove > 0
      ? t('common:droidsView.pickerMoreAbove', {
          count: pickerWindow.hiddenAbove,
        })
      : undefined,
    pickerWindow.hiddenBelow > 0
      ? t('common:droidsView.pickerMoreBelow', {
          count: pickerWindow.hiddenBelow,
        })
      : undefined,
  ].filter((part) => part !== undefined);
  return (
    <Text color={COLORS.text.muted} wrap="truncate-end">
      {'  '}
      {parts.join('   ')}
    </Text>
  );
}

/**
 * The machine step: every machine with its state, some unable to start
 * droids, and rows that open the web app to create more.
 */
export function MachinePicker({
  machines,
  entries,
  favoriteKeys,
  templateCatalog,
  templatesEnabled,
  selectedIndex,
  width,
  maxHeight,
}: {
  machines: ReadonlyMap<string, MachineEntry>;
  /** From `getMachinePickerEntries`, favorites first. */
  entries: readonly MachinePickerEntry[];
  favoriteKeys: ReadonlySet<string>;
  templateCatalog: DroidTemplateCatalog;
  templatesEnabled: boolean;
  selectedIndex: number;
  width: number;
  /** Lines the whole picker may take. */
  maxHeight: number;
}) {
  const t = getI18n().t;
  const sectionOf = (entry: MachinePickerEntry): MachinePickerSection => {
    if (entry.kind === MachinePickerRowKind.Create) {
      return DROIDS_VIEW_CREATE_ROWS[entry.create].section;
    }
    return favoriteKeys.has(getDroidTargetKey(entry.target))
      ? 'favorite'
      : entry.target.kind;
  };
  const sectionHeadings = {
    favorite: t('common:droidsView.favoritesHeading'),
    machine: t('common:droidsView.machinesHeading'),
    template: t('common:droidsView.templatesHeading'),
  };
  const showHeadings =
    templatesEnabled ||
    entries.some((entry) => sectionOf(entry) === 'favorite');
  const templates = templatesEnabled ? templateCatalog.templates : [];
  const createLabels = entries.flatMap((entry) =>
    entry.kind === MachinePickerRowKind.Create
      ? [getMachinePickerCreateLabel(entry.create)]
      : []
  );
  const providerNames = new Set(templates.map(getTemplateProviderName));
  // Most organizations have one provider, so its name would repeat on every row.
  const showProviders = providerNames.size > 1;
  const nameWidth = Math.min(
    DROIDS_VIEW_PICKER_COLUMN_MAX_WIDTH,
    Math.max(
      0,
      ...[...machines.values()].map((machine) =>
        displayWidth(safeDroidText(machine.name))
      ),
      ...templates.map((template) =>
        displayWidth(safeDroidText(template.name))
      ),
      ...createLabels.map(displayWidth)
    )
  );
  const versionLabels = new Map(
    [...machines.values()].flatMap((machine) => {
      const label = getMachineDaemonVersionLabel(machine.daemonVersion);
      return label ? [[machine.id, label] as const] : [];
    })
  );
  // "This machine" already says it runs this TUI, so it needs no state.
  // Picking a paused machine wakes it to list its skills and commands.
  const machineState = (machine: MachineEntry) =>
    machine.kind === MachineKind.ThisMachine
      ? undefined
      : machine.state === MachineState.Paused
        ? t('common:droidsView.machineStatePausedWakesOnPick')
        : getMachineStateLabel(machine);
  const stateWidth = Math.max(
    0,
    ...[...machines.values()].map((machine) =>
      displayWidth(machineState(machine) ?? '')
    )
  );
  const kindWidth = Math.max(
    0,
    ...[...machines.values()].map((machine) =>
      displayWidth(getMachineKindLabel(machine))
    ),
    ...(showProviders
      ? [...providerNames].map((name) =>
          Math.min(DROIDS_VIEW_PICKER_COLUMN_MAX_WIDTH, displayWidth(name))
        )
      : [])
  );
  // A column of its own, so the kinds and providers still line up under
  // each other. It gives way before any state would be cut.
  const versionColumnWidth = getPickerVersionColumnWidth({
    versionLabels: [...versionLabels.values()],
    room: width - nameWidth - kindWidth - 12,
    trailingWidth: stateWidth,
  });
  const rows: MachinePickerRow[] = [];
  entries.forEach((entry, index) => {
    const previous = entries[index - 1];
    if (
      showHeadings &&
      (!previous || sectionOf(previous) !== sectionOf(entry))
    ) {
      rows.push({
        kind: MachinePickerRowKind.Heading,
        section: sectionOf(entry),
      });
    }
    rows.push({ ...entry, index });
  });
  const catalogLoading = templatesEnabled && templateCatalog.loading;
  const catalogError =
    templatesEnabled && !catalogLoading ? templateCatalog.error : undefined;
  const createHost = getMachinePickerCreateHost();
  const pickerWindow = usePickerWindow(rows, {
    selectedRow: rows.findIndex(
      (row) =>
        row.kind !== MachinePickerRowKind.Heading && row.index === selectedIndex
    ),
    visibleCount: getPickerVisibleRows(
      rows.length,
      maxHeight,
      PICKER_FRAME_ROWS + (catalogLoading || catalogError ? 1 : 0)
    ),
    isHeading: (row) => row.kind === MachinePickerRowKind.Heading,
  });
  return (
    <PickerFrame title={t('common:droidsView.machinePickerTitle')}>
      {pickerWindow.rows.map((row) => {
        if (row.kind === MachinePickerRowKind.Heading) {
          return (
            <Text key={`heading:${row.section}`} bold color={COLORS.text.muted}>
              {sectionHeadings[row.section]}
            </Text>
          );
        }
        if (row.kind === MachinePickerRowKind.Create) {
          return (
            <PickerRow
              key={getMachinePickerEntryKey(row)}
              selected={row.index === selectedIndex}
            >
              {'+ '}
              {padEndByDisplayWidth(
                truncateEndByDisplayWidth(
                  getMachinePickerCreateLabel(row.create),
                  nameWidth
                ),
                nameWidth
              )}
              {'  '}
              <Text color={COLORS.text.muted}>
                {t('common:droidsView.createOpensHost', { host: createHost })}
              </Text>
            </PickerRow>
          );
        }
        const { target, index } = row;
        if (target.kind === 'template') {
          const { template } = target;
          const ready = isSandboxEnvironmentLaunchable(template);
          const failed =
            template.status === SandboxEnvironmentStatus.Failed ||
            getSandboxEnvironmentLaunchSource(template).unavailable === true;
          // Only a template that can't start yet says so; Ready goes unsaid.
          const status = ready
            ? undefined
            : failed
              ? t('common:droidsView.templateFailed')
              : t('common:droidsView.templateBuilding');
          const name = truncateEndByDisplayWidth(
            safeDroidText(template.name),
            nameWidth
          );
          return (
            <PickerRow
              key={`template:${template.id}`}
              selected={index === selectedIndex}
              muted={!ready}
            >
              {DROIDS_MACHINE_GLYPH_SLOT}
              {showProviders || status
                ? padEndByDisplayWidth(name, nameWidth)
                : name}
              {showProviders ? (
                <Text color={COLORS.text.muted}>
                  {' '.repeat(versionColumnWidth)}
                  {'  '}
                  {padEndByDisplayWidth(
                    truncateEndByDisplayWidth(
                      getTemplateProviderName(template),
                      kindWidth
                    ),
                    kindWidth
                  )}
                </Text>
              ) : null}
              {status ? (
                <Text color={failed ? COLORS.error : COLORS.text.muted}>
                  {'  '}
                  {status}
                </Text>
              ) : null}
            </PickerRow>
          );
        }
        const machine = machines.get(target.machineId);
        if (!machine) return null;
        const { glyph, color } = machineGlyph(machine);
        const state = machineState(machine);
        return (
          <PickerRow
            key={machine.id}
            selected={index === selectedIndex}
            muted={!isMachineStartable(machine)}
          >
            <Text color={color}>{glyph}</Text>{' '}
            {padEndByDisplayWidth(
              truncateEndByDisplayWidth(safeDroidText(machine.name), nameWidth),
              nameWidth
            )}
            {versionColumnWidth > 0 ? (
              <Text color={COLORS.text.muted}>
                {' '}
                {padEndByDisplayWidth(
                  versionLabels.get(machine.id) ?? '',
                  versionColumnWidth - 1
                )}
              </Text>
            ) : null}
            {'  '}
            <Text color={COLORS.text.muted}>
              {state
                ? `${padEndByDisplayWidth(getMachineKindLabel(machine), kindWidth)}  ${truncateEndByDisplayWidth(
                    state,
                    Math.max(
                      1,
                      width - nameWidth - versionColumnWidth - kindWidth - 12
                    )
                  )}`
                : getMachineKindLabel(machine)}
            </Text>
          </PickerRow>
        );
      })}
      <PickerHiddenRows pickerWindow={pickerWindow} />
      {catalogLoading ? (
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {t('common:droidsView.templatesLoading')}
        </Text>
      ) : catalogError ? (
        <Text color={COLORS.error} wrap="truncate-end">
          {t('common:droidsView.templatesLoadFailed', {
            error: safeDroidText(catalogError),
          })}
        </Text>
      ) : null}
    </PickerFrame>
  );
}

/**
 * A folder list's visible rows, starting at `windowStart`, without a frame.
 * All of `items` size the path column, so it keeps its width as rows scroll.
 */
export function FolderPickerRows({
  items,
  visibleItems,
  windowStart,
  selectedIndex,
  machineName,
}: {
  items: readonly FolderPickerItem[];
  visibleItems: readonly FolderPickerItem[];
  windowStart: number;
  selectedIndex: number;
  machineName: string;
}) {
  const t = getI18n().t;
  const paths = items.map((item) =>
    item.kind === FolderPickerItemKind.Folder
      ? safeDroidText(shortenHomePath(item.folder.path))
      : ''
  );
  const pathWidth = Math.min(
    FOLDER_COLUMN_MAX_WIDTH,
    Math.max(0, ...paths.map((path) => displayWidth(path)))
  );
  return (
    <>
      {visibleItems.map((item, offset) => {
        const index = windowStart + offset;
        const selected = index === selectedIndex;
        if (item.kind === FolderPickerItemKind.TypePath) {
          return (
            <PickerRow key="type-path" selected={selected}>
              {t('common:droidsView.folderTypePath')}
            </PickerRow>
          );
        }
        if (item.kind === FolderPickerItemKind.Wake) {
          return (
            <PickerRow key="wake" selected={selected}>
              {t('common:droidsView.folderWake', { machine: machineName })}
            </PickerRow>
          );
        }
        return (
          <PickerRow key={item.folder.path} selected={selected}>
            {padEndByDisplayWidth(
              truncateEndByDisplayWidth(paths[index] ?? '', pathWidth),
              pathWidth
            )}
            {'  '}
            <Text color={COLORS.text.muted}>
              {getMachineFolderKindLabel(item.folder.kind)}
            </Text>
          </PickerRow>
        );
      })}
    </>
  );
}

/** The folder step for one machine, or the path being typed for it. */
export function FolderPicker({
  dialog,
  machine,
  maxHeight,
  onTypedPathChange,
  onTypedPathSubmit,
}: {
  dialog: FolderPickerDialog;
  machine: MachineEntry | undefined;
  /** Lines the whole picker may take. */
  maxHeight: number;
  onTypedPathChange: (value: string) => void;
  onTypedPathSubmit: (value: string) => void;
}) {
  const t = getI18n().t;
  const items = getFolderPickerItems(dialog, machine);
  const pickerWindow = usePickerWindow(items, {
    selectedRow: dialog.selectedIndex,
    visibleCount: getPickerVisibleRows(
      items.length,
      maxHeight,
      PICKER_FRAME_ROWS
    ),
  });
  const name = getDroidMachineName(dialog.machineId, machine);
  const title = (
    <>
      {t('common:droidsView.folderPickerTitle', { machine: name })}
      {machine?.state === MachineState.Paused ? (
        <Text color={COLORS.text.muted}>
          {'  '}
          {t('common:droidsView.machineStatePausedShort')}
        </Text>
      ) : null}
    </>
  );
  if (dialog.typedPath) {
    const { typedPath } = dialog;
    return (
      <PickerFrame title={title}>
        <Box>
          <Text color={COLORS.text.muted}>{'> '}</Text>
          <TextInput
            value={typedPath.value}
            onChange={onTypedPathChange}
            onSubmit={onTypedPathSubmit}
            focus={!typedPath.checking}
          />
        </Box>
        {typedPath.error ? (
          <Text color={COLORS.error} wrap="truncate-end">
            {typedPath.error}
          </Text>
        ) : null}
      </PickerFrame>
    );
  }
  if (dialog.status !== FolderPickerStatus.Ready) {
    return (
      <PickerFrame title={title}>
        <Text
          color={
            dialog.status === FolderPickerStatus.Failed
              ? COLORS.error
              : COLORS.text.muted
          }
          wrap="truncate-end"
        >
          {dialog.status === FolderPickerStatus.Failed
            ? t('common:droidsView.folderListFailed', {
                machine: name,
                error: safeDroidText(dialog.error ?? ''),
              })
            : t('common:droidsView.folderLoading')}
        </Text>
      </PickerFrame>
    );
  }
  return (
    <PickerFrame title={title}>
      <FolderPickerRows
        items={items}
        visibleItems={pickerWindow.rows}
        windowStart={pickerWindow.start}
        selectedIndex={dialog.selectedIndex}
        machineName={name}
      />
      <PickerHiddenRows pickerWindow={pickerWindow} />
    </PickerFrame>
  );
}

export function getWorktreeOption(lifecycle: WorktreeLifecycle | undefined): {
  label: string;
  description: string | undefined;
} {
  const t = getI18n().t;
  switch (lifecycle) {
    case undefined:
      return {
        label: t('common:droidsView.worktreeChipOff'),
        description: undefined,
      };
    case WorktreeLifecycle.Ephemeral:
      return {
        label: t('common:droidsView.worktreeOptionEphemeral'),
        description: t('common:droidsView.worktreeEphemeralDescription'),
      };
    case WorktreeLifecycle.Persistent:
      return {
        label: t('common:droidsView.worktreeOptionPersistent'),
        description: t('common:droidsView.worktreePersistentDescription'),
      };
    default:
      return assertNever(lifecycle);
  }
}

/**
 * The worktree options, without a frame: none, or a new one that is cleaned
 * up or kept. `selectedIndex` is into `DROIDS_VIEW_WORKTREE_OPTIONS`.
 */
export function WorktreeOptionRows({
  selectedIndex,
}: {
  selectedIndex: number;
}) {
  const options = DROIDS_VIEW_WORKTREE_OPTIONS.map(getWorktreeOption);
  const labelWidth = Math.max(
    0,
    ...options.map(({ label }) => displayWidth(label))
  );
  return (
    <>
      {options.map(({ label, description }, index) => (
        <PickerRow key={label} selected={index === selectedIndex}>
          {description ? padEndByDisplayWidth(label, labelWidth) : label}
          {description ? (
            <Text color={COLORS.text.muted}>
              {'  '}
              {description}
            </Text>
          ) : null}
        </PickerRow>
      ))}
    </>
  );
}

/** The worktree step: none, or a new one that is cleaned up or kept. */
export function WorktreePicker({
  machineName,
  folder,
  selectedIndex,
}: {
  machineName: string;
  folder: string;
  selectedIndex: number;
}) {
  const t = getI18n().t;
  return (
    <PickerFrame
      title={t('common:droidsView.worktreePickerTitle', {
        folder,
        machine: machineName,
      })}
    >
      <WorktreeOptionRows selectedIndex={selectedIndex} />
    </PickerFrame>
  );
}

const MACHINE_SLOT = '\u0001';
const FOLDER_SLOT = '\u0002';
const SLOT_PATTERN = new RegExp(`([${MACHINE_SLOT}${FOLDER_SLOT}])`);
/** Below this, the change hint gives its room to the folder. */
const TARGET_FOLDER_MIN_WIDTH = 16;
/** The machine name gives up room down to this before the folder drops below its minimum. */
const TARGET_MACHINE_MIN_WIDTH = 8;
/** The narrowest `truncateMiddle` keeps any text of. */
const TRUNCATED_MIN_WIDTH = 4;

const targetChip = (value: string) => ` ${value} ▾ `;

function getTargetLineParts(): string[] {
  return getI18n()
    .t('common:droidsView.targetLine', {
      machine: MACHINE_SLOT,
      folder: FOLDER_SLOT,
    })
    .split(SLOT_PATTERN);
}

/** The target line's chips in the order they're shown, which ← and → follow. */
export function getTargetLineChips({
  template,
  worktree,
}: {
  template: boolean;
  worktree: boolean;
}): DroidsTargetChip[] {
  if (template) return [DroidsTargetChip.Machine];
  const place = getTargetLineParts().flatMap((part) =>
    part === MACHINE_SLOT
      ? [DroidsTargetChip.Machine]
      : part === FOLDER_SLOT
        ? [DroidsTargetChip.Folder]
        : []
  );
  return worktree ? [...place, DroidsTargetChip.Worktree] : place;
}
const WORKTREE_SEPARATOR = ' · ';

/** The worktree chip's text: no `▾` when it opens nothing, a spinner's column while checking. */
function worktreeChipText(worktree: TargetLineWorktree): string {
  if (worktree.checking) return `   ${worktree.label} `;
  return worktree.unavailable
    ? ` ${worktree.label} `
    : targetChip(worktree.label);
}

/**
 * The row naming where new droids start. The machine, folder and worktree
 * sit on chips so they read as controls even when the row isn't focused;
 * the focused row marks the chip Enter opens. The translation decides the
 * order of machine and folder, so they're put in by slot. A long folder is
 * shortened in the middle so the chips and the hint stay on the row.
 */
export function TargetLine({
  machineName,
  folder,
  focused,
  selectedChip = DroidsTargetChip.Machine,
  worktree,
  changeHint,
  width,
  template = false,
}: {
  machineName: string;
  folder: string;
  focused: boolean;
  /** The chip Enter opens while the row is focused. */
  selectedChip?: DroidsTargetChip;
  /** Unset where new droids can't start in a new worktree. */
  worktree?: TargetLineWorktree;
  changeHint: string | undefined;
  width: number;
  template?: boolean;
}) {
  const t = getI18n().t;
  if (template) {
    return (
      <Text
        wrap="truncate-end"
        color={focused ? COLORS.primary : COLORS.text.muted}
      >
        {focused ? DROIDS_LIST_POINTER : '  '}
        {t('common:droidsView.templateTarget', { environment: machineName })}
      </Text>
    );
  }
  const parts = getTargetLineParts();
  const worktreeNote = worktree?.note ? `  ${worktree.note}` : '';
  const fixedWidth =
    2 +
    parts.reduce(
      (sum, part) =>
        sum +
        displayWidth(
          part === MACHINE_SLOT || part === FOLDER_SLOT ? targetChip('') : part
        ),
      0
    ) +
    (worktree
      ? displayWidth(WORKTREE_SEPARATOR) +
        displayWidth(worktreeChipText(worktree)) +
        displayWidth(worktreeNote)
      : 0);
  const machineWidth = displayWidth(machineName);
  const hintText = changeHint ? `   ${changeHint}` : '';
  const hint =
    width - fixedWidth - machineWidth - displayWidth(hintText) >=
    TARGET_FOLDER_MIN_WIDTH
      ? hintText
      : '';
  // The machine and folder shrink to fit, so the trailing worktree chip,
  // the only way to change it, stays on the row.
  const namesWidth = width - fixedWidth - displayWidth(hint);
  const shownMachine = truncateMiddle(
    machineName,
    Math.max(
      TARGET_MACHINE_MIN_WIDTH,
      Math.min(machineWidth, namesWidth - TARGET_FOLDER_MIN_WIDTH)
    )
  );
  const shownFolder = truncateMiddle(
    folder,
    Math.max(TRUNCATED_MIN_WIDTH, namesWidth - displayWidth(shownMachine))
  );
  const words = focused ? COLORS.text.primary : COLORS.text.muted;
  const worktreeSelected =
    focused && selectedChip === DroidsTargetChip.Worktree;
  return (
    <Text wrap="truncate-end">
      <Text color={focused ? COLORS.primary : COLORS.text.muted}>
        {focused ? DROIDS_LIST_POINTER : '  '}
      </Text>
      {parts.map((part, index) => {
        if (part !== MACHINE_SLOT && part !== FOLDER_SLOT) {
          return (
            <Text key={index} color={words}>
              {part}
            </Text>
          );
        }
        const isMachine = part === MACHINE_SLOT;
        const chip = targetChip(isMachine ? shownMachine : shownFolder);
        const selected =
          focused &&
          selectedChip ===
            (isMachine ? DroidsTargetChip.Machine : DroidsTargetChip.Folder);
        return (
          <Text
            key={index}
            bold={selected}
            color={selected ? COLORS.primary : COLORS.text.primary}
            backgroundColor={COLORS.text.userBg}
          >
            {chip}
          </Text>
        );
      })}
      {worktree ? (
        <>
          <Text color={words}>{WORKTREE_SEPARATOR}</Text>
          <Text
            bold={worktreeSelected}
            color={
              worktreeSelected
                ? COLORS.primary
                : worktree.unavailable
                  ? COLORS.text.muted
                  : COLORS.text.primary
            }
            backgroundColor={COLORS.text.userBg}
          >
            {worktree.checking ? (
              <>
                {' '}
                <Spinner /> {worktree.label}{' '}
              </>
            ) : (
              worktreeChipText(worktree)
            )}
          </Text>
          {worktreeNote ? (
            <Text color={COLORS.text.muted}>{worktreeNote}</Text>
          ) : null}
        </>
      ) : null}
      {hint ? <Text color={COLORS.text.muted}>{hint}</Text> : null}
    </Text>
  );
}
