import {
  HOOK_DEFAULT_TIMEOUT_SECONDS,
  HookSettingsIssueOutcome,
} from '@factory/common/settings';
import { DroidHookEventSchema } from '@factory/droid-sdk-core/protocol/droid';
import {
  formatHookSettingsIssue,
  isPluginOrigin,
} from '@factory/runtime/settings';
import { sanitizeTerminalText } from '@factory/utils/text';

import { getI18n } from '@/i18n';
import {
  bindAgentRuntimeScope,
  getAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { hookGroupFilters } from '@/services/hook-matching';
import { isRetiredCheckpointHookCommand } from '@/services/HookService';
import type { SettingsService } from '@/services/SettingsService';
import type {
  HookConfigContext,
  HookConfigSnapshot,
  HookConfigWatch,
} from '@/services/types';

import type { HookSettingsIssue } from '@factory/common/settings';
import type { DroidHookEvent } from '@factory/droid-sdk-core/protocol/droid';

/**
 * Settings refreshes arrive in bursts (one per changed settings folder, plus
 * a queued follow-up pass), so the watcher compares only after they settle.
 */
const HOOK_CHANGE_SETTLE_MS = 500;
const MAX_LISTED_HOOK_CHANGES = 10;

interface HookCommandEntry {
  /**
   * The entry as settings resolved it and the settings source it was read
   * from, so an edit to any field shows and an entry never matches an
   * identical one from another source. It holds everything the line shows.
   */
  key: string;
  /**
   * The entry for the notice: its event, filters, and source. Never its
   * command: a command can carry a credential, and the notice is persisted
   * and synced before the hook ever runs.
   */
  line: string;
}

/** An entry's line, naming where it was read from: its settings folder or level. */
function describeHookEntry(
  hook: string,
  { level, folderPath }: HookConfigSnapshot['levels'][number]
): string {
  const { t } = getI18n();
  const line =
    folderPath !== undefined
      ? t('common:hooks.configChange.inFolder', { hook, folder: folderPath })
      : t('common:hooks.configChange.inLevel', { hook, level });
  // Matchers and paths come from settings files, which are not terminal-safe.
  return sanitizeTerminalText(line, { stripSgr: true }).replaceAll('\n', ' ');
}

/**
 * The hook entries of the levels whose hooks run, per event in settings
 * order, leaving out groups and commands that never run.
 */
function listHookCommands(
  levels: HookConfigSnapshot['levels']
): Map<DroidHookEvent, HookCommandEntry[]> {
  return new Map(
    DroidHookEventSchema.options.map((event) => {
      const entries = levels.flatMap((source) =>
        (source.settings.hooks?.[event] ?? []).flatMap((group) => {
          const filters = hookGroupFilters(event, group);
          if (!filters) return [];
          const shown = [
            filters.matcher,
            filters.commandRegex && `/${filters.commandRegex}/`,
          ].filter(Boolean);
          const hook =
            shown.length > 0 ? `${event} (${shown.join(', ')})` : event;
          return group.hooks
            .filter((entry) => !isRetiredCheckpointHookCommand(entry.command))
            .map(({ type: _type, command, ...options }) => {
              // Settings may spell out the default timeout or leave it unset.
              if (options.timeout === HOOK_DEFAULT_TIMEOUT_SECONDS) {
                delete options.timeout;
              }
              return {
                key: JSON.stringify([
                  source.level,
                  source.folderPath,
                  event,
                  filters,
                  command,
                  options,
                ]),
                line: describeHookEntry(hook, source),
              };
            });
        })
      );
      return [event, entries] as const;
    })
  );
}

const HOOK_SETTINGS_ISSUE_KEYS = {
  [HookSettingsIssueOutcome.Ignored]: 'common:hooks.settingsIssue.ignored',
  [HookSettingsIssueOutcome.Defaulted]: 'common:hooks.settingsIssue.defaulted',
  [HookSettingsIssueOutcome.NeverMatches]:
    'common:hooks.settingsIssue.neverMatches',
} as const satisfies Record<HookSettingsIssueOutcome, string>;

/** One invalid hook settings entry and what loading did with it. */
export function describeHookSettingsIssue(
  issue: Readonly<HookSettingsIssue>
): string {
  return getI18n().t(HOOK_SETTINGS_ISSUE_KEYS[issue.outcome], {
    issue: formatHookSettingsIssue(issue),
  });
}

/** The hook entries the levels' settings sources ignored, in precedence order. */
export function listHookSettingsIssues(
  levels: HookConfigSnapshot['levels']
): HookSettingsIssue[] {
  return levels.flatMap(({ settings }) => settings.hookIssues ?? []);
}

function hookIssueKey({
  source,
  jsonPath,
  message,
  outcome,
}: Readonly<HookSettingsIssue>) {
  return JSON.stringify([source, jsonPath, message, outcome]);
}

function isSettingsLevel({
  origin,
}: HookConfigSnapshot['levels'][number]): boolean {
  return origin === undefined || !isPluginOrigin(origin);
}

/**
 * Describe how the resolved hook settings changed between two snapshots, or
 * return undefined when they hold the same entries in the same order, the
 * same hooksDisabled, and no newly reported invalid entry. Order matters:
 * dispatch acts on the first command that decides.
 */
export function describeHookConfigChange(
  previous: Readonly<HookConfigSnapshot>,
  next: Readonly<HookConfigSnapshot>
): string | undefined {
  const { t } = getI18n();
  // Plugin rows change when a plugin is installed, updated, moved, enabled,
  // or disabled, including by the install pass that runs after a session
  // starts. That is plugin management, not a hook settings edit, so it is
  // deliberately not announced; the plugin's hooks still load and run.
  const previousLevels = previous.levels.filter(isSettingsLevel);
  const nextLevels = next.levels.filter(isSettingsLevel);
  const before = listHookCommands(previousLevels);
  const after = listHookCommands(nextLevels);
  const changed: string[] = [];
  const removed: string[] = [];
  const added: string[] = [];
  const reordered: DroidHookEvent[] = [];
  for (const event of DroidHookEventSchema.options) {
    const previousEntries = before.get(event) ?? [];
    const nextEntries = after.get(event) ?? [];
    const unmatched = new Map<string, HookCommandEntry[]>();
    for (const entry of previousEntries) {
      const entries = unmatched.get(entry.key);
      if (entries) entries.push(entry);
      else unmatched.set(entry.key, [entry]);
    }
    const eventAdded = nextEntries.filter(
      (entry) => !unmatched.get(entry.key)?.pop()
    );
    const eventRemoved = [...unmatched.values()].flat();
    // An edit to a field the line does not show reads as one change.
    const addedLines = eventAdded.map((entry) => entry.line);
    for (const { line } of eventRemoved) {
      const index = addedLines.indexOf(line);
      if (index === -1) {
        removed.push(line);
      } else {
        changed.push(line);
        addedLines.splice(index, 1);
      }
    }
    added.push(...addedLines);
    if (
      eventAdded.length === 0 &&
      eventRemoved.length === 0 &&
      previousEntries.some((entry, i) => entry.key !== nextEntries[i].key)
    ) {
      reordered.push(event);
    }
  }
  const reported = new Set(
    listHookSettingsIssues(previousLevels).map(hookIssueKey)
  );
  const issues = [
    ...new Map(
      listHookSettingsIssues(nextLevels)
        .filter((issue) => !reported.has(hookIssueKey(issue)))
        .map((issue) => [hookIssueKey(issue), issue])
    ).values(),
  ];

  const disabled = next.hooksDisabled;
  const toggled = disabled !== previous.hooksDisabled;
  const changes = [
    ...(toggled
      ? [
          t(
            disabled
              ? 'common:hooks.configChange.disabled'
              : 'common:hooks.configChange.enabled'
          ),
        ]
      : []),
    ...issues.map(describeHookSettingsIssue),
    ...changed.map((hook) => t('common:hooks.configChange.changed', { hook })),
    ...removed.map((hook) => t('common:hooks.configChange.removed', { hook })),
    ...added.map((hook) => t('common:hooks.configChange.added', { hook })),
    ...reordered.map((event) =>
      t('common:hooks.configChange.reordered', { event })
    ),
  ];
  if (changes.length === 0) return undefined;

  const hidden = changes.length - MAX_LISTED_HOOK_CHANGES;
  return [
    t('common:hooks.configChange.title'),
    ...changes.slice(0, MAX_LISTED_HOOK_CHANGES).map((change) => `- ${change}`),
    ...(hidden > 0
      ? [`- ${t('common:hooks.configChange.more', { count: hidden })}`]
      : []),
  ].join('\n');
}

/**
 * Report each change to the hook settings `settingsService` resolves, from
 * any settings source, as one notice per settled burst. Comparisons run in
 * the runtime scope that created the watch, and only while that scope stays
 * active in the directory it was created in.
 */
export function watchHookConfigChanges(
  settingsService: SettingsService,
  onChange: (notice: string) => void
): HookConfigWatch {
  const read = (): HookConfigSnapshot => ({
    hooksDisabled: settingsService.getSettings().hooks?.hooksDisabled ?? false,
    levels: settingsService.getHookLevels(),
  });
  const isCurrent =
    getAgentRuntimeScope()?.captureWorkingDirectoryGeneration() ?? (() => true);
  let announced = read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let stopped = false;
  const compare = bindAgentRuntimeScope(() => {
    timer = undefined;
    if (stopped || !isCurrent()) return;
    const current = read();
    const notice = describeHookConfigChange(announced, current);
    announced = current;
    if (notice) onChange(notice);
  });
  const subscribe = () => {
    unsubscribe = settingsService.subscribeToEffectiveSettings(() => {
      if (!isCurrent()) return;
      clearTimeout(timer);
      timer = setTimeout(compare, HOOK_CHANGE_SETTLE_MS);
      timer.unref?.();
    });
  };
  /** Returns whether a comparison was waiting to run. */
  const pause = (): boolean => {
    unsubscribe?.();
    unsubscribe = undefined;
    const pending = timer !== undefined;
    clearTimeout(timer);
    timer = undefined;
    return pending;
  };
  subscribe();
  return {
    suspend() {
      if (stopped || !unsubscribe) return;
      if (pause()) compare();
    },
    resume() {
      if (stopped || unsubscribe) return;
      subscribe();
      compare();
    },
    stop() {
      stopped = true;
      pause();
    },
  };
}

/**
 * One session's hook watch across its transitions. Entering another settings
 * context swaps the effective hooks on purpose, so the replacement watch
 * starts from them silently; an edit made before a transition still reaches
 * the session it belongs to; nothing brings the watch back once closed.
 */
export class SessionHookConfigWatch {
  private watch:
    | (HookConfigContext & { readonly handle: HookConfigWatch })
    | undefined;

  /** Transitions in flight; the watch resumes after the last one. */
  private holds = 0;

  private closed = false;

  /** The session's settings context, or undefined while it has none. */
  private readonly context: () => HookConfigContext | undefined;

  private readonly onNotice: (notice: string) => void;

  constructor(
    context: () => HookConfigContext | undefined,
    onNotice: (notice: string) => void
  ) {
    this.context = context;
    this.onNotice = onNotice;
  }

  /**
   * Run a transition that may move the session to other settings without
   * announcing the destination as an edit: hold the watch across it (flushing
   * an edit that preceded it) and observe whatever context remains after it,
   * whether it succeeded or not.
   */
  async hold<T>(transition: () => Promise<T>): Promise<T> {
    if (this.holds++ === 0) this.watch?.handle.suspend();
    try {
      return await transition();
    } finally {
      if (--this.holds === 0) this.observe();
    }
  }

  close(): void {
    this.closed = true;
    this.stopWatch();
  }

  /** The retained watch when the context is unchanged, a fresh one when it moved. */
  private observe(): void {
    const context = this.closed ? undefined : this.context();
    if (!context) {
      this.stopWatch();
      return;
    }
    if (
      this.watch?.settingsService === context.settingsService &&
      this.watch.cwd === context.cwd
    ) {
      this.watch.handle.resume();
      return;
    }
    this.stopWatch();
    this.watch = {
      ...context,
      handle: watchHookConfigChanges(context.settingsService, this.onNotice),
    };
  }

  private stopWatch(): void {
    this.watch?.handle.stop();
    this.watch = undefined;
  }
}
