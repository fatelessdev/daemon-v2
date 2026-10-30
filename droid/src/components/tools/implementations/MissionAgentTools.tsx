import { Box, Text } from 'ink';

import {
  MissionMachineTargetKind,
  MissionV2SessionKind,
} from '@factory/common/session';
import {
  TOOL_LLM_ID_ARCHIVE_AGENT,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_LIST_AGENTS,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_SPAWN_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';
import { toolResultDisplayText, toolResultText } from '@factory/utils/messages';
import { getMissionV2SessionTagMetadata } from '@factory/utils/session';
import { getMarkdownPlainText } from '@factory/utils/text';

import { COLORS } from '@/components/chat/themedColors';
import { MarkdownText } from '@/components/MarkdownText';
import {
  DefaultTool,
  getDetailedViewWindow,
} from '@/components/tools/implementations/DefaultTool';
import {
  IdleInterruptSchema,
  ListedAgentsSchema,
} from '@/components/tools/implementations/schemas';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import type { ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { resolveSpawnAgentMachine } from '@/services/mission-v2/machines';
import { getMissionRosterStore } from '@/services/mission-v2/rosterStores';
import { getSessionService } from '@/services/SessionService';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

/** The call's text sits this many columns right of the row's arrow. */
const TEXT_INDENT = 2;
/** Columns of the content width left of the call's text: tool body plus indent. */
const TEXT_INSET = 4 + TEXT_INDENT;

function getString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

/** A mission's id is its lead's session id, on the lead's and every agent's tag. */
function getCurrentMissionId(): string | undefined {
  return getMissionV2SessionTagMetadata(
    getSessionService().getCurrentSessionTags()
  )?.missionId;
}

function isMissionLead(sessionId: string): boolean {
  return getCurrentMissionId() === sessionId;
}

/** The name a transcript row gives a mission session it addresses. */
function getMissionPeerName(sessionId: string): string {
  const missionId = getCurrentMissionId();
  if (missionId === sessionId) {
    return getI18n().t('common:missionRoster.lead');
  }
  return (
    (missionId && getMissionRosterStore(missionId).getPeerName(sessionId)) ??
    getI18n().t('common:missionTools.peerFallback', {
      id: sessionId.slice(0, 8),
    })
  );
}

/**
 * A model- or peer-written title on one row: no styling, which could hide it,
 * and no line breaks, which could forge another transcript row.
 */
export function sanitizeMissionLabel(text: string): string {
  return sanitizeTerminalDisplayText(text, { stripSgr: true })
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The first line with words once its Markdown is read as plain text, on one
 * row: links keep their label, and a line of only images or markup is
 * skipped.
 */
function getFirstLine(text: string): string {
  for (const line of text.split('\n')) {
    const plain = getMarkdownPlainText(line);
    if (plain) return sanitizeTerminalDisplayText(plain, { stripSgr: true });
  }
  return '';
}

interface MissionToolRow {
  line: string;
  /** The text the call carried, or the error: first line inline, all of it in Ctrl+O. */
  text: string;
}

type MissionToolRowBuilder = (props: {
  input: Record<string, unknown>;
  result: ToolResultContent | undefined;
  isError: boolean;
  /** Ctrl+O: the row may show more than its summary. */
  detailed: boolean;
}) => MissionToolRow | undefined;

type MissionToolState = 'Pending' | 'Done' | 'Failed';

/** A row's line in each call state, by i18n key. */
type MissionToolLines = Record<MissionToolState, string>;

const SPAWN_LINES: MissionToolLines = {
  Pending: 'common:missionTools.spawnPending',
  Done: 'common:missionTools.spawnDone',
  Failed: 'common:missionTools.spawnFailed',
};
const SEND_LINES: MissionToolLines = {
  Pending: 'common:missionTools.sendPending',
  Done: 'common:missionTools.sendDone',
  Failed: 'common:missionTools.sendFailed',
};
const SEND_BACK_LINES: MissionToolLines = {
  Pending: 'common:missionTools.sendBackPending',
  Done: 'common:missionTools.sendBackDone',
  Failed: 'common:missionTools.sendBackFailed',
};
const INTERRUPT_LINES: MissionToolLines = {
  Pending: 'common:missionTools.interruptPending',
  Done: 'common:missionTools.interruptDone',
  Failed: 'common:missionTools.interruptFailed',
};
const RENAME_LINES: MissionToolLines = {
  Pending: 'common:missionTools.renamePending',
  Done: 'common:missionTools.renameDone',
  Failed: 'common:missionTools.renameFailed',
};
const ARCHIVE_LINES: MissionToolLines = {
  Pending: 'common:missionTools.archivePending',
  Done: 'common:missionTools.archiveDone',
  Failed: 'common:missionTools.archiveFailed',
};
const LIST_LINES: MissionToolLines = {
  Pending: 'common:missionTools.listPending',
  Done: 'common:missionTools.listDone',
  Failed: 'common:missionTools.listFailed',
};

function getState(
  result: ToolResultContent | undefined,
  isError: boolean
): MissionToolState {
  if (isError) return 'Failed';
  return result === undefined ? 'Pending' : 'Done';
}

/** A mission tool that names its peer, such as SpawnAgent or SendMessage. */
function peerRow(
  lines: MissionToolLines,
  getName: (input: Record<string, unknown>) => string,
  textKey?: string
): MissionToolRowBuilder {
  return ({ input, result, isError }) => {
    const state = getState(result, isError);
    return {
      // Interpolated unescaped; titles come from the model and other sessions.
      line: getI18n().t(lines[state], {
        name: sanitizeMissionLabel(getName(input)),
      }),
      text:
        state === 'Failed'
          ? toolResultDisplayText(result)
          : textKey
            ? getString(input, textKey)
            : '',
    };
  };
}

const listAgentsRow: MissionToolRowBuilder = ({
  result,
  isError,
  detailed,
}) => {
  const state = getState(result, isError);
  // Ctrl+O shows the listed agents themselves.
  if (state === 'Done' && detailed) return undefined;
  if (state !== 'Done') {
    return {
      line: getI18n().t(LIST_LINES[state]),
      text: state === 'Failed' ? toolResultDisplayText(result) : '',
    };
  }
  try {
    const parsed = ListedAgentsSchema.safeParse(
      JSON.parse(toolResultText(result))
    );
    return parsed.success
      ? { line: getI18n().t(LIST_LINES.Done), text: '' }
      : undefined;
  } catch {
    // Not the executor's JSON: the default rendering shows what came back.
    return undefined;
  }
};

function createMissionAgentTool(
  buildRow: MissionToolRowBuilder
): ToolComponent {
  const render = (props: ToolComponentProps, detailed: boolean) => {
    const isError = props.isError === true;
    const row = buildRow({
      input: props.input,
      result: props.result,
      isError,
      detailed,
    });
    if (!row) {
      return detailed
        ? DefaultTool.renderDetailedView?.(props)
        : DefaultTool.renderResult(props);
    }
    const window = detailed
      ? getDetailedViewWindow(
          sanitizeTerminalDisplayText(row.text.trim(), { stripSgr: true })
        )
      : { displayText: getFirstLine(row.text), truncationNotice: undefined };
    const text = window.displayText;
    const notice = window.truncationNotice;
    return (
      <Box flexDirection="column">
        <Text color={isError ? COLORS.error : COLORS.text.muted}>
          ↳ {row.line}
        </Text>
        {text ? (
          <Box marginLeft={TEXT_INDENT} flexDirection="column">
            {notice !== undefined ? (
              // A cut can leave Markdown malformed, so cut text renders plain.
              <>
                <Text color={COLORS.text.muted}>{text}</Text>
                <Box marginTop={1}>
                  <Text color={COLORS.text.muted}>{notice}</Text>
                </Box>
              </>
            ) : detailed ? (
              <MarkdownText
                color={COLORS.text.muted}
                maxWidth={
                  props.contentWidth === undefined
                    ? undefined
                    : Math.max(1, props.contentWidth - TEXT_INSET)
                }
              >
                {text}
              </MarkdownText>
            ) : (
              <Text color={COLORS.text.muted} wrap="truncate-end">
                {text}
              </Text>
            )}
          </Box>
        ) : null}
      </Box>
    );
  };
  return {
    ...DefaultTool,
    suppressDefaultHeaderLabel: true,
    getHeaderLabel: () => '',
    renderResult: (props) => render(props, false),
    renderDetailedView: (props) => render(props, true),
    getSummaryLine(input, result, isError) {
      return (
        buildRow({ input, result, isError, detailed: false })?.line ??
        DefaultTool.getSummaryLine(input, result, isError)
      );
    },
  };
}

const getPeerFromInput = (input: Record<string, unknown>) =>
  getMissionPeerName(getString(input, 'sessionId'));

/** An agent's message to the lead reads as a reply: "Sent message back to Orchestrator". */
const sendRow: MissionToolRowBuilder = (props) =>
  peerRow(
    isMissionLead(getString(props.input, 'sessionId'))
      ? SEND_BACK_LINES
      : SEND_LINES,
    getPeerFromInput,
    'message'
  )(props);

/**
 * How a SpawnAgent call's machine reads on its row: the target it names,
 * with the reserved label for the lead's own machine worded as the TUI
 * words the lead (null when untargeted), and "Setting up a computer" when
 * the machine is a template, which gives each agent a fresh computer.
 */
export function describeSpawnMachine(input: Record<string, unknown>): {
  label: string | null;
  setupNote: string | null;
} {
  const t = getI18n().t;
  const target = getString(input, 'target');
  const identity = getMissionV2SessionTagMetadata(
    getSessionService().getCurrentSessionTags()
  );
  const lead =
    identity?.kind === MissionV2SessionKind.Orchestrator ? identity : undefined;
  let machine;
  try {
    machine = resolveSpawnAgentMachine({
      machines: lead?.machines,
      defaultMachineLabel: lead?.defaultMachineLabel,
      target: target || undefined,
    });
  } catch {
    // An unknown target fails the call itself; the row shows what it asked
    // for, with no note.
    return { label: target, setupNote: null };
  }
  return {
    label: target
      ? machine
        ? target
        : t('common:missionTools.leadMachine')
      : null,
    setupNote:
      machine?.target.kind === MissionMachineTargetKind.Template
        ? t('common:missionTools.settingUpComputer')
        : null,
  };
}

const spawnRow: MissionToolRowBuilder = (props) => {
  const row = peerRow(
    SPAWN_LINES,
    (input) => getString(input, 'title'),
    'prompt'
  )(props);
  if (!row) return undefined;
  const state = getState(props.result, props.isError);
  if (state === 'Pending') {
    const note = describeSpawnMachine(props.input).setupNote;
    return note ? { ...row, line: `${row.line} · ${note}` } : row;
  }
  // Ctrl+O also shows what the call returned: the new agent's session id.
  const returned =
    state === 'Done' && props.detailed && toolResultDisplayText(props.result);
  return returned ? { ...row, text: `${row.text}\n\n${returned}` } : row;
};

/** An interrupt that found the agent idle says so instead of "Interrupted". */
const interruptRow: MissionToolRowBuilder = (props) => {
  const row = peerRow(INTERRUPT_LINES, getPeerFromInput)(props);
  if (!row || getState(props.result, props.isError) !== 'Done') return row;
  let idle = false;
  try {
    idle = IdleInterruptSchema.safeParse(
      JSON.parse(toolResultText(props.result))
    ).success;
  } catch {
    // Not the executor's JSON: the row reads as a plain interrupt.
  }
  return idle
    ? {
        ...row,
        line: getI18n().t('common:missionTools.interruptIdle', {
          name: sanitizeMissionLabel(getPeerFromInput(props.input)),
        }),
      }
    : row;
};
/**
 * Rows for the Missions 2.0 tools, worded as on the desktop: "Messaged api"
 * and the message's first line. SpawnAgent runs are grouped by
 * CollapsedToolGroup ("Started 2 agents"); this row covers a lone call.
 */
export function createMissionAgentTools(): Record<string, ToolComponent> {
  return {
    [TOOL_LLM_ID_SPAWN_AGENT]: createMissionAgentTool(spawnRow),
    [TOOL_LLM_ID_SEND_MESSAGE]: createMissionAgentTool(sendRow),
    [TOOL_LLM_ID_INTERRUPT_AGENT]: createMissionAgentTool(interruptRow),
    [TOOL_LLM_ID_LIST_AGENTS]: createMissionAgentTool(listAgentsRow),
    [TOOL_LLM_ID_RENAME_AGENT]: createMissionAgentTool(
      peerRow(RENAME_LINES, getPeerFromInput, 'title')
    ),
    [TOOL_LLM_ID_ARCHIVE_AGENT]: createMissionAgentTool(
      peerRow(ARCHIVE_LINES, getPeerFromInput)
    ),
  };
}
