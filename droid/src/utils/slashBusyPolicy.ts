import { SlashCommandName } from '@factory/common/slash-commands';
import { assertNever } from '@factory/utils/errors';

import { SlashBusyDispatch } from '@/commands/enums';
import type { SlashCommand } from '@/commands/types';
import type { ConfirmInterruptPrompt } from '@/hooks/types';
import { getI18n } from '@/i18n';
import type {
  ChatDraftAttachments,
  ChatSubmitOptions,
  ImageAttachment,
} from '@/types/types';
import { buildChatDraftAttachments } from '@/utils/chatDraftAttachments';

/**
 * `confirm-interrupt` commands whose bare (no-argument) form is actually
 * `immediate`: bare `/cwd` (and its `/cd` alias) emits a current-directory
 * receipt, while the argument form mutates the run and must ask before
 * interrupting the turn. The static `busyBehavior` field cannot express this, so
 * it is resolved here at the dispatch point.
 */
const BARE_IMMEDIATE_CONFIRM_INTERRUPT_COMMANDS = new Set<string>([
  SlashCommandName.Cwd,
  SlashCommandName.Cd,
]);

/** Commands that start a compression; a second one is reported, not offered. */
const COMPRESS_COMMANDS = new Set<string>([
  SlashCommandName.Compact,
  SlashCommandName.Compress,
  SlashCommandName.Handoff,
]);

/**
 * Decide how a slash-command submission dispatches given the matched command
 * (or `undefined` when none owns the input), whether it carries arguments, and
 * whether the agent is currently running.
 */
export function decideSlashBusyDispatch(input: {
  command: SlashCommand | undefined;
  hasArgs: boolean;
  isAgentRunning: boolean;
  /** The run is a compression, which any client may have started. */
  isCompacting: boolean;
}): SlashBusyDispatch {
  const { command, hasArgs, isAgentRunning, isCompacting } = input;

  // Idle: the busy policy gates nothing — every submission takes the normal
  // idle dispatch path (an unknown `/command` falls through to the agent,
  // preserving pre-mission behavior).
  if (!isAgentRunning) {
    return SlashBusyDispatch.RunNow;
  }

  if (!command?.busyBehavior) {
    return SlashBusyDispatch.ErrorUnknown;
  }

  switch (command.busyBehavior) {
    case 'immediate':
      return SlashBusyDispatch.RunNow;
    case 'interrupt':
      return SlashBusyDispatch.Interrupt;
    case 'steer-or-queue':
      return SlashBusyDispatch.SteerOrQueue;
    case 'confirm-interrupt':
      // Stopping a running compression to start another would cancel work a
      // client (this one or another) already asked for.
      if (isCompacting && COMPRESS_COMMANDS.has(command.name.toLowerCase())) {
        return SlashBusyDispatch.AlreadyCompressing;
      }
      // Conversation/session mutators ask before interrupting the turn. The
      // sole exception is the bare `/cwd`/`/cd` current-directory receipt, which
      // mutates nothing and runs immediately over the live stream.
      return !hasArgs &&
        BARE_IMMEDIATE_CONFIRM_INTERRUPT_COMMANDS.has(
          command.name.toLowerCase()
        )
        ? SlashBusyDispatch.RunNow
        : SlashBusyDispatch.ConfirmInterrupt;
    case 'idle-only':
      // Idle-only commands have no bare-immediate form: mid-run they are always
      // blocked with a receipt and run only once the agent is idle. `/limits`
      // is `immediate` (it opens over the live stream); its own model-switching
      // action is busy-guarded separately in `handleLimitsSelect`.
      return SlashBusyDispatch.RejectBusy;
    default:
      return assertNever(command.busyBehavior);
  }
}

/**
 * Command names (lowercased, matching `SlashCommand.name`) whose confirm-interrupt
 * dialog folds in a data-loss/behavioral caveat (§4.1: one dialog, not two),
 * mapped to their warning i18n key. Commands absent here show only the prompt.
 * `/cd` and `/compress` reuse `/cwd`'s and `/compact`'s warnings (they are
 * pure aliases).
 */
const CONFIRM_INTERRUPT_WARNING_I18N_KEYS: Record<string, string> = {
  [SlashCommandName.New]: 'commands:slashMessages.confirmInterrupt.warning.new',
  [SlashCommandName.Clear]:
    'commands:slashMessages.confirmInterrupt.warning.clear',
  [SlashCommandName.Compact]:
    'commands:slashMessages.confirmInterrupt.warning.compact',
  [SlashCommandName.Compress]:
    'commands:slashMessages.confirmInterrupt.warning.compact',
  [SlashCommandName.RewindConversation]:
    'commands:slashMessages.confirmInterrupt.warning.rewindConversation',
  [SlashCommandName.Cwd]: 'commands:slashMessages.confirmInterrupt.warning.cwd',
  [SlashCommandName.Cd]: 'commands:slashMessages.confirmInterrupt.warning.cwd',
  [SlashCommandName.Logout]:
    'commands:slashMessages.confirmInterrupt.warning.logout',
};

/**
 * Confirm-interrupt commands (lowercased) that abandon the session's scheduled
 * loops when they run: `/new` and `/clear` replace the conversation, `/logout`
 * ends the session. Accepting the busy confirm runs them with
 * `busyInterruptConfirmed`, which skips their own scheduled-task-leave
 * warning — so the loop caveat is folded into the confirm dialog copy here to
 * keep the consent informed. `/handoff` still runs its own leave warning and is
 * deliberately absent. `/compact` and `/fork` keep the current session's
 * scheduled loops; `/fork` is `immediate` rather than `confirm-interrupt`.
 */
const LOOP_ABANDONING_CONFIRM_INTERRUPT_COMMANDS = new Set<string>([
  SlashCommandName.New,
  SlashCommandName.Clear,
  SlashCommandName.Logout,
]);

/**
 * Build the per-command confirm-interrupt dialog copy (§4.1): a message naming
 * the command ("stop the current run and run `/new`?") plus, where the command
 * carries a caveat, a folded warning line so the user sees a single dialog. When
 * the command abandons the session's scheduled loops and any are live, a loop
 * caveat is appended to that warning so the user is told the loops will stop.
 */
export function buildBusyConfirmInterruptPrompt(
  command: SlashCommand,
  options?: { scheduledLoopCount?: number }
): ConfirmInterruptPrompt {
  const i18n = getI18n();
  const name = command.name.toLowerCase();
  const message = i18n.t('commands:slashMessages.confirmInterrupt.prompt', {
    command: name,
  });
  const warningId = CONFIRM_INTERRUPT_WARNING_I18N_KEYS[name];
  const baseWarning = warningId ? i18n.t(warningId) : undefined;

  const scheduledLoopCount = options?.scheduledLoopCount ?? 0;
  const loopCaveat =
    LOOP_ABANDONING_CONFIRM_INTERRUPT_COMMANDS.has(name) &&
    scheduledLoopCount > 0
      ? scheduledLoopCount === 1
        ? i18n.t(
            'commands:slashMessages.confirmInterrupt.scheduledLoopWarning.single'
          )
        : i18n.t(
            'commands:slashMessages.confirmInterrupt.scheduledLoopWarning.multiple',
            { count: scheduledLoopCount }
          )
      : undefined;

  // The dialog renders `warning` as one line, so fold the caveat into a single
  // joined string (it stands alone when the command has no base warning).
  const warning = loopCaveat
    ? baseWarning
      ? `${baseWarning} ${loopCaveat}`
      : loopCaveat
    : baseWarning;

  return {
    message,
    warning,
  };
}

/**
 * Build the confirm-interrupt `perform` + `onDecline` pair for a submit-time
 * conversation/session mutator (§4.1). The submitted text and attachments are
 * snapshotted so they survive the confirm round-trip regardless of which branch
 * the user picks:
 *
 * - `perform` (accept) re-runs the command with the SAME text/images/files.
 *   Attachments are self-contained -- images carry inline base64 data and files
 *   carry inline document content -- so the temp-file cleanup `ChatInput` runs on
 *   submit-return never empties them.
 * - `onDecline` restores BOTH the text AND the attachments into the draft, so a
 *   declined confirm does not silently drop the images/files the user attached.
 */
export function buildBusyConfirmInterruptActions(params: {
  submittedText: string;
  images: ImageAttachment[] | undefined;
  options: ChatSubmitOptions | undefined;
  run: (
    text: string,
    images: ImageAttachment[] | undefined,
    options: ChatSubmitOptions | undefined
  ) => void;
  restoreText: (text: string) => void;
  restoreAttachments: (attachments: ChatDraftAttachments) => void;
}): { perform: () => void; onDecline: () => void } {
  const {
    submittedText,
    images,
    options,
    run,
    restoreText,
    restoreAttachments,
  } = params;
  return {
    perform: () => run(submittedText, images, options),
    onDecline: () => {
      restoreText(submittedText);
      restoreAttachments(
        buildChatDraftAttachments({
          images: images ?? [],
          files: options?.files ?? [],
        })
      );
    },
  };
}
