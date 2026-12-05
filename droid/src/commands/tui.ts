import { TuiDisplay } from '@factory/common/cli';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { defineCommand } from '@/commands/defineCommand';
import {
  TuiDisplayFallback,
  TuiDisplayNotice,
  TuiDisplaySwitch,
} from '@/commands/enums';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import type { TuiDisplayControl } from '@/components/types';
import { getEnv } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';
import { TuiDisplayLimit, TuiDisplaySource } from '@/telemetry/enums';
import {
  recordTuiDisplayLimit,
  recordTuiDisplaySwitch,
} from '@/telemetry/tuiDisplayMetrics';
import { isBrowserVscode } from '@/utils/clipboard';
import { canUseMouseReporting } from '@/utils/interactiveTerminalState';

/** The one-line notice for a launch that asked for fullscreen and runs in scrollback. */
export function getTuiDisplayFallbackNotice(
  fallback: TuiDisplayFallback
): string {
  const t = getI18n().t.bind(getI18n());
  if (fallback === TuiDisplayFallback.Unavailable) {
    return t('commands:slashMessages.tui.unavailable');
  }
  return getEnv().extras.disableMouse
    ? t('commands:slashMessages.tui.mouseDisabledAtLaunch')
    : t('commands:slashMessages.tui.noMouseAtLaunch');
}

/**
 * The display this session shows for `requested`, and why it refused
 * fullscreen. Fullscreen scrolls, selects and copies with the mouse, so a
 * terminal that can't report it stays in scrollback.
 */
export function resolveTuiDisplay(requested: TuiDisplay): {
  display: TuiDisplay;
  fallback?: TuiDisplayFallback;
} {
  if (requested === TuiDisplay.Fullscreen && !canUseMouseReporting()) {
    return {
      display: TuiDisplay.Scrollback,
      fallback: TuiDisplayFallback.NoMouse,
    };
  }
  return { display: requested };
}

/** Why a mid-session switch to fullscreen stays in scrollback. */
export function getTuiDisplayNoMouseNotice(): string {
  const t = getI18n().t.bind(getI18n());
  return getEnv().extras.disableMouse
    ? t('commands:slashMessages.tui.mouseDisabled')
    : t('commands:slashMessages.tui.noMouse');
}

/**
 * Switches the chat from `current` to `next` with `setDisplay` and saves
 * `next` at the user level, also when it is already shown, as a choice over
 * `--tui`. It changes nothing where {@link resolveTuiDisplay} refuses
 * fullscreen for want of the mouse.
 */
export function switchTuiDisplay(
  next: TuiDisplay,
  {
    current,
    source,
    setDisplay,
    onSwitch,
  }: {
    current: TuiDisplay;
    source: TuiDisplaySource.Command | TuiDisplaySource.Settings;
    /** False while Mission Control holds the screen. */
    setDisplay: (display: TuiDisplay) => boolean;
    onSwitch: (display: TuiDisplay) => void;
  }
): TuiDisplaySwitch {
  if (resolveTuiDisplay(next).fallback !== undefined) {
    recordTuiDisplayLimit(TuiDisplayLimit.NoMouse);
    return TuiDisplaySwitch.NoMouse;
  }
  if (next !== current && !setDisplay(next)) return TuiDisplaySwitch.Busy;
  getSettingsService().setTuiDisplay(next);
  if (next === current) return TuiDisplaySwitch.Unchanged;
  recordTuiDisplaySwitch(next, source);
  if (next === TuiDisplay.Fullscreen && isBrowserVscode()) {
    recordTuiDisplayLimit(TuiDisplayLimit.BrowserVscode);
  }
  onSwitch(next);
  return TuiDisplaySwitch.Switched;
}

/**
 * Saves `next` and switches to it, with a one-line notice, or says why it
 * stays. Shared by `/tui <display>` and the bare `/tui` picker.
 */
export function applyTuiDisplay(
  next: TuiDisplay,
  display: TuiDisplayControl,
  notify: (message: string, noticeKey?: TuiDisplayNotice) => void
): void {
  const t = getI18n().t.bind(getI18n());
  const result = display.set(next, TuiDisplaySource.Command);
  if (result === TuiDisplaySwitch.NoMouse) {
    notify(getTuiDisplayNoMouseNotice(), TuiDisplayNotice.NoMouse);
    return;
  }
  if (result === TuiDisplaySwitch.Busy) return;
  if (result === TuiDisplaySwitch.Unchanged) {
    notify(
      next === TuiDisplay.Fullscreen
        ? t('commands:slashMessages.tui.alreadyFullscreen')
        : t('commands:slashMessages.tui.alreadyScrollback')
    );
    return;
  }
  notify(
    next === TuiDisplay.Fullscreen
      ? t('commands:slashMessages.tui.fullscreen')
      : t('commands:slashMessages.tui.scrollback')
  );
}

export const tuiCommand: SlashCommand = defineCommand({
  name: 'tui',
  description: 'Switch between scrollback and fullscreen display',
  execute: (args: string[], context: CommandContext): CommandResult => {
    const notify = (message: string, noticeKey?: TuiDisplayNotice): void => {
      context.addEphemeralSystemMessage(message, {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
        noticeKey,
      });
    };
    const display = context.tuiDisplay;
    if (!display) return { handled: true };

    const next = Object.values(TuiDisplay).find(
      (value) => value === args[0]?.toLowerCase()
    );
    if (args.length === 1 && next) {
      applyTuiDisplay(next, display, notify);
      return { handled: true };
    }

    if (args.length > 0 || !context.showTuiDisplaySelector) {
      notify(getI18n().t('commands:slashMessages.tui.usage'));
    }
    context.showTuiDisplaySelector?.();
    return { handled: true };
  },
});
