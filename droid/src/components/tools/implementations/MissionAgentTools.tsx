import { Box, Text } from 'ink';
import { createContext, useContext } from 'react';

import { MissionV2SessionKind } from '@factory/common/session';
import { MissionMachineTargetKind } from '@factory/droid-sdk-core/protocol/session';
import {
  formatMessageSenderName,
  WORK_UPDATE_SENDER_KIND,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  TOOL_LLM_ID_ARCHIVE_AGENT,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_LIST_AGENTS,
  TOOL_LLM_ID_MESSAGE_USER,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_SPAWN_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';
import { toolResultDisplayText, toolResultText } from '@factory/utils/messages';
import { getMissionToolReachedSessionId } from '@factory/utils/mission';
import {
  getMissionV2SessionTagMetadata,
  readToolThreadIdInput,
} from '@factory/utils/session';
import { getMarkdownPlainText } from '@factory/utils/text';
import { ToolCallState } from '@factory/utils/toolCallGrouping';

import { COLORS } from '@/components/chat/themedColors';
import { CallStopKind } from '@/components/enums';
import { MarkdownText } from '@/components/MarkdownText';
import { getMissionAgentMachines } from '@/components/mission-roster/utils';
import { measureMarkdownRows } from '@/components/renderMarkdown';
import {
  getCallStop,
  getCompactRowState,
  getHookStopText,
  isHostStoppedResult,
} from '@/components/toolHeaderState';
import {
  DefaultTool,
  getDetailedViewWindow,
} from '@/components/tools/implementations/DefaultTool';
import {
  IdleInterruptSchema,
  ListedAgentsSchema,
  ThreadPostSchema,
} from '@/components/tools/implementations/schemas';
import type {
  MissionToolRow,
  MissionToolsMission,
} from '@/components/tools/implementations/types';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import type { HistoryMessage, ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { resolveSpawnAgentMachine } from '@/services/mission-v2/machines';
import { getMissionRosterStore } from '@/services/mission-v2/rosterStores';
import { getSessionService } from '@/services/SessionService';
import type { ToolExecution } from '@/types/types';
import { parseMarkdown } from '@/utils/markdown/parser';
import { getThemedMarkdownConfig } from '@/utils/markdown/themedConfig';
import type { ParsedMarkdown } from '@/utils/markdown/types';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { isLiveToolExecutionForTranscript } from '@/utils/transcriptLiveness';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/** The call's text sits this many columns right of the row's arrow. */
const TEXT_INDENT = 2;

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

/**
 * The mission whose roster names the sessions these rows address, for a
 * surface that shows a mission other than the current session's, such as
 * Workstream Control. Unset, rows use the current session's mission.
 */
export const MissionToolsMissionContext = createContext<
  MissionToolsMission | undefined
>(undefined);

/** The name a transcript row gives a session of `missionId` it addresses. */
function getMissionPeerName(
  sessionId: string,
  missionId: string | undefined
): string {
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

/** The heading over a message another mission session sent: who sent it. */
export function getMissionMessageHeading(
  sender: NonNullable<HistoryMessage['sender']>
): string {
  if (sender.kind === MissionV2SessionKind.Orchestrator) {
    return getI18n().t('common:missionTools.fromOrchestrator');
  }
  const name = sanitizeMissionLabel(formatMessageSenderName(sender));
  return sender.kind === WORK_UPDATE_SENDER_KIND
    ? getI18n().t('common:missionTools.updateFrom', { name })
    : getI18n().t('common:missionTools.receivedFrom', { name });
}

/**
 * What a message another mission session sent draws under its heading,
 * `width` columns wide: Ctrl+O's window over `content`, which a peer's
 * message of any length keeps to, the rows its markdown lays out to, and the
 * notice when the window cuts it.
 */
export function getMissionMessageBody(
  content: string,
  width: number,
  parse: (markdown: string) => ParsedMarkdown = parseMarkdown
): { displayText: string; truncationNotice: string | undefined; rows: number } {
  const { displayText, truncationNotice } = getDetailedViewWindow(content);
  return {
    displayText,
    truncationNotice,
    rows: measureMarkdownRows(parse(displayText), {
      ...getThemedMarkdownConfig(),
      maxWidth: width,
    }),
  };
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

type MissionToolRowBuilder = (props: {
  input: Record<string, unknown>;
  result: ToolResultContent | undefined;
  isError: boolean;
  /** Ctrl+O: the row may show more than its summary. */
  detailed: boolean;
  missionId: string | undefined;
  /** The shown mission's orchestrator tags, when the surface has them. */
  leadTags?: readonly SessionTag[];
  /**
   * The call settled with no outcome of its own: it never ran, or the host
   * or a hook stopped it.
   */
  stopped?: boolean;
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
const MESSAGE_USER_LINES: MissionToolLines = {
  Pending: 'common:missionTools.messageUserPending',
  Done: 'common:missionTools.messageUserDone',
  Failed: 'common:missionTools.messageUserFailed',
};
const MESSAGE_USER_THREAD_LINES: MissionToolLines = {
  Pending: 'common:missionTools.messageUserThreadPending',
  Done: 'common:missionTools.messageUserThreadDone',
  Failed: 'common:missionTools.messageUserThreadFailed',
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
  getName: (
    input: Record<string, unknown>,
    missionId: string | undefined,
    result: ToolResultContent | undefined
  ) => string,
  textKey?: string
): MissionToolRowBuilder {
  return ({ input, result, isError, missionId }) => {
    const state = getState(result, isError);
    return {
      // Interpolated unescaped; titles come from the model and other sessions.
      line: getI18n().t(lines[state], {
        name: sanitizeMissionLabel(getName(input, missionId, result)),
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

function MissionAgentToolRow({
  buildRow,
  toolProps,
  detailed,
}: {
  buildRow: MissionToolRowBuilder;
  toolProps: ToolComponentProps;
  detailed: boolean;
}) {
  const shownMission = useContext(MissionToolsMissionContext);
  // A call that never ran, or that the host or a hook stopped, did not fail:
  // its row reads as on its way, then gives the reason it holds, the hook's,
  // or ends with "interrupted", as other views do.
  const stop = toolProps.callStop;
  const stopped = stop !== undefined;
  const reason = stop?.kind === CallStopKind.Rejected ? stop.reason : '';
  const isError = !stopped && toolProps.isError === true;
  const row = buildRow({
    input: toolProps.input,
    result: stopped ? undefined : toolProps.result,
    isError,
    detailed,
    stopped,
    missionId: shownMission?.missionId ?? getCurrentMissionId(),
    leadTags: shownMission?.leadTags,
  });
  if (!row) {
    return detailed
      ? DefaultTool.renderDetailedView?.(toolProps)
      : DefaultTool.renderResult(toolProps);
  }
  const whole = detailed || row.whole === true;
  const window = whole
    ? getDetailedViewWindow(
        sanitizeTerminalDisplayText(row.text.trim(), { stripSgr: true })
      )
    : { displayText: getFirstLine(row.text), truncationNotice: undefined };
  const text = window.displayText;
  const notice = window.truncationNotice;
  const reasonText = reason
    ? detailed
      ? sanitizeTerminalDisplayText(reason, { stripSgr: true })
      : getFirstLine(reason)
    : '';
  return (
    <Box flexDirection="column">
      <Text color={isError ? COLORS.error : COLORS.text.muted}>
        ↳ {row.line}
        {stop?.kind === CallStopKind.HookStop
          ? `  ${getHookStopText(stop.reason, 'tail')}`
          : stop?.kind === CallStopKind.Interrupted
            ? `  ${getI18n().t('common:toolSummary.interruptedTail')}`
            : ''}
      </Text>
      {text || notice !== undefined ? (
        <Box marginLeft={TEXT_INDENT} flexDirection="column">
          {notice !== undefined ? (
            // A cut can leave Markdown malformed, so cut text renders plain.
            <>
              <Text color={COLORS.text.muted}>{text}</Text>
              <Box marginTop={1}>
                <Text color={COLORS.text.muted}>{notice}</Text>
              </Box>
            </>
          ) : whole ? (
            <MarkdownText
              color={row.whole ? COLORS.text.primary : COLORS.text.muted}
              maxWidth={Math.max(0, toolProps.contentWidth - TEXT_INDENT)}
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
      {reasonText ? (
        <Box marginLeft={TEXT_INDENT}>
          <Text color={COLORS.error} wrap={detailed ? 'wrap' : 'truncate-end'}>
            {reasonText}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}

function createMissionAgentTool(
  buildRow: MissionToolRowBuilder
): ToolComponent {
  const render = (props: ToolComponentProps, detailed: boolean) => (
    <MissionAgentToolRow
      buildRow={buildRow}
      toolProps={props}
      detailed={detailed}
    />
  );
  return {
    ...DefaultTool,
    suppressDefaultHeaderLabel: true,
    getHeaderLabel: () => '',
    renderResult: (props) => render(props, false),
    renderDetailedView: (props) => render(props, true),
    // Summary lines draw outside React, so they name agents from the current
    // session's roster even where the context shows another mission.
    getSummaryLine(input, result, isError) {
      const stopped = isHostStoppedResult(result, isError);
      return (
        buildRow({
          input,
          result: stopped ? undefined : result,
          isError: isError && !stopped,
          detailed: false,
          stopped,
          missionId: getCurrentMissionId(),
        })?.line ?? DefaultTool.getSummaryLine(input, result, isError)
      );
    },
  };
}

const getReachedPeer = (
  input: Record<string, unknown>,
  missionId: string | undefined,
  result: ToolResultContent | undefined
) =>
  getMissionPeerName(
    getMissionToolReachedSessionId(input, result) ?? '',
    missionId
  );

/** An agent's message to the lead reads as a reply: "Sent message back to Orchestrator". */
const sendRow: MissionToolRowBuilder = (props) =>
  peerRow(
    props.missionId !== undefined &&
      props.missionId ===
        getMissionToolReachedSessionId(props.input, props.result)
      ? SEND_BACK_LINES
      : SEND_LINES,
    getReachedPeer,
    'message'
  )(props);

/**
 * How a SpawnAgent call's machine reads on its row: the target it names,
 * with the reserved label for the lead's own machine worded as the TUI
 * words the lead (null when untargeted), and "Setting up a computer" when
 * the machine is a template, which gives each agent a fresh computer. The
 * machines are those `leadTags` configure, the current session's by default.
 */
export function describeSpawnMachine(
  input: Record<string, unknown>,
  leadTags:
    | readonly SessionTag[]
    | undefined = getSessionService().getCurrentSessionTags()
): {
  label: string | null;
  setupNote: string | null;
} {
  const t = getI18n().t;
  const target = getString(input, 'target');
  const machines = getMissionAgentMachines(leadTags);
  let machine;
  try {
    machine = resolveSpawnAgentMachine({
      ...machines,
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
  // The machines it resolves against are its orchestrator's; without them,
  // a surface showing another mission's calls leaves the note out.
  const leadTags =
    props.leadTags ??
    (props.missionId === getCurrentMissionId()
      ? getSessionService().getCurrentSessionTags()
      : undefined);
  if (state === 'Pending' && leadTags && props.stopped !== true) {
    const note = describeSpawnMachine(props.input, leadTags).setupNote;
    return note ? { ...row, line: `${row.line} · ${note}` } : row;
  }
  // Ctrl+O also shows what the call returned: the new agent's session id.
  const returned =
    state === 'Done' && props.detailed && toolResultDisplayText(props.result);
  return returned ? { ...row, text: `${row.text}\n\n${returned}` } : row;
};

/** An interrupt that found the agent idle says so instead of "Interrupted". */
const interruptRow: MissionToolRowBuilder = (props) => {
  const row = peerRow(INTERRUPT_LINES, getReachedPeer)(props);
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
          name: sanitizeMissionLabel(
            getReachedPeer(props.input, props.missionId, props.result)
          ),
        }),
      }
    : row;
};
/**
 * The orchestrator's message to the human: the message itself, whole, under
 * a line that says whether it went to a thread. A post saved before the
 * parameter was `threadId` names its thread only in its result.
 */
const messageUserRow: MissionToolRowBuilder = ({ input, result, isError }) => {
  const state = getState(result, isError);
  let inThread = readToolThreadIdInput(input) !== undefined;
  if (!inThread && state === 'Done') {
    try {
      inThread = ThreadPostSchema.safeParse(
        JSON.parse(toolResultText(result))
      ).success;
    } catch {
      // Not the executor's JSON: the row reads as a top-level post.
    }
  }
  const lines = inThread ? MESSAGE_USER_THREAD_LINES : MESSAGE_USER_LINES;
  return state === 'Failed'
    ? { line: getI18n().t(lines.Failed), text: toolResultDisplayText(result) }
    : {
        line: getI18n().t(lines[state]),
        text: getString(input, 'text'),
        whole: true,
      };
};

const MISSION_AGENT_ROWS = new Map<string, MissionToolRowBuilder>([
  [TOOL_LLM_ID_SPAWN_AGENT, spawnRow],
  [TOOL_LLM_ID_SEND_MESSAGE, sendRow],
  [TOOL_LLM_ID_INTERRUPT_AGENT, interruptRow],
  [TOOL_LLM_ID_LIST_AGENTS, listAgentsRow],
  [TOOL_LLM_ID_RENAME_AGENT, peerRow(RENAME_LINES, getReachedPeer, 'title')],
  [TOOL_LLM_ID_ARCHIVE_AGENT, peerRow(ARCHIVE_LINES, getReachedPeer)],
  [TOOL_LLM_ID_MESSAGE_USER, messageUserRow],
]);

/**
 * Rows for the Missions 2.0 tools, worded as on the desktop: "Messaged api"
 * and the message's first line. SpawnAgent runs are grouped by
 * CollapsedToolGroup ("Started 2 agents"); this row covers a lone call.
 */
export function createMissionAgentTools(): Record<string, ToolComponent> {
  return Object.fromEntries(
    [...MISSION_AGENT_ROWS].map(([toolName, buildRow]) => [
      toolName,
      createMissionAgentTool(buildRow),
    ])
  );
}

/**
 * A Missions agent tool call folded to one row in its transcript row's
 * words, with `mission`'s roster names: "Messaged Build 1" and the first
 * line of what it carried. Undefined for any other tool, and outside a
 * mission.
 */
export function getMissionAgentToolSummary(
  tool: ToolExecution,
  mission: MissionToolsMission | undefined
): MissionToolRow | undefined {
  const buildRow = MISSION_AGENT_ROWS.get(tool.toolName);
  if (mission === undefined || buildRow === undefined) return undefined;
  const state = getCompactRowState(tool);
  // A call stopped before it finished, or that never ran, reads as on its
  // way, not as failed; its row ends with "interrupted" or gives its reason.
  const stopped = getCallStop(tool) !== undefined;
  const settled =
    !isLiveToolExecutionForTranscript(tool) &&
    state !== ToolCallState.Interrupted &&
    !stopped;
  const row = buildRow({
    input: tool.toolInput,
    result: settled ? (tool.result ?? '') : undefined,
    isError: settled && state !== ToolCallState.Done,
    detailed: false,
    stopped,
    missionId: mission.missionId,
    leadTags: mission.leadTags,
  });
  return row && { ...row, text: getFirstLine(row.text) };
}
