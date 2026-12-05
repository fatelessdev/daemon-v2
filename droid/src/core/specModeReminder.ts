import { HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX } from '@factory/utils/session';

import { SPEC_MODE_EXITED_REMINDER } from '@/core/constants';
import { HarnessReminder } from '@/utils/messages/enums';
import { generateHarnessReminderMessageId } from '@/utils/messages/persistSystem';
import {
  isReminderWithSentinel,
  reminderBlocksMatching,
  wrapInSystemReminder,
} from '@/utils/systemReminderUtils';
import { generateUUID } from '@/utils/uuid';

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

type SpecModeReminderOptions = {
  isAskUserEnabled: boolean;
  usesCreateEditTools: boolean;
};

const SPEC_MODE_ACTIVE_SENTINEL = 'Spec mode is active.';

/**
 * Whether a persisted text block is a spec-mode entry reminder, whichever
 * file-tool profile it was built for.
 */
export function isSpecModeReminder(text: string): boolean {
  return isReminderWithSentinel(text, SPEC_MODE_ACTIVE_SENTINEL);
}

/** The reminder a turn files when spec mode ends. */
export const SPEC_MODE_EXIT_INSTRUCTION = wrapInSystemReminder(
  SPEC_MODE_EXITED_REMINDER
);

/** Whether a persisted text block is a spec mode entry or exit instruction. */
function isSpecModeInstruction(text: string): boolean {
  return text === SPEC_MODE_EXIT_INSTRUCTION || isSpecModeReminder(text);
}

/**
 * The latest spec mode instruction among `messages`, or null, whether it is
 * outranked, and whether any of them is harness-authored. An instruction
 * filed under the harness-authored namespace outranks a later, different one
 * filed outside it, by an older CLI or by this one while the rollout is off,
 * which every route sends as a user message. An outranked instruction does
 * not count as announced: the mode has to be stated again, and while a
 * harness-authored instruction is retained, every new one has to be filed in
 * that namespace too.
 */
export function latestSpecModeInstruction(
  messages: readonly FactoryDroidMessage[]
): {
  text: string | null;
  outranked: boolean;
  harnessAuthoredRetained: boolean;
} {
  const instructions = reminderBlocksMatching(messages, isSpecModeInstruction);
  const latest = instructions.at(-1);
  const latestHarnessAuthored = instructions.findLast((instruction) =>
    instruction.messageId.startsWith(
      HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX
    )
  );
  return {
    text: latest?.text ?? null,
    outranked:
      latestHarnessAuthored !== undefined &&
      latestHarnessAuthored !== latest &&
      latestHarnessAuthored.text !== latest?.text,
    harnessAuthoredRetained: latestHarnessAuthored !== undefined,
  };
}

/**
 * The id for a new spec mode instruction. While one filed under the
 * harness-authored namespace is retained, the new one is filed there too,
 * whatever the rollout: filed outside it, it would stay outranked and be
 * stated again on every turn. Otherwise it gets the id the rollout gives any
 * spec mode reminder.
 */
export function specModeInstructionMessageId({
  harnessAuthoredRetained,
}: {
  harnessAuthoredRetained: boolean;
}): string {
  return harnessAuthoredRetained
    ? `${HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX}${generateUUID()}`
    : generateHarnessReminderMessageId(HarnessReminder.SpecMode);
}

export function buildSpecModeReminder({
  isAskUserEnabled,
  usesCreateEditTools,
}: SpecModeReminderOptions): string {
  const sections: string[] = [
    `${SPEC_MODE_ACTIVE_SENTINEL} Do NOT edit files, change configuration, make commits, issue writes to external systems (e.g., Linear/GitHub/Slack API writes, starting services or processes), or otherwise mutate the repo or system state until the user approves the spec. Read-only tools remain available: read files, run non-mutating commands, and fetch linked artifacts (tickets, bug reports, logs/traces, Sentry/Axiom, Slack threads, linked PRs, design docs), subject to autonomy and sandbox rules.`,
    `When your plan is ready, present it by calling ExitSpecMode; the user will be prompted to confirm or edit.`,
  ];

  if (isAskUserEnabled) {
    sections.push(
      `Use the AskUser tool to gather requirements, clarify decisions, and choose among viable implementation approaches before finalizing your spec. If there are several equally strong alternatives, or if the user asks for options to go through, review, or choose from, first output the options with enough detail for the user to compare them, then call AskUser with a concise choice prompt. Do NOT call ExitSpecMode with a plan that still lists multiple unresolved options. After the user chooses, call ExitSpecMode with one concrete plan based on that choice.`
    );
  }

  const blockedFileTools = usesCreateEditTools
    ? 'Edit or Create tools'
    : 'the ApplyPatch tool';
  sections.push(
    `IMPORTANT: Do not make calls to ${blockedFileTools} when spec mode is active.`
  );

  sections.push(
    `When your spec involves architecture, data flows, state machines, or complex interactions, include Mermaid diagrams (using \`\`\`mermaid code blocks) in your plan to visualize the design. Only include diagrams when they add clarity -- not for simple or linear changes. Keep participant/node names short (under ~20 chars) so diagrams render as ASCII art in the terminal. Use short aliases and add a legend comment below the diagram if full names are needed. Only use these supported diagram types: flowchart/graph, stateDiagram, sequenceDiagram, classDiagram, erDiagram, xychart-beta. Do NOT use gantt, pie, gitGraph, mindmap, timeline, journey, quadrantChart, sankey, or block diagrams as they cannot be rendered.`
  );

  return `\n${sections.join('\n\n')}\n`;
}
