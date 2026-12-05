import { MissionV2SessionKind } from '@factory/common/session';
import {
  SYSTEM_NOTIFICATION_START,
  SYSTEM_NOTIFICATION_END,
} from '@factory/droid-sdk-core/protocol/droid';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logException } from '@factory/logging';
import {
  getMissionV2SessionTagMetadata,
  hasMissionV2SessionTag,
  isMissionV2LedgerOn,
  missionV2LedgerPatch,
} from '@factory/utils/session';
import { findSkillTokens, sanitizeSkillName } from '@factory/utils/skills';

import { getSkillSlashCommandMenuGroup } from '@/commands/slashCommandMenuGroups';
import type {
  CommandResult,
  DeferredPromptResolveContext,
  SlashCommand,
} from '@/commands/types';
import { isAirgapEnabled } from '@/environment';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  activateMigration,
  getMigrationPaths,
  getMigrationRecord,
} from '@/services/migration/store';
import { isMissionV1Session } from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getAllSkills } from '@/skills/builtin';
import {
  activateReviewSkillGuidelines,
  injectShallowSecurityReviewAirgapContext,
} from '@/skills/review/customGuidelines';
import { SkillActivationSource } from '@/telemetry/enums';
import { recordSkillActivation } from '@/telemetry/skillActivation';
import { trackSkillUsage } from '@/telemetry/trackSkillUsage';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

import type { Skill } from '@factory/common/settings';

type EmbeddedSkillCommandResolution =
  | { status: 'unresolved' }
  | { status: 'failed'; commandName: string }
  | { status: 'resolved'; messageText: string; shouldRunAgent: boolean };

const NOTICE_OPTIONS = {
  messageType: MessageType.Text,
  visibility: MessageVisibility.UserOnly,
} as const;

// The command's name reads like a request to migrate something, so each note
// says it only turns on Ledger. The note follows the user's text in an
// embedded prompt and precedes it otherwise, so none says where that text is.
const LEDGER_TURNED_ON_PROMPT =
  "The user typed /migrate. That is only the command that turns on Ledger for this workstream, so its name says nothing about the task. Ledger is now on, so follow the Ledger instructions from here. Any other text in the user's message is the request. If there is none, carry on with this conversation's task under Ledger from where we are; if there is no task yet, reply with only one short question asking what they'd like to take on, without mentioning Ledger, and don't investigate or use AskUser until they answer.";
const LEDGER_ALREADY_ON_PROMPT =
  "The user typed /migrate, the command that turns on Ledger, but Ledger was already on for this workstream, so nothing changed. Its name says nothing about the task. Any other text in the user's message is the request.";

function removeTokens(
  text: string,
  tokens: readonly { start: number; end: number }[]
): string {
  return tokens.reduceRight(
    (rest, { start, end }) => rest.slice(0, start) + rest.slice(end),
    text
  );
}

export function isUserInvocableSkill(skill: Skill): boolean {
  return (
    skill.validationResult.valid &&
    skill.metadata.enabled !== false &&
    skill.metadata.userInvocable !== false
  );
}

export async function resolveEmbeddedSkillCommands({
  commands,
  context,
  promptText,
}: {
  commands: readonly SlashCommand[];
  context: DeferredPromptResolveContext;
  promptText: string;
}): Promise<EmbeddedSkillCommandResolution> {
  const commandsByName = new Map(
    commands.flatMap((command) =>
      command.resolveDeferredPrompt
        ? [[command.name.toLowerCase(), command] as const]
        : []
    )
  );
  const tokens = findSkillTokens(promptText, new Set(commandsByName.keys()));
  if (tokens.length === 0) {
    return { status: 'unresolved' };
  }

  // The prompt stays verbatim (skill tokens included) so every transcript
  // surface shows what the user typed; skill bodies follow as system
  // notifications, which user-facing renderers strip.
  const skillBlocks: string[] = [];
  const resolvedNames = new Set<string>();
  const activatedNames = new Set<string>();
  let skillRunsAgent = false;
  // Activation notices wait until every token has resolved, so a prompt that
  // fails announces no skill.
  const notices: Parameters<
    DeferredPromptResolveContext['addEphemeralSystemMessage']
  >[] = [];
  const invocationMetrics: Array<() => void> = [];
  const bufferedContext: DeferredPromptResolveContext = {
    addEphemeralSystemMessage: (...notice) => {
      notices.push(notice);
    },
    deferSkillInvocationMetric: (emit) => {
      invocationMetrics.push(emit);
    },
  };
  for (const token of tokens) {
    const commandName = token.name.toLowerCase();
    const command = commandsByName.get(commandName);
    if (!command?.resolveDeferredPrompt || resolvedNames.has(commandName)) {
      continue;
    }
    resolvedNames.add(commandName);

    let result: CommandResult;
    try {
      result = await command.resolveDeferredPrompt([], bufferedContext, '');
    } catch (error) {
      logException(error, 'Error resolving embedded skill command');
      return { status: 'failed', commandName };
    }
    // A skill that cannot run in this session (a disabled builtin) stays
    // plain text; the other skills in the prompt still activate.
    if (!result.handled) {
      continue;
    }
    if (!result.messageText) {
      return { status: 'failed', commandName };
    }
    skillBlocks.push(result.messageText);
    activatedNames.add(commandName);
    skillRunsAgent ||= result.shouldRunAgent !== false;
  }

  if (skillBlocks.length === 0) {
    return { status: 'unresolved' };
  }
  // A prompt made only of skills that just change session state (a bare
  // /migrate) is stored without starting a turn.
  const userText = removeTokens(
    promptText,
    tokens.filter((token) => activatedNames.has(token.name.toLowerCase()))
  );
  for (const notice of notices) {
    context.addEphemeralSystemMessage(...notice);
  }
  for (const emit of invocationMetrics) {
    emit();
  }
  return {
    status: 'resolved',
    messageText: [escapeUserMessageSystemTags(promptText), ...skillBlocks].join(
      '\n\n'
    ),
    shouldRunAgent: skillRunsAgent || userText.trim() !== '',
  };
}

export function escapeAttributeValue(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&#39;')
    .replace(/[\r\n\t]/g, ' ');
}

function buildSystemNotificationMessage(
  notification: string,
  userText: string
): string {
  const request = userText
    ? `\n\n${escapeUserMessageSystemTags(userText)}`
    : '';
  return `${SYSTEM_NOTIFICATION_START}\n${notification}\n${SYSTEM_NOTIFICATION_END}${request}`;
}

/**
 * In a mission, `/migrate` never starts the file-based migration: a Missions
 * 2.0 orchestrator turns Ledger on, and every other mission session keeps the
 * token as plain text. Decided from the
 * live tags because the skill list is built from the tags at discovery and
 * can be stale. Returns undefined outside missions.
 */
function resolveMissionMigrate(
  context: DeferredPromptResolveContext,
  userText: string
): CommandResult | undefined {
  const sessionService = getSessionService();
  const tags = sessionService.getCurrentSessionTags();
  if (!isMissionV1Session(tags) && !hasMissionV2SessionTag(tags)) {
    return undefined;
  }
  const identity = getMissionV2SessionTagMetadata(tags);
  if (identity?.kind !== MissionV2SessionKind.Orchestrator) {
    return { handled: false, shouldRunAgent: false };
  }
  if (isMissionV2LedgerOn(identity)) {
    context.addEphemeralSystemMessage(
      getI18n().t('common:migration.missionAlreadyOn'),
      NOTICE_OPTIONS
    );
    return {
      handled: true,
      shouldRunAgent: Boolean(userText),
      messageText: buildSystemNotificationMessage(
        LEDGER_ALREADY_ON_PROMPT,
        userText
      ),
    };
  }

  const ledgerPatch = missionV2LedgerPatch(tags);
  if (ledgerPatch) sessionService.patchTags(ledgerPatch);
  return {
    handled: true,
    shouldRunAgent: true,
    messageText: buildSystemNotificationMessage(
      LEDGER_TURNED_ON_PROMPT,
      userText
    ),
  };
}

function buildSkillCommandMessage(skill: Skill, userText: string): string {
  const escapedSkillName = escapeAttributeValue(skill.metadata.name);
  const escapedFilePath = escapeAttributeValue(skill.filePath);
  const escapedUserText = escapeUserMessageSystemTags(userText);
  const location = skill.location === 'project' ? 'project' : 'personal';
  // Skill files are workspace content: a literal closing tag inside one would
  // end the notification early for the model and for transcript stripping.
  const description = escapeUserMessageSystemTags(
    skill.metadata.description || 'No description provided'
  );
  const systemPrompt = escapeUserMessageSystemTags(
    injectShallowSecurityReviewAirgapContext({
      skillName: skill.metadata.name,
      systemPrompt: skill.systemPrompt,
      airgapEnabled: isAirgapEnabled(),
    })
  );

  return (
    `${SYSTEM_NOTIFICATION_START}\n` +
    `Skills provide specialized capabilities and domain knowledge. The user has selected the following skill for immediate execution by typing /${escapedSkillName} in their message; that token invokes the skill and is not a path or part of the request. Begin following the skill's instructions now.\n` +
    `<skill filePath="${escapedFilePath}">\n` +
    `<name>${escapedSkillName}</name>\n` +
    `<description>${description} (${location})</description>\n` +
    `${systemPrompt}\n` +
    `</skill>\n` +
    `${SYSTEM_NOTIFICATION_END}${userText ? `\n\n${escapedUserText}` : ''}`
  );
}

export function buildSlashCommandsForSkills(options: {
  skills: Skill[];
  existingCommandNamesLowercase: Set<string>;
}): { commands: SlashCommand[]; skippedDueToNameConflict: string[] } {
  const commands: SlashCommand[] = [];
  const skippedDueToNameConflict: string[] = [];

  for (const skill of options.skills) {
    const skillNameLower = skill.metadata.name.toLowerCase();

    if (options.existingCommandNamesLowercase.has(skillNameLower)) {
      skippedDueToNameConflict.push(skill.metadata.name);
      continue;
    }

    const resolveSkillPromptResult = async (
      args: string[],
      context: DeferredPromptResolveContext,
      rawArgs?: string
    ): Promise<CommandResult> => {
      if (
        skill.location === SkillLocation.Builtin &&
        getSessionService().areBuiltinSkillsDisabled()
      ) {
        return { handled: false, shouldRunAgent: false };
      }

      const userText = (rawArgs ?? args.join(' ')).trim();
      const sessionId = getSessionService().getCurrentSessionId();
      const missionMigrate =
        skillNameLower === 'migrate' && sessionId
          ? resolveMissionMigrate(context, userText)
          : undefined;
      if (missionMigrate?.handled === false) {
        return missionMigrate;
      }
      const sanitizedSkillName = sanitizeSkillName(skill.metadata.name);

      trackSkillUsage({
        skillName: sanitizedSkillName,
        location: skill.location,
        activationSource: SkillActivationSource.SlashCommand,
      });

      if (missionMigrate) {
        return missionMigrate;
      }
      if (skillNameLower === 'migrate' && sessionId) {
        if (!getMigrationRecord(sessionId)) {
          activateMigration(sessionId);
          context.addEphemeralSystemMessage(
            getI18n().t('common:migration.activated'),
            NOTICE_OPTIONS
          );
        }
        agentEventBus.emit(AgentEvent.SettingsUpdated, {
          sessionId,
          settings: { migrationActive: true },
        });
        // Bare /migrate only activates; hosts that cannot skip the turn still
        // get a message to send.
        return {
          handled: true,
          shouldRunAgent: Boolean(userText),
          messageText: buildSkillCommandMessage(
            {
              ...skill,
              systemPrompt:
                `The mission workflow is attached to this session's system prompt. ` +
                `Use ${getMigrationPaths(sessionId).directory} for mission records. ` +
                'Continue from the existing agreement and evidence if present; otherwise establish the goal with the user.',
            },
            userText
          ),
        };
      }

      const resolvedSkill =
        sanitizedSkillName === 'review'
          ? {
              ...skill,
              systemPrompt: await activateReviewSkillGuidelines({
                systemPrompt: skill.systemPrompt,
                allSkills: await getAllSkills(),
                cwd: getAgentWorkingDirectory(),
                sessionId,
              }),
            }
          : skill;

      const activatedMsg = getI18n().t(
        'commands:slashMessages.skills.activated',
        { name: skill.metadata.name }
      );
      context.addEphemeralSystemMessage(
        userText ? `${activatedMsg}: ${userText}` : activatedMsg,
        NOTICE_OPTIONS
      );

      return {
        handled: true,
        shouldRunAgent: true,
        messageText: buildSkillCommandMessage(resolvedSkill, userText),
      };
    };

    const resolveSkillPrompt = async (
      args: string[],
      context: DeferredPromptResolveContext,
      rawArgs?: string
    ): Promise<CommandResult> => {
      const sessionId = getSessionService().getCurrentSessionId();
      const result = await resolveSkillPromptResult(args, context, rawArgs);
      if (result.handled && result.messageText) {
        const emit = () =>
          recordSkillActivation(
            skill,
            SkillActivationSource.SlashCommand,
            sessionId
          );
        if (context.deferSkillInvocationMetric) {
          context.deferSkillInvocationMetric(emit);
        } else {
          emit();
        }
      }
      return result;
    };

    const cmd: SlashCommand = {
      name: skill.metadata.name,
      description: skill.metadata.description || 'No description provided',
      // Skills expand into an agent prompt: regular message semantics while
      // busy (architecture §6).
      busyBehavior: 'steer-or-queue',
      menuGroup: getSkillSlashCommandMenuGroup(skill),
      resolveDeferredPrompt: resolveSkillPrompt,
      execute: resolveSkillPrompt,
    };

    commands.push(cmd);
    options.existingCommandNamesLowercase.add(skillNameLower);
  }

  return { commands, skippedDueToNameConflict };
}
