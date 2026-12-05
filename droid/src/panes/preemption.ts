import { SlashCommandName } from '@factory/common/slash-commands';

import { getI18n } from '@/i18n';
import { PaneKind, PanePriority } from '@/panes/enums';
import { PANE_REGISTRY } from '@/panes/registry';
import type { ReservedSurfaceState } from '@/panes/types';

/**
 * System-initiated preemption of command panes (architecture §4, invariant
 * reserved > command). When a reserved surface needs the input slot while a
 * command pane is open, the command pane is closed, with a one-line receipt
 * unless its state outlives it, and is NOT restored after the reserved surface
 * resolves (manual reopen only).
 *
 * The reserved surfaces still render through the app's fallback ternary (tool
 * approval, AskUser, file-restore, mission-onboarding) or their own panes
 * (token-limit -> Limits, IDE prompt -> Ide, folder-trust), so this module only
 * decides whether an open command pane must yield the slot and what receipt to
 * record. The actual close reuses `usePaneController.closePane(Preempted)`,
 * which fires `onPaneClose(pane, Preempted)` so the app-level dispatcher clears
 * the command pane's backing state (the reverse-sync from m1-review-pane-hook).
 */

// The slash-command name for every pane kind (the string after the `/` in a
// receipt). Command panes map to their SlashCommandName so the coupling stays
// explicit (e.g. Rewind -> /rewind-conversation, not /rewind); the
// reserved/confirm kinds that never reach a receipt keep their literal kind
// value. Exhaustive Record<PaneKind, _> so adding a pane kind is a type error.
const PANE_COMMAND_LABELS: Record<PaneKind, string> = {
  [PaneKind.ToolApproval]: 'tool-approval',
  [PaneKind.AskUser]: 'ask-user',
  [PaneKind.TokenLimit]: 'token-limit',
  [PaneKind.FolderTrust]: 'folder-trust',
  [PaneKind.IdePrompt]: 'ide-prompt',
  [PaneKind.FileRestore]: 'file-restore',
  [PaneKind.MissionOnboarding]: 'mission-onboarding',
  [PaneKind.Account]: SlashCommandName.Account,
  [PaneKind.Status]: SlashCommandName.Status,
  [PaneKind.Bug]: SlashCommandName.Bug,
  [PaneKind.Cost]: SlashCommandName.Cost,
  [PaneKind.Context]: SlashCommandName.Context,
  [PaneKind.Stats]: SlashCommandName.Stats,
  [PaneKind.SettingsDebug]: SlashCommandName.SettingsDebug,
  [PaneKind.Diagnostics]: SlashCommandName.Diagnostics,
  [PaneKind.Help]: SlashCommandName.Help,
  [PaneKind.Shortcuts]: 'shortcuts',
  [PaneKind.Model]: SlashCommandName.Model,
  [PaneKind.Themes]: SlashCommandName.Themes,
  [PaneKind.Copy]: SlashCommandName.Copy,
  [PaneKind.Language]: SlashCommandName.Language,
  [PaneKind.TuiDisplay]: SlashCommandName.Tui,
  [PaneKind.Login]: SlashCommandName.Login,
  [PaneKind.Rewind]: SlashCommandName.RewindConversation,
  [PaneKind.Tree]: SlashCommandName.Tree,
  [PaneKind.Limits]: SlashCommandName.Limits,
  [PaneKind.Ide]: SlashCommandName.Ide,
  [PaneKind.Btw]: SlashCommandName.Btw,
  [PaneKind.Compress]: SlashCommandName.Compact,
  [PaneKind.ArchiveConfirm]: SlashCommandName.Archive,
  [PaneKind.ExitConfirm]: SlashCommandName.Quit,
  [PaneKind.ConfirmInterrupt]: 'confirm-interrupt',
  [PaneKind.Sessions]: SlashCommandName.Sessions,
  [PaneKind.Missions]: SlashCommandName.Missions,
  [PaneKind.MissionRoster]: 'mission-roster',
  [PaneKind.Mcp]: SlashCommandName.Mcp,
  [PaneKind.Hooks]: SlashCommandName.Hooks,
  [PaneKind.Skills]: SlashCommandName.Skills,
  [PaneKind.Droids]: SlashCommandName.Droids,
  [PaneKind.Plugins]: SlashCommandName.Plugins,
  [PaneKind.Commands]: SlashCommandName.Commands,
  [PaneKind.Settings]: SlashCommandName.Settings,
  [PaneKind.CustomModels]: SlashCommandName.Settings,
  [PaneKind.Review]: SlashCommandName.Review,
  [PaneKind.CreateSkill]: SlashCommandName.CreateSkill,
  [PaneKind.Loop]: SlashCommandName.Loop,
  [PaneKind.Automations]: SlashCommandName.Automations,
};

/** The slash-command label shown for a closed command pane in its receipt. */
export function getPaneCommandLabel(kind: PaneKind): string {
  return `/${PANE_COMMAND_LABELS[kind]}`;
}

/**
 * The one-line receipt recorded when a reserved surface preempts a command
 * pane. The command label stays a literal slash-command name; only the
 * connector and reason are localized.
 */
export function formatPanePreemptionReceipt(
  closedKind: PaneKind,
  reason: string
): string {
  return getI18n().t('common:panes.preemptionReceipt', {
    label: getPaneCommandLabel(closedKind),
    reason,
  });
}

/**
 * Whether a command pane that loses the slot, to another pane or to a reserved
 * surface, records a transcript receipt. A pane whose state outlives it
 * reopens as it was left, so its eviction loses nothing to record.
 */
export function recordsEvictionReceipt(kind: PaneKind): boolean {
  return PANE_REGISTRY[kind].stateOutlivesPane !== true;
}

interface ReservedPreemption {
  /** Human-readable reason recorded in the preemption receipt. */
  reason: string;
  /**
   * The command-priority pane this reserved surface legitimately opens for the
   * dual-use kinds (token-limit -> Limits, IDE prompt -> Ide). That pane is
   * exempt from preemption so the surface never closes its own UI; any OTHER
   * open command pane still yields.
   */
  ownPaneKind?: PaneKind;
}

/**
 * Resolve which pending reserved surface owns the slot, in priority order
 * (the fallback ternary / architecture §4 order). Returns null when nothing is
 * pending.
 */
export function resolveReservedPreemption(
  state: ReservedSurfaceState
): ReservedPreemption | null {
  const i18n = getI18n();
  if (state.toolApproval) {
    return { reason: i18n.t('common:panes.preemptionReason.approvalRequired') };
  }
  if (state.askUser) {
    return { reason: i18n.t('common:panes.preemptionReason.responseRequired') };
  }
  if (state.tokenLimit) {
    return {
      reason: i18n.t('common:panes.preemptionReason.usageLimitReached'),
      ownPaneKind: PaneKind.Limits,
    };
  }
  if (state.idePrompt) {
    return {
      reason: i18n.t('common:panes.preemptionReason.ideSetupRequired'),
      ownPaneKind: PaneKind.Ide,
    };
  }
  if (state.folderTrust) {
    return {
      reason: i18n.t('common:panes.preemptionReason.folderTrustRequired'),
    };
  }
  if (state.fileRestore) {
    return {
      reason: i18n.t('common:panes.preemptionReason.fileRestoreRequired'),
    };
  }
  if (state.missionOnboarding) {
    return {
      reason: i18n.t('common:panes.preemptionReason.missionOnboardingRequired'),
    };
  }
  return null;
}

/**
 * Decide whether the currently active pane must be preempted for a pending
 * reserved surface, and the receipt to record if so. Returns null when there is
 * nothing to preempt: no active pane, the active pane is itself reserved (a
 * command pane cannot displace it, and a reserved surface never preempts another
 * reserved pane), no reserved surface is pending, or the active pane is the
 * pending surface's own dual-use pane.
 */
export function resolvePanePreemption(args: {
  activePane: { kind: PaneKind; priority: PanePriority } | null;
  reserved: ReservedSurfaceState;
}): { receipt: string; closedKind: PaneKind } | null {
  const { activePane, reserved } = args;
  if (!activePane || activePane.priority !== PanePriority.Command) {
    return null;
  }
  const preemption = resolveReservedPreemption(reserved);
  if (!preemption) {
    return null;
  }
  if (preemption.ownPaneKind === activePane.kind) {
    return null;
  }
  return {
    receipt: formatPanePreemptionReceipt(activePane.kind, preemption.reason),
    closedKind: activePane.kind,
  };
}
